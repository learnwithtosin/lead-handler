// Owner approvals over WhatsApp, written for a non-technical owner.
// One item at a time: the owner gets the "current" item with buttons ([Send] [Change it] [Ignore], or [Reply] [Ignore]
// when there's no suggested reply). When it's done, the next waiting one (oldest first) is sent. Item numbers are never
// shown; they ride in the button IDs ("send:12"), so a late tap on an old message still reaches the right item.
// Typing 1 / 2 / 3 picks the matching button of the last button message. After [Change it] / [Reply], the owner's next
// text is the reply: it's checked, and any problem is explained in plain words with [Send anyway] [Change it].
// Hidden shortcuts for power users: ok N / edit N <text> / skip N / force N / help.
// Commands are accepted only from OWNER_WA_NUMBER. The owner's chat follows the 24-hour rule too: if they haven't
// written in 24 hours, the nudge waits (needs_owner_template) and goes out the next time they write.
// Logs carry item numbers and codes only: never message text, names or numbers.
import { profileField } from "./classify.js";
import { renderTurns, windowOpen } from "./decide.js";
import { amountsIn, FACT_KINDS, findIssues, type Issue } from "./guard.js";
import { failureReason, logLine, type Logger } from "./llm.js";
import type { NudgeStatus, QueueRow, Resolution, Store } from "./store.js";
import { MAX_BODY, type Button, type IncomingMessage, type SendMode, type Transport } from "./transport.js";

/** Used for numbers written with a leading 0 (national format), e.g. 0803... */
export const DEFAULT_COUNTRY_CODE = "234";

/**
 * Digits-only E.164, the form Meta uses for wa_id. "+234 803 123 4567", "2348031234567", "08031234567",
 * "234 (0) 803 123 4567" and "002348031234567" all become "2348031234567".
 */
export function normalizeNumber(raw: string, countryCode = DEFAULT_COUNTRY_CODE): string {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0")) d = countryCode + d.slice(1);
  if (d.startsWith(`${countryCode}0`)) d = countryCode + d.slice(countryCode.length + 1);
  return d;
}

// --- Typed shortcuts and buttons --------------------------------------------------------

export type Command = { cmd: "help" } | { cmd: "ok" | "skip" | "force"; item: number } | { cmd: "edit"; item: number; text: string };

/** The hidden typed shortcuts. Case doesn't matter; "#12" works as well as "12". */
export function parseCommand(text: string): Command | undefined {
  const t = text.trim();
  if (/^help[?!.]?$/i.test(t)) return { cmd: "help" };
  const simple = /^(ok|skip|force)\s*#?(\d{1,9})[.!]?$/i.exec(t);
  if (simple) return { cmd: simple[1].toLowerCase() as "ok" | "skip" | "force", item: Number(simple[2]) };
  const edit = /^edit\s*#?(\d{1,9})(?:\s+([\s\S]*))?$/i.exec(t);
  if (edit) return { cmd: "edit", item: Number(edit[1]), text: (edit[2] ?? "").trim() };
  return undefined;
}

/** True if a message would be a command coming from the owner (used to log, and ignore, commands from anyone else). */
export const looksLikeCommand = (text: string) => parseCommand(text) !== undefined;

export type Action = "send" | "change" | "ignore" | "reply" | "force" | "done";
const ACTIONS: Action[] = ["send", "change", "ignore", "reply", "force", "done"];

const TITLES: Record<Action, string> = {
  send: "Send",
  change: "Change it",
  ignore: "Ignore",
  reply: "Reply",
  force: "Send anyway",
  done: "Done",
};

/** A reply button for one item: the id carries the item, so a late tap still finds it. */
export const button = (action: Action, item: number, title = TITLES[action]): Button => ({ id: `${action}:${item}`, title });

/** "send:12" -> { action: "send", item: 12 }. A bare "send" means the current item (used by the simulator). */
export function parseButtonId(id: string): { action: Action; item?: number } | undefined {
  const m = /^([a-z]+)(?::(\d{1,9}))?$/.exec(id.trim());
  if (!m || !ACTIONS.includes(m[1] as Action)) return undefined;
  return { action: m[1] as Action, item: m[2] ? Number(m[2]) : undefined };
}

// --- Wording -------------------------------------------------------------------------------

export const IDLE = "Hi! No new messages right now. I'll message you here when a customer writes 👍";
export const ALREADY_DONE = "That one's already done ✅";
const NOT_FOUND = "I couldn't find that one.";
const TEXT_ONLY = "I can only send text replies for now.";

export const helpText = (business: string) =>
  [
    `I'm your ${business} assistant. When a customer writes, I'll send you their message here with a suggested reply.`,
    "Tap Send, Change it or Ignore (or type 1, 2 or 3).",
  ].join("\n");

const LAST_MESSAGE_CHARS = 150;

/** The customer's first name for the owner, or their number if WhatsApp sent no name. */
const firstName = (row: Pick<QueueRow, "name" | "wa_id">) => row.name?.trim().split(/\s+/)[0] || `+${row.wa_id}`;

const clip = (text: string, max: number) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

/** The nudge for one item: plain words, no item number, with its buttons. */
export function formatNudge(row: QueueRow, lastMessage: string, waitingAfter = 0): { body: string; buttons: Button[] } {
  const who = firstName(row);
  const head = [`New message from ${who} 👋`, `"${clip(lastMessage, LAST_MESSAGE_CHARS)}"`];
  const tail = waitingAfter > 0 ? ["", `(${waitingAfter} more waiting after this one)`] : [];
  let middle: string[];
  let buttons: Button[];
  if (row.kind === "needs_template") {
    middle = [`It's been over 24 hours since ${who} wrote, so WhatsApp won't let me send a normal reply. You can send ${who} a template from WhatsApp Manager.`];
    buttons = [button("done", row.id)];
  } else if (row.draft) {
    middle = ["Suggested reply:", `"${row.draft}"`];
    buttons = [button("send", row.id), button("change", row.id), button("ignore", row.id)];
  } else {
    middle = ["I didn't write a reply for this one. Tap Reply to type your answer."];
    buttons = [button("reply", row.id), button("ignore", row.id)];
  }
  let body = [...head, ...middle, ...tail].join("\n");
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY - 1)}…`;
  return { body, buttons };
}

/** A guard finding in plain words. subject: "your reply" (the owner's text) or "the suggested reply" (the AI's). */
export function plainIssue(issue: Issue, subject: string, profile: string): string {
  switch (issue.kind) {
    case "amount": {
      const said = amountsIn(issue.text)[0]?.value;
      const prices = amountsIn(profile);
      if (said === undefined || !prices.length) return `${subject} says ${issue.text}, but that isn't in your price list.`;
      const closest = prices.reduce((a, b) => (Math.abs(b.value - said) < Math.abs(a.value - said) ? b : a));
      return `${subject} says ${issue.text} but your price list says ${closest.text}.`;
    }
    case "percentage":
      return `${subject} mentions ${issue.text}, which isn't in your price list.`;
    case "date":
      return `${subject} mentions ${issue.text}, but that date didn't come up in the chat. Double-check it.`;
    case "claim":
      return `${subject} says "${issue.text}". Only send that if you're sure it's true.`;
    case "policy":
      return `${subject} says "${issue.text}", which isn't in your business details.`;
    case "banned":
      return `${subject} says "${issue.text}", which can sound like a robot.`;
    case "length":
      return `${subject} is quite long for WhatsApp.`;
    case "dash":
      return `${subject} has a long dash (—), which can look automated.`;
    case "emoji":
      return `${subject} has several emojis (${issue.text}).`;
  }
}

function headsUp(issues: Issue[], subject: string, profile: string): string {
  const lines = issues.map((i) => plainIssue(i, subject, profile));
  return lines.length === 1 ? `Heads up: ${lines[0]}` : ["Heads up:", ...lines.map((l) => `• ${l}`)].join("\n");
}

// --- The owner desk -------------------------------------------------------------------------------

export interface OwnerDeps {
  store: Store;
  transport: Transport;
  profile: string;
  log: Logger;
  sendMode: SendMode;
  /** OWNER_WA_NUMBER, already normalised. Undefined: no nudges and no commands. */
  ownerNumber?: string;
  now: () => Date;
}

const STATE = { current: "current_item", typing: "typing_for", buttons: "last_buttons" } as const;

interface Handled {
  cmd: string;
  item?: number;
  result: string;
}

export class OwnerDesk {
  private readonly business: string;

  constructor(private readonly deps: OwnerDeps) {
    this.business = profileField(deps.profile, "Business name") ?? "business";
  }

  /** True only for OWNER_WA_NUMBER, compared as digits-only E.164. */
  isOwner(from: string): boolean {
    return !!this.deps.ownerNumber && normalizeNumber(from) === this.deps.ownerNumber;
  }

  /**
   * After a new decision for a conversation. superseded: that conversation's items it replaced.
   * newItem: the queue item it created (undefined if the reply was sent automatically). Never throws.
   */
  async afterDecision(newItem: number | undefined, superseded: number[]): Promise<void> {
    if (!this.deps.ownerNumber) {
      if (newItem !== undefined) this.markNudge(newItem, "not_configured");
      return;
    }
    const current = this.num(STATE.current);
    if (current !== undefined && superseded.includes(current)) {
      // The customer wrote again: their newest item takes the old one's place (and a reply being typed follows it).
      if (this.num(STATE.typing) === current) this.setNum(STATE.typing, newItem);
      if (newItem === undefined) return this.advance();
      this.setNum(STATE.current, newItem);
      return this.show(newItem);
    }
    if (newItem === undefined) return;
    if (this.currentOpen()) return this.markNudge(newItem, "waiting");
    await this.advance();
    if (!this.deps.store.queueItem(newItem)?.nudge_status) this.markNudge(newItem, "waiting");
  }

  /** A message from the owner: a button tap, a typed 1/2/3, a shortcut, a reply being typed, or anything else. */
  async handle(m: IncomingMessage): Promise<void> {
    const { store, log } = this.deps;
    store.setOwnerLastAt(m.at);
    store.addOwnerChat("in", m.button ? `[${m.button.title || m.button.id}]` : (m.text ?? `<${m.type} message>`), m.at);
    const handled = await this.route(m);
    logLine(log, "owner_cmd", { cmd: handled.cmd, item: handled.item, result: handled.result });
    // The current item may not have reached the owner yet (their window was closed, or sending failed).
    const current = this.currentOpen();
    if (current && current.nudge_status !== "sent") await this.show(current.id);
    else if (!current && store.openCount()) await this.advance();
  }

  private async route(m: IncomingMessage): Promise<Handled> {
    if (m.button) {
      const parsed = parseButtonId(m.button.id);
      if (!parsed) return this.other("button");
      return this.act(parsed.action, parsed.item ?? this.num(STATE.current), "button");
    }
    const text = m.kind === "text" ? (m.text ?? "").trim() : "";
    const digit = /^[1-3]$/.exec(text);
    if (digit) {
      const id = (JSON.parse(this.deps.store.ownerState(STATE.buttons) ?? "[]") as string[])[Number(digit[0]) - 1];
      const parsed = id ? parseButtonId(id) : undefined;
      if (parsed) return this.act(parsed.action, parsed.item, "number");
    }
    const command = text ? parseCommand(text) : undefined;
    if (command?.cmd === "help") {
      await this.say(helpText(this.business));
      return { cmd: "help", result: "help" };
    }
    if (command?.cmd === "edit") {
      return command.text ? this.submit(command.item, command.text, "command") : this.act("change", command.item, "command");
    }
    if (command) return this.act(command.cmd === "ok" ? "send" : command.cmd === "skip" ? "ignore" : "force", command.item, "command");

    const typing = this.num(STATE.typing);
    const typingRow = typing !== undefined ? this.deps.store.queueItem(typing) : undefined;
    if (typingRow?.status === "open") {
      if (!text || /^\d$/.test(text)) {
        // A photo, or a lone digit that matched no button: never send that to a customer by mistake.
        await this.say(`${text ? "" : `${TEXT_ONLY} `}Type the reply you want to send to ${firstName(typingRow)}.`);
        return { cmd: "typed_reply", item: typingRow.id, result: "not_text" };
      }
      return this.submit(typingRow.id, m.text ?? text, "text");
    }
    return this.other("text");
  }

  /** Anything that isn't a command: show the current item again, or say nothing is waiting. */
  private async other(cmd: string): Promise<Handled> {
    const current = this.currentOpen();
    if (current) {
      await this.show(current.id);
      return { cmd, item: current.id, result: "reshown" };
    }
    await this.say(IDLE);
    return { cmd, result: "idle" };
  }

  private async act(action: Action, item: number | undefined, via: string): Promise<Handled> {
    const { store } = this.deps;
    const cmd = `${action}_${via}`;
    const row = item !== undefined ? store.queueItem(item) : undefined;
    if (!row) {
      await this.say(item === undefined ? IDLE : NOT_FOUND);
      return { cmd, item, result: "unknown_item" };
    }
    if (row.status !== "open") {
      await this.say(ALREADY_DONE);
      return { cmd, item, result: "closed" };
    }
    const who = firstName(row);
    switch (action) {
      case "send": {
        if (!row.draft) return this.act("reply", row.id, via);
        const issues = findIssues(row.draft, this.sources(row));
        if (issues.length) return this.warn(row, row.draft, issues, "the suggested reply", cmd);
        return this.sendToCustomer(row, row.draft, "sent", cmd);
      }
      case "change":
      case "reply":
        this.setNum(STATE.typing, row.id);
        await this.say(`Type the reply you want to send to ${who}.`);
        return { cmd, item: row.id, result: "typing" };
      case "force":
        if (!row.pending_edit) return this.act("change", row.id, via);
        return this.sendToCustomer(row, row.pending_edit, row.pending_edit === row.draft ? "sent" : "edited", cmd);
      case "ignore":
      case "done":
        store.closeQueueItem(row.id, "skipped", this.deps.now());
        await this.say(action === "ignore" ? `Okay, ignored. ${who} won't get a reply from me.` : "Okay ✅");
        await this.afterClosing(row.id);
        return { cmd, item: row.id, result: "skipped" };
    }
  }

  /** The owner's own reply text: fact checks only (the style checks are for AI drafts). */
  private async submit(item: number, text: string, via: string): Promise<Handled> {
    const cmd = `typed_reply_${via}`;
    const row = this.deps.store.queueItem(item);
    if (!row || row.status !== "open") {
      await this.say(row ? ALREADY_DONE : NOT_FOUND);
      return { cmd, item, result: row ? "closed" : "unknown_item" };
    }
    if (this.num(STATE.typing) === item) this.setNum(STATE.typing, undefined);
    const issues = findIssues(text, this.sources(row)).filter((i) => FACT_KINDS.includes(i.kind));
    if (issues.length) return this.warn(row, text, issues, "your reply", cmd);
    return this.sendToCustomer(row, text, "edited", cmd);
  }

  /** Explains the problems in plain words and keeps the text for [Send anyway]. Nothing is sent. */
  private async warn(row: QueueRow, text: string, issues: Issue[], subject: string, cmd: string): Promise<Handled> {
    this.deps.store.setPendingEdit(row.id, text);
    await this.sayButtons(headsUp(issues, subject, this.deps.profile), [button("force", row.id), button("change", row.id)], row.id);
    return { cmd, item: row.id, result: "guard_warning" };
  }

  /** Sends to the customer (SEND_MODE and the customer's 24h window apply), stores it as a business turn, closes the item. */
  private async sendToCustomer(row: QueueRow, text: string, resolution: Resolution, cmd: string): Promise<Handled> {
    const { store, transport, log, sendMode } = this.deps;
    const who = firstName(row);
    const lastCustomer = store.messages(row.conversation_id).filter((m) => m.role === "customer").at(-1);
    if (!windowOpen(lastCustomer && new Date(lastCustomer.at), this.deps.now())) {
      await this.sayButtons(
        `${who}'s last message is over 24 hours old, so WhatsApp won't let me send a normal reply. You can send ${who} a template from WhatsApp Manager.`,
        [button("done", row.id)],
        row.id,
      );
      return { cmd, item: row.id, result: "window_closed" };
    }
    try {
      await transport.sendText(row.wa_id, text);
    } catch (err) {
      logLine(log, "wa_send", { conv: row.conversation_id, item: row.id, result: "fail", reason: failureReason(err) });
      store.setPendingEdit(row.id, text);
      await this.sayButtons(`Sorry, sending to ${who} didn't work. Try again in a minute, or reply to ${who} yourself.`, [
        button("force", row.id, "Try again"),
        button("ignore", row.id),
      ], row.id);
      return { cmd, item: row.id, result: "send_failed" };
    }
    const now = this.deps.now();
    store.addMessage(row.conversation_id, { role: "business", kind: "text", type: "text", text, at: now, processed: true, sendMode });
    store.addDecision(row.conversation_id, { action: "sent", code: `owner_${resolution}`, bucket: row.bucket ?? undefined }, now);
    store.closeQueueItem(row.id, resolution, now);
    await this.say(sendMode === "live" ? `Sent to ${who} ✅` : `Test mode: this would have gone to ${who} ✅`);
    await this.afterClosing(row.id);
    return { cmd, item: row.id, result: resolution };
  }

  /** When the current item is closed, move on to the next one. */
  private async afterClosing(item: number): Promise<void> {
    if (this.num(STATE.typing) === item) this.setNum(STATE.typing, undefined);
    if (this.num(STATE.current) === item) await this.advance();
  }

  /** Makes the oldest open item current and shows it (nothing open: no current item). */
  private async advance(): Promise<void> {
    const next = this.deps.store.oldestOpen();
    this.setNum(STATE.current, next?.id);
    if (next) await this.show(next.id);
  }

  /** Sends an item's nudge if the owner's 24h window is open; otherwise it waits for the owner's next message. */
  private async show(item: number): Promise<void> {
    const { store } = this.deps;
    const row = store.queueItem(item);
    if (!row || row.status !== "open") return;
    if (!windowOpen(store.ownerLastAt(), this.deps.now())) {
      // TODO: send an approved utility template instead, so nudges don't depend on the owner writing daily.
      return this.markNudge(item, "needs_owner_template");
    }
    const last = store.messages(row.conversation_id).filter((m) => m.role === "customer").at(-1);
    const lastText = last ? (last.kind === "text" && last.text ? last.text : `<${last.type} message>`) : "";
    const { body, buttons } = formatNudge(row, lastText, store.openCount() - 1);
    this.markNudge(item, (await this.sayButtons(body, buttons, item)) ? "sent" : "failed");
  }

  private currentOpen(): QueueRow | undefined {
    const id = this.num(STATE.current);
    const row = id !== undefined ? this.deps.store.queueItem(id) : undefined;
    return row?.status === "open" ? row : undefined;
  }

  private sources(row: QueueRow) {
    return { profile: this.deps.profile, conversation: renderTurns(this.deps.store.messages(row.conversation_id), { customer: row.name ?? "", business: "" }) };
  }

  private markNudge(id: number, status: NudgeStatus): void {
    this.deps.store.setNudgeStatus(id, status, this.deps.now());
    logLine(this.deps.log, "nudge", { item: id, result: status });
  }

  private num(key: string): number | undefined {
    const value = this.deps.store.ownerState(key);
    return value === undefined ? undefined : Number(value);
  }

  private setNum(key: string, value: number | undefined): void {
    this.deps.store.setOwnerState(key, value === undefined ? undefined : String(value));
  }

  /** A text message to the owner (SEND_MODE applies), kept in owner_chat. Returns false if sending failed. */
  private async say(text: string, item?: number): Promise<boolean> {
    const { store, transport, log, ownerNumber } = this.deps;
    if (!ownerNumber) return false;
    try {
      await transport.sendText(ownerNumber, text);
    } catch (err) {
      logLine(log, "owner_reply", { result: "fail", reason: failureReason(err) });
      return false;
    }
    store.addOwnerChat("out", text, this.deps.now(), item);
    return true;
  }

  /**
   * A message with buttons. If WhatsApp refuses the buttons, the same text goes out with "Reply 1 for Send, ..."
   * instead. Either way, typing 1 / 2 / 3 then picks these buttons.
   */
  private async sayButtons(body: string, buttons: Button[], item?: number): Promise<boolean> {
    const { store, transport, log, ownerNumber } = this.deps;
    if (!ownerNumber) return false;
    const shown = `${body}\n${buttons.map((b) => `[${b.title}]`).join(" ")}`;
    let sent = false;
    try {
      await transport.sendButtons(ownerNumber, body, buttons);
      store.addOwnerChat("out", shown, this.deps.now(), item);
      sent = true;
    } catch (err) {
      logLine(log, "owner_reply", { kind: "buttons", result: "fail", reason: failureReason(err) });
      const choices = buttons.map((b, i) => `${i + 1} for ${b.title}`);
      const fallback = `${body}\n\nReply ${choices.length > 1 ? `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}` : choices[0]}.`;
      sent = await this.say(fallback, item);
    }
    if (sent) store.setOwnerState(STATE.buttons, JSON.stringify(buttons.map((b) => b.id)));
    return sent;
  }
}
