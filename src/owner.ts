// Owner approvals over WhatsApp (Stage 4): a short nudge for each new owner-queue item, and the owner's commands
// (ok / edit / force / skip / help). Commands are accepted only from OWNER_WA_NUMBER.
// The owner's chat follows the 24-hour rule too: if they haven't written to the business number in 24 hours,
// nudges wait (needs_owner_template) and go out the next time they write.
// Logs carry item numbers and codes only: never message text, names or numbers.
import { renderTurns, windowOpen } from "./decide.js";
import { checkDraft } from "./guard.js";
import { failureReason, logLine, type Logger } from "./llm.js";
import type { NudgeStatus, QueueRow, Resolution, Store } from "./store.js";
import type { IncomingMessage, SendMode, Transport } from "./transport.js";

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

export type Command = { cmd: "help" } | { cmd: "ok" | "skip" | "force"; item: number } | { cmd: "edit"; item: number; text: string };

/** The owner's command, or undefined if the text isn't one. Case doesn't matter; "#12" works as well as "12". */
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

export const HELP = [
  "Commands:",
  "ok 12: send item 12's draft to the customer",
  "edit 12 <text>: send your text instead (checked first)",
  "force 12: send your last edit for 12 even though it failed the checks",
  "skip 12: close item 12 without sending",
  "help: this list",
].join("\n");

const HINT = 'Not a command. Send "help" for the list.';
const MAX_CATCH_UP = 5;
const LAST_MESSAGE_CHARS = 150;

const KIND_LABEL: Record<QueueRow["kind"], string> = {
  handoff: "reply yourself",
  draft: "draft to approve",
  needs_template: "24h window closed",
};

/** The customer's first name for the owner, or their number if WhatsApp sent no name. */
const firstName = (row: Pick<QueueRow, "name" | "wa_id">) => row.name?.trim().split(/\s+/)[0] || `+${row.wa_id}`;

const clip = (text: string, max = LAST_MESSAGE_CHARS) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

const flagsOf = (row: QueueRow) => JSON.parse(row.flags) as string[];

/** The short WhatsApp message telling the owner about a queue item. */
export function formatNudge(row: QueueRow, lastMessage: string): string {
  const who = firstName(row);
  const n = row.id;
  const lines = [[`#${n} ${who}`, row.bucket, `${KIND_LABEL[row.kind]} (${row.code})`].filter(Boolean).join(" · "), `${who}: "${clip(lastMessage)}"`];
  const flags = flagsOf(row);
  if (row.kind === "needs_template") {
    lines.push(`${who}'s 24h window is closed: use a template in WhatsApp Manager, then skip ${n}.`, `Reply: skip ${n}`);
  } else if (row.draft) {
    const label = flags.length ? `Draft (failed ${flags.length} check${flags.length === 1 ? "" : "s"})` : "Draft";
    lines.push(`${label}: "${row.draft}"`, `Reply: ok ${n} / edit ${n} <new text> / skip ${n}`);
  } else {
    lines.push(`No draft: reply to ${who} yourself, or edit ${n} <text> to send through here.`, `Reply: edit ${n} <new text> / skip ${n}`);
  }
  return lines.join("\n");
}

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

interface Outcome {
  reply: string;
  result: string;
}

export class OwnerDesk {
  constructor(private readonly deps: OwnerDeps) {}

  /** True only for OWNER_WA_NUMBER, compared as digits-only E.164. */
  isOwner(from: string): boolean {
    return !!this.deps.ownerNumber && normalizeNumber(from) === this.deps.ownerNumber;
  }

  /** Tells the owner about a new queue item, if their 24-hour window is open. Never throws. */
  async nudge(itemId: number): Promise<void> {
    const row = this.deps.store.queueItem(itemId);
    if (!row) return;
    if (!this.deps.ownerNumber) return this.markNudge(row.id, "not_configured");
    if (!windowOpen(this.deps.store.ownerLastAt(), this.deps.now())) {
      // TODO: send an approved utility template instead, so nudges don't depend on the owner writing daily.
      return this.markNudge(row.id, "needs_owner_template");
    }
    await this.sendNudge(row);
  }

  /** A message from the owner: run the command, reply, then send any nudges that were waiting for their window. */
  async handle(m: IncomingMessage): Promise<void> {
    const { store, log } = this.deps;
    store.setOwnerLastAt(m.at);
    const command = m.kind === "text" && m.text ? parseCommand(m.text) : undefined;
    const item = command && "item" in command ? command.item : undefined;
    store.addOwnerChat("in", m.text ?? `<${m.type} message>`, m.at, item);
    const outcome = command ? await this.run(command) : { reply: HINT, result: "not_a_command" };
    logLine(log, "owner_cmd", { cmd: command?.cmd ?? "none", item, result: outcome.result });
    await this.say(outcome.reply, item);
    await this.catchUp();
  }

  private async run(command: Command): Promise<Outcome> {
    if (command.cmd === "help") return { reply: HELP, result: "help" };
    const { store, profile } = this.deps;
    const n = command.item;
    const row = store.queueItem(n);
    if (!row) return { reply: `No open item #${n}.`, result: "unknown_item" };
    if (row.status !== "open") return { reply: `#${n} is already closed (${row.resolution ?? "done"}).`, result: "closed" };
    const who = firstName(row);

    switch (command.cmd) {
      case "skip":
        store.closeQueueItem(n, "skipped", this.deps.now());
        return { reply: `Skipped #${n} (${who}). Nothing was sent.`, result: "skipped" };
      case "ok": {
        if (!row.draft) return { reply: `#${n} has no draft. Send edit ${n} <text>, or skip ${n}.`, result: "no_draft" };
        const flags = flagsOf(row);
        if (flags.length) {
          store.setPendingEdit(n, row.draft);
          return { reply: failedChecks(`#${n}'s draft failed the checks`, flags, n), result: "guard_failed" };
        }
        return this.sendToCustomer(row, row.draft, "sent");
      }
      case "edit": {
        if (!command.text) return { reply: `Add your text: edit ${n} <text>`, result: "missing_text" };
        const conversation = renderTurns(store.messages(row.conversation_id), { customer: row.name ?? "", business: "" });
        const flags = checkDraft(command.text, { profile, conversation });
        if (flags.length) {
          store.setPendingEdit(n, command.text);
          return { reply: failedChecks(`Not sent: your text for #${n} failed the checks`, flags, n), result: "guard_failed" };
        }
        return this.sendToCustomer(row, command.text, "edited");
      }
      case "force": {
        if (!row.pending_edit) return { reply: `Nothing to force for #${n}. Send edit ${n} <text> first.`, result: "nothing_to_force" };
        return this.sendToCustomer(row, row.pending_edit, row.pending_edit === row.draft ? "sent" : "edited");
      }
    }
  }

  /** Sends to the customer (SEND_MODE applies), stores it as a business turn, and closes the item. */
  private async sendToCustomer(row: QueueRow, text: string, resolution: Resolution): Promise<Outcome> {
    const { store, transport, log, sendMode } = this.deps;
    const n = row.id;
    const who = firstName(row);
    const lastCustomer = store.messages(row.conversation_id).filter((m) => m.role === "customer").at(-1);
    if (!windowOpen(lastCustomer && new Date(lastCustomer.at), this.deps.now())) {
      return {
        reply: `Not sent: ${who}'s 24h window is closed, so WhatsApp only allows a template. Send one from WhatsApp Manager, then skip ${n}.`,
        result: "window_closed",
      };
    }
    try {
      await transport.sendText(row.wa_id, text);
    } catch (err) {
      logLine(log, "wa_send", { conv: row.conversation_id, item: n, result: "fail", reason: failureReason(err) });
      return { reply: `Sending to ${who} failed. #${n} is still open: try again, or reply yourself.`, result: "send_failed" };
    }
    const now = this.deps.now();
    store.addMessage(row.conversation_id, { role: "business", kind: "text", type: "text", text, at: now, processed: true, sendMode });
    store.addDecision(row.conversation_id, { action: "sent", code: `owner_${resolution}`, bucket: row.bucket ?? undefined }, now);
    store.closeQueueItem(n, resolution, now);
    return {
      reply: sendMode === "live" ? `Sent to ${who} (#${n}).` : `Dry run: would send to ${who} (#${n}). Nothing was sent (SEND_MODE=dry-run).`,
      result: resolution,
    };
  }

  /** Nudges that waited for the owner's window, oldest first, at most MAX_CATCH_UP at a time. */
  private async catchUp(): Promise<void> {
    const waiting = this.deps.store.waitingNudges();
    for (const row of waiting.slice(0, MAX_CATCH_UP)) {
      if (!(await this.sendNudge(row))) return;
    }
    const more = waiting.length - MAX_CATCH_UP;
    if (more > 0) await this.say(`…and ${more} more waiting. See npm run queue, or send any message for the next ${MAX_CATCH_UP}.`);
  }

  private async sendNudge(row: QueueRow): Promise<boolean> {
    const last = this.deps.store.messages(row.conversation_id).filter((m) => m.role === "customer").at(-1);
    const lastText = last ? (last.kind === "text" && last.text ? last.text : `<${last.type} message>`) : "";
    const ok = await this.say(formatNudge(row, lastText), row.id);
    this.markNudge(row.id, ok ? "sent" : "failed");
    return ok;
  }

  private markNudge(id: number, status: NudgeStatus): void {
    this.deps.store.setNudgeStatus(id, status, this.deps.now());
    logLine(this.deps.log, "nudge", { item: id, result: status });
  }

  /** A message to the owner (SEND_MODE applies), kept in owner_chat. Returns false if sending failed. */
  private async say(text: string, itemId?: number): Promise<boolean> {
    const { store, transport, log, ownerNumber } = this.deps;
    if (!ownerNumber) return false;
    try {
      await transport.sendText(ownerNumber, text);
    } catch (err) {
      logLine(log, "owner_reply", { result: "fail", reason: failureReason(err) });
      return false;
    }
    store.addOwnerChat("out", text, this.deps.now(), itemId);
    return true;
  }
}

function failedChecks(heading: string, flags: string[], n: number): string {
  return [`${heading}:`, ...flags.map((f) => `- ${f}`), `Send anyway: force ${n}`, `Or send a new version: edit ${n} <text>`].join("\n");
}
