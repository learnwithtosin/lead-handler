// Owner approvals over WhatsApp, written for a non-technical owner.
// Every queue item is sent to the owner as soon as it's created, each with its own buttons
// ([Send] [Change it] [Ignore], or [Reply] [Ignore] when there's no suggested reply). Item numbers are never shown;
// they ride in the button IDs ("send:12"), so a late tap still reaches the right item.
// Typed text after [Change it] / [Reply]: if the owner swipe-replied to one of our messages (WhatsApp context.id),
// it goes to that message's customer; otherwise to the customer whose Change it / Reply they tapped most recently.
// Confirmations always name the customer ("Sent to Ada ✅"), so a mix-up is visible. Fact problems in the owner's
// text are explained in plain words with [Send anyway] [Change it]. Typing 1 / 2 / 3 picks a button.
// Auto-replies (AUTO_REPLY=simple) are reported with a short FYI, no buttons (OWNER_FYI=each).
// Hidden shortcuts for power users: ok N / edit N <text> / skip N / force N / help.
// Commands are accepted only from OWNER_WA_NUMBER. The owner's chat follows the 24-hour rule too: if they haven't
// written in 24 hours, nudges wait (needs_owner_template) and go out the next time they write.
// Logs carry item numbers and codes only: never message text, names or numbers.
import { profileField, type QuestionType } from "./classify.js";
import { renderTurns, sinceLastReply, windowOpen, type AutoReply } from "./decide.js";
import type { CrmSync } from "./hubspot.js";
import { amountsIn, FACT_KINDS, findIssues, paymentDetails, type Issue } from "./guard.js";
import { failureReason, logLine, type Logger } from "./llm.js";
import type { NudgeStatus, OwnerChatRow, QueueRow, Resolution, Store } from "./store.js";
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

/** A swiped "ok" on a message the owner hasn't asked to change means Send, not "send the word ok to the customer". */
const APPROVE = /^(?:ok|okay|yes|yep|send|send it|👍)[.!]*$/i;

export type Action = "send" | "change" | "ignore" | "reply" | "force" | "done" | "free" | "booked";
const ACTIONS: Action[] = ["send", "change", "ignore", "reply", "force", "done", "free", "booked"];

const TITLES: Record<Action, string> = {
  send: "Send",
  change: "Change it",
  ignore: "Ignore",
  reply: "Reply",
  force: "Send anyway",
  done: "Done",
  free: "Yes, free",
  booked: "No, booked",
};

/** A reply button for one item: the id carries the item, so a late tap still finds it. */
export const button = (action: Action, item: number, title = TITLES[action]): Button => ({ id: `${action}:${item}`, title });

/** "send:12" -> { action: "send", item: 12 }. A bare "send" means the newest open item (used by the simulator). */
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
const MAX_CATCH_UP = 5;

export const helpText = (business: string, autoReply: AutoReply) =>
  [
    autoReply === "simple"
      ? `I'm your ${business} assistant. I answer simple questions (prices, packages, booking) myself and tell you; everything else I send you here with a suggested reply.`
      : `I'm your ${business} assistant. When a customer writes, I'll send you their message here with a suggested reply.`,
    "Tap Send, Change it or Ignore under each message (or type 1, 2 or 3). To answer one yourself, tap Change it, or swipe right on it and type your reply.",
  ].join("\n");

const LAST_MESSAGE_CHARS = 150;

/** The customer's first name for the owner, or their number if WhatsApp sent no name. */
export const firstName = (row: { name: string | null; wa_id: string }) => row.name?.trim().split(/\s+/)[0] || `+${row.wa_id}`;

const clip = (text: string, max: number) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

// --- Availability ------------------------------------------------------------------------------

const FULL_WEEKDAY = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
/** Short forms only count next to a day number ("Sat 19th"): on their own, "sat", "sun" and "wed" are ordinary words. */
const WEEKDAY = `${FULL_WEEKDAY}|mon|tues?|wed|thur?s?|fri|sat|sun`;
const MONTH_NAME =
  "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec";
const ORDINAL = "(?:st|nd|rd|th)?";
/** Most specific first: at the same position, "Saturday 19th" wins over "Saturday". */
const DATE_PHRASE = new RegExp(
  [
    String.raw`(?:(?:this|next)\s+)?(?:${WEEKDAY})\.?,?\s+(?:the\s+)?\d{1,2}${ORDINAL}(?:\s+(?:of\s+)?(?:${MONTH_NAME}))?`,
    String.raw`\d{1,2}${ORDINAL}\s+(?:of\s+)?(?:${MONTH_NAME})`,
    String.raw`(?:${MONTH_NAME})\s+\d{1,2}${ORDINAL}`,
    String.raw`\d{1,2}\/\d{1,2}(?:\/\d{2,4})?`,
    String.raw`(?:this|next)\s+(?:weekend|${FULL_WEEKDAY})`,
    String.raw`the\s+\d{1,2}(?:st|nd|rd|th)`,
    String.raw`tomorrow|today|tonight`,
    FULL_WEEKDAY,
  ]
    .map((p) => `\\b(?:${p})\\b`)
    .join("|"),
  "gi",
);
const NAME_WORD = new RegExp(`\\b(?:${WEEKDAY}|${MONTH_NAME})\\b`, "gi");

/**
 * The one date the customer asked about. said: their own words ("Saturday 19th", "tomorrow", "this weekend").
 * date: what to write in a reply: an absolute date as they wrote it, a relative one (today, tonight, tomorrow,
 * [this/next] <weekday>) worked out from when they wrote, in Africa/Lagos ("Saturday 19th"), and undefined if it
 * can't be pinned to one day ("this weekend").
 * Undefined if there's no date, or more than one ("the 14th or Sunday"): a one-tap yes/no would be ambiguous.
 */
export function customerDate(text: string, at: Date): { said: string; date?: string } | undefined {
  const tidy = (d: string) => d.replace(/\s+/g, " ").replace(NAME_WORD, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
  const found = [...new Set([...text.matchAll(DATE_PHRASE)].map((m) => tidy(m[0])))];
  if (found.length !== 1) return undefined;
  const said = found[0];
  const relative = resolveRelative(said, at);
  return { said, date: relative === null ? said : relative };
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

/** The calendar day in Lagos (UTC+1, no daylight saving), as a UTC-midnight Date for day arithmetic. */
function lagosDay(at: Date): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", year: "numeric", month: "numeric", day: "numeric" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
}

/**
 * A relative date worked out from at: "Saturday 19th" (with the month if it isn't at's month: "Thursday 1st January").
 * undefined: relative but not one day ("this weekend"). null: not relative (an absolute date; use it as written).
 * "next Saturday" and a bare "Saturday" both mean the first Saturday after today; "this Saturday" can be today.
 */
export function resolveRelative(said: string, at: Date): string | undefined | null {
  const s = said.toLowerCase();
  const today = lagosDay(at);
  let ahead: number;
  if (s === "today" || s === "tonight") ahead = 0;
  else if (s === "tomorrow") ahead = 1;
  else if (/weekend/.test(s)) return undefined;
  else {
    const m = /^(?:(this|next)\s+)?([a-z]+)$/.exec(s);
    const target = m ? WEEKDAYS.indexOf(m[2]) : -1;
    if (target < 0) return null;
    ahead = (target - today.getUTCDay() + 7) % 7;
    if (ahead === 0 && m![1] !== "this") ahead = 7;
  }
  const day = new Date(today.getTime() + ahead * 86_400_000);
  const name = WEEKDAYS[day.getUTCDay()];
  const month = day.getUTCMonth() === today.getUTCMonth() ? "" : ` ${MONTHS[day.getUTCMonth()]}`;
  return `${name[0].toUpperCase()}${name.slice(1)} ${ordinal(day.getUTCDate())}${month}`;
}

/** The profile's deposit percentage ("Deposit: 50% to book" -> 50), if it states one. */
export function depositPercent(profile: string): number | undefined {
  const m = /deposit\W{0,3}(?:of\s+)?(\d{1,3})\s?%|(\d{1,3})\s?%\s+deposit/i.exec(profile);
  return m ? Number(m[1] ?? m[2]) : undefined;
}

/** The short reply for [Yes, free] / [No, booked], from the customer's date ("that date" if it isn't one day) and the profile. */
export function availabilityReply(free: boolean, date: string | undefined, profile: string): string {
  date ??= "that date";
  if (!free) return `Sorry, ${date} is already booked. Do you have another date in mind?`;
  const deposit = depositPercent(profile);
  return `Good news, ${date} is free! Want me to hold it?${deposit ? ` A ${deposit}% deposit secures the date.` : ""}`;
}

type AskedDate = ReturnType<typeof customerDate>;

/** An availability question about one clear date: answered with [Yes, free] [No, booked] [Reply]. */
const isAvailability = (row: QueueRow, date: AskedDate) => row.code === "availability" && row.kind !== "needs_template" && !!date;

/** "Saturday 19th"; a worked-out date also shows what the customer said, so the owner can catch a misreading. */
const askedText = (asked: NonNullable<AskedDate>) =>
  asked.date === asked.said ? asked.said : asked.date ? `${asked.date} (they said "${asked.said}")` : `"${asked.said}"`;

/** A non-text message in plain words: "a photo 📷", "a voice note 🎤". */
export function mediaWords(type: string): string {
  const words: Record<string, string> = {
    image: "a photo 📷",
    audio: "a voice note 🎤",
    video: "a video 🎥",
    document: "a document",
    sticker: "a sticker",
    location: "their location 📍",
    contacts: "a contact card",
    reaction: "a reaction",
  };
  return words[type] ?? "a message I can't read here";
}

/** At most this many of the customer's files are forwarded with one nudge. */
const MAX_FORWARDED = 3;

/** The customer wants to pay or asks how ("how do I pay?", "send your account details", "make I pay"). */
const WANTS_TO_PAY =
  /\b(?:(?:i|we) (?:want|wan|wanna|would like|'d like) to pay|how (?:do|can|will|should) (?:i|we) pay|ready to pay|make i pay|pay (?:the |my |a )?deposit|make (?:the |a )?(?:payment|deposit|transfer)|(?:send|give|share|drop)(?: me| us)? (?:the |your )?(?:account|bank|payment)(?: details| number| info)?|account (?:number|details)|bank details|payment details|where (?:do|can|should) (?:i|we) (?:pay|send)|transfer (?:the )?(?:money|deposit|payment))\b/i;

export function wantsToPay(text: string): boolean {
  return WANTS_TO_PAY.test(text);
}

/**
 * The nudge for one item: plain words, no item number, with its own buttons. date: the customer's date, if any.
 * paymentMissing: they want to pay and the profile has no payment details, so the owner is told to add or type them.
 */
export function formatNudge(row: QueueRow, lastMessage: string, date?: AskedDate, paymentMissing = false): { body: string; buttons: Button[] } {
  const who = firstName(row);
  const media = /^<(\w+) message>$/.exec(lastMessage)?.[1];
  const head = [`New message from ${who} 👋`, media ? `${who} sent ${mediaWords(media)}` : `"${clip(lastMessage, LAST_MESSAGE_CHARS)}"`];
  if (paymentMissing && row.kind !== "needs_template") head.push(`${who} wants to pay. Add your payment details to the profile or type them in.`);
  let middle: string[];
  let buttons: Button[];
  if (isAvailability(row, date)) {
    middle = [`Is ${askedText(date!)} free?`];
    buttons = [button("free", row.id), button("booked", row.id), button("reply", row.id)];
  } else if (row.kind === "needs_template") {
    middle = [`It's been over 24 hours since ${who} wrote, so WhatsApp won't let me send a normal reply. You can send ${who} a template from WhatsApp Manager.`];
    buttons = [button("done", row.id)];
  } else if (row.draft) {
    middle = ["Suggested reply:", `"${row.draft}"`];
    buttons = [button("send", row.id), button("change", row.id), button("ignore", row.id)];
  } else {
    middle = ["I didn't write a reply for this one. Tap Reply to type your answer."];
    buttons = [button("reply", row.id), button("ignore", row.id)];
  }
  let body = [...head, ...middle].join("\n");
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY - 1)}…`;
  return { body, buttons };
}

/** Plain words for each simple question type, used when the AI gave no topic. */
const TOPICS: Partial<Record<QuestionType, string>> = {
  price: "prices",
  included: "what's included",
  location: "where you work",
  booking: "how to book",
  payment: "the deposit and payment",
  turnaround: "how long delivery takes",
  portfolio: "your portfolio",
};

/** OWNER_FYI_DETAIL: "short" (default): one line with the topic; "full": the whole reply. */
export type FyiDetail = "short" | "full";

/**
 * The FYI after an auto-reply.
 * short: "✅ Auto-replied to Shosh: Mini Portrait price (₦60,000)" (the first ₦ amount in the reply, if any).
 * full: "Shosh asked about the Mini Portrait price. I replied: "…" ✅".
 */
export function formatFyi(who: string, topic: string | undefined, questionType: QuestionType, reply: string, sendMode: SendMode, detail: FyiDetail = "full"): string {
  const about = topic?.replace(/[.!?]+$/, "").trim() || TOPICS[questionType] || "something simple";
  if (detail === "short") {
    const subject = about.replace(/^(?:the|their|your|a|an)\s+/i, "");
    const amount = amountsIn(reply)[0]?.text;
    const label = `${subject[0].toUpperCase()}${subject.slice(1)}${amount ? ` (${amount})` : ""}`;
    return sendMode === "live" ? `✅ Auto-replied to ${who}: ${label}` : `✅ Test mode: would have auto-replied to ${who}: ${label}`;
  }
  const replied = sendMode === "live" ? "I replied" : "Test mode: I would have replied";
  return `${who} asked about ${about}. ${replied}: "${reply}" ✅`;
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
    case "account":
      return `${subject} has the number ${issue.text}, which isn't the account number in your business details.`;
    case "claim":
      return `${subject} says "${issue.text}". Only send that if you're sure it's true.`;
    case "policy":
      return `${subject} says "${issue.text}", which isn't in your business details.`;
    case "extra":
      return `${subject} also brings up payment ("${issue.text}"), which the customer didn't ask about.`;
    case "banned":
      return `${subject} says "${issue.text}", which can sound like a robot.`;
    case "greeting":
      return `${subject} starts with "${issue.text}" again, though you're already chatting.`;
    case "repeat":
      return `${subject} starts the same way as your last message.`;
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

export type OwnerFyi = "each" | "off";

export interface OwnerDeps {
  store: Store;
  transport: Transport;
  profile: string;
  log: Logger;
  sendMode: SendMode;
  /** OWNER_WA_NUMBER, already normalised. Undefined: no nudges and no commands. */
  ownerNumber?: string;
  /** OWNER_FYI: "each" (default) tells the owner about every auto-reply; "off" doesn't. */
  ownerFyi?: OwnerFyi;
  /** OWNER_FYI_DETAIL: "short" (default) or "full". */
  ownerFyiDetail?: FyiDetail;
  autoReply?: AutoReply;
  /** HubSpot sync: a note when the owner's reply goes out. */
  crm?: CrmSync;
  now: () => Date;
}

/** typing_items: items the owner tapped Change it / Reply on, most recent last. last_buttons: the latest button IDs. */
const STATE = { typing: "typing_items", buttons: "last_buttons" } as const;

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
   * After a new decision for a conversation: tell the owner about the new item straight away.
   * superseded: that conversation's older items it replaced. Never throws.
   */
  async afterDecision(newItem: number | undefined, superseded: number[]): Promise<void> {
    for (const id of superseded) this.removeTyping(id);
    if (newItem === undefined) return;
    if (!this.deps.ownerNumber) return this.markNudge(newItem, "not_configured");
    await this.show(newItem);
  }

  /** After an auto-reply: a short FYI with no buttons (OWNER_FYI=each). Skipped if the owner's 24h window is closed. */
  async fyi(customer: { name: string | null; wa_id: string }, topic: string | undefined, questionType: QuestionType, reply: string): Promise<void> {
    if (!this.deps.ownerNumber || this.deps.ownerFyi === "off") return;
    // TODO: OWNER_FYI=daily, one summary of the day's auto-replies (it could go in the utility template below).
    if (!windowOpen(this.deps.store.ownerLastAt(), this.deps.now())) {
      logLine(this.deps.log, "fyi", { result: "needs_owner_template" });
      return;
    }
    const sent = await this.say(formatFyi(firstName(customer), topic, questionType, reply, this.deps.sendMode, this.deps.ownerFyiDetail ?? "short"));
    logLine(this.deps.log, "fyi", { result: sent ? "sent" : "failed" });
  }

  /** A message from the owner: a button tap, a typed 1/2/3, a shortcut, a reply being typed, or anything else. */
  async handle(m: IncomingMessage): Promise<void> {
    const { store, log } = this.deps;
    store.setOwnerLastAt(m.at);
    store.addOwnerChat("in", m.button ? `[${m.button.title || m.button.id}]` : (m.text ?? `<${m.type} message>`), m.at, undefined, { waMessageId: m.id });
    const handled = await this.route(m);
    logLine(log, "owner_cmd", { cmd: handled.cmd, item: handled.item, result: handled.result });
    await this.catchUp();
  }

  private async route(m: IncomingMessage): Promise<Handled> {
    const { store } = this.deps;
    // A swipe-reply points at one of our messages, and so at its item and its buttons.
    const replyTo: OwnerChatRow | undefined = m.contextId ? store.ownerChatByWaId(m.contextId) : undefined;

    if (m.button) {
      const parsed = parseButtonId(m.button.id);
      if (!parsed) return this.other("button");
      return this.act(parsed.action, parsed.item ?? store.newestOpen()?.id, "button");
    }
    const text = m.kind === "text" ? (m.text ?? "").trim() : "";
    const digit = /^[1-3]$/.exec(text);
    if (digit) {
      const ids = JSON.parse(replyTo?.buttons ?? store.ownerState(STATE.buttons) ?? "[]") as string[];
      const parsed = ids[Number(digit[0]) - 1] ? parseButtonId(ids[Number(digit[0]) - 1]) : undefined;
      if (parsed) return this.act(parsed.action, parsed.item, replyTo ? "swipe_number" : "number");
    }
    const command = text ? parseCommand(text) : undefined;
    if (command?.cmd === "help") {
      await this.say(helpText(this.business, this.deps.autoReply ?? "simple"));
      return { cmd: "help", result: "help" };
    }
    if (command?.cmd === "edit") {
      return command.text ? this.submit(command.item, command.text, "command") : this.act("change", command.item, "command");
    }
    if (command) return this.act(command.cmd === "ok" ? "send" : command.cmd === "skip" ? "ignore" : "force", command.item, "command");

    // Swiped onto a message about a customer: the text is for THAT customer.
    if (replyTo?.item_id != null) {
      const id = replyTo.item_id;
      if (!this.typing().includes(id) && APPROVE.test(text)) return this.act("send", id, "swipe");
      if (!text || /^\d$/.test(text)) return this.askForText(id, "swipe", !text);
      return this.submit(id, m.text ?? text, "swipe");
    }
    // Otherwise: the customer whose Change it / Reply was tapped most recently.
    const latest = this.typing().at(-1);
    if (latest !== undefined) {
      // A photo, or a lone digit that matched no button: never send that to a customer by mistake.
      if (!text || /^\d$/.test(text)) return this.askForText(latest, "text", !text);
      return this.submit(latest, m.text ?? text, "text");
    }
    return this.other("text");
  }

  /** Anything that isn't a command or a reply. */
  private async other(cmd: string): Promise<Handled> {
    const { store } = this.deps;
    if (store.waitingNudges().length) return { cmd, result: "catch_up" }; // catchUp() sends them right after
    const open = store.openCount();
    if (open) {
      await this.say(`You have ${open} customer${open === 1 ? "" : "s"} waiting for an answer. Tap a button under their message, or swipe right on it to reply.`);
      return { cmd, result: "waiting" };
    }
    await this.say(IDLE);
    return { cmd, result: "idle" };
  }

  /** Asks again for the reply text (after a photo, or a lone digit that matched no button). */
  private async askForText(item: number, via: string, photo: boolean): Promise<Handled> {
    const row = this.deps.store.queueItem(item);
    if (!row || row.status !== "open") return this.act("change", item, via); // explains it's done
    await this.say(`${photo ? `${TEXT_ONLY} ` : ""}Type the reply you want to send to ${firstName(row)}.`, row.id);
    return { cmd: `typed_reply_${via}`, item: row.id, result: "not_text" };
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
      await this.say(this.closedText(row));
      return { cmd, item, result: "closed" };
    }
    const who = firstName(row);
    switch (action) {
      case "send": {
        if (!row.draft) return this.act("reply", row.id, via);
        const issues = findIssues(row.draft, this.sources(row));
        if (issues.length) return this.warn(row, row.draft, issues, `the suggested reply to ${who}`, cmd);
        return this.sendToCustomer(row, row.draft, "sent", cmd);
      }
      case "change":
      case "reply":
        this.addTyping(row.id);
        await this.say(`Type the reply you want to send to ${who}.`, row.id);
        return { cmd, item: row.id, result: "typing" };
      case "force":
        if (!row.pending_edit) return this.act("change", row.id, via);
        return this.sendToCustomer(row, row.pending_edit, row.pending_edit === row.draft ? "sent" : "edited", cmd);
      case "free":
      case "booked": {
        const asked = this.dateFor(row);
        if (!asked) return this.act("reply", row.id, via); // no single date to answer about: let the owner type it
        const text = availabilityReply(action === "free", asked.date, this.deps.profile);
        // Fact checks, except the one the owner just confirmed by tapping [Yes, free] ("is free").
        const issues = findIssues(text, this.sources(row)).filter((i) => FACT_KINDS.includes(i.kind) && !(action === "free" && i.kind === "claim"));
        if (issues.length) return this.warn(row, text, issues, `the reply to ${who}`, cmd);
        return this.sendToCustomer(row, text, action === "free" ? "yes_free" : "no_booked", cmd);
      }
      case "ignore":
      case "done":
        store.closeQueueItem(row.id, "skipped", this.deps.now());
        this.removeTyping(row.id);
        await this.say(action === "ignore" ? `Okay, ignored. ${who} won't get a reply from me.` : `Okay ✅ (${who})`, row.id);
        return { cmd, item: row.id, result: "skipped" };
    }
  }

  private closedText(row: QueueRow): string {
    return row.resolution === "superseded" ? `${firstName(row)} sent a newer message, so I've replaced this one.` : ALREADY_DONE;
  }

  /** The owner's own reply text: fact checks only (the style checks are for AI drafts). */
  private async submit(item: number, text: string, via: string): Promise<Handled> {
    const cmd = `typed_reply_${via}`;
    const row = this.deps.store.queueItem(item);
    if (!row || row.status !== "open") {
      await this.say(row ? this.closedText(row) : NOT_FOUND);
      return { cmd, item, result: row ? "closed" : "unknown_item" };
    }
    this.removeTyping(item);
    const issues = findIssues(text, this.sources(row)).filter((i) => FACT_KINDS.includes(i.kind));
    if (issues.length) return this.warn(row, text, issues, `your reply to ${firstName(row)}`, cmd);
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
      await this.sayButtons(
        `Sorry, sending to ${who} didn't work. Try again in a minute, or reply to ${who} yourself.`,
        [button("force", row.id, "Try again"), button("ignore", row.id)],
        row.id,
      );
      return { cmd, item: row.id, result: "send_failed" };
    }
    const now = this.deps.now();
    store.addMessage(row.conversation_id, { role: "business", kind: "text", type: "text", text, at: now, processed: true, sendMode });
    store.addDecision(row.conversation_id, { action: "sent", code: `owner_${resolution}`, bucket: row.bucket ?? undefined }, now);
    store.closeQueueItem(row.id, resolution, now);
    this.deps.crm?.after(row.conversation_id, { bucket: row.bucket ?? undefined, sent: "owner" });
    this.removeTyping(row.id);
    await this.say(sendMode === "live" ? `Sent to ${who} ✅` : `Test mode: this would have gone to ${who} ✅`, row.id);
    return { cmd, item: row.id, result: resolution };
  }

  /** Nudges that waited for the owner's window (or failed), oldest first, at most MAX_CATCH_UP at a time. */
  private async catchUp(): Promise<void> {
    const waiting = this.deps.store.waitingNudges();
    for (const row of waiting.slice(0, MAX_CATCH_UP)) await this.show(row.id);
    const more = waiting.length - MAX_CATCH_UP;
    if (more > 0) await this.say(`…and ${more} more. Send any message to see the next ones.`);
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
    const burstText = sinceLastReply(store.messages(row.conversation_id)).map((m) => m.text ?? "").join("\n");
    const paymentMissing = !paymentDetails(this.deps.profile) && wantsToPay(burstText);
    const { body, buttons } = formatNudge(row, lastText, this.dateFor(row), paymentMissing);
    await this.forwardMedia(row);
    this.markNudge(item, (await this.sayButtons(body, buttons, item)) ? "sent" : "failed");
  }

  /**
   * Re-sends the customer's photos, voice notes... (since the business last wrote) to the owner, just before the nudge.
   * A failure is only logged: the nudge still goes, with the plain words ("Ada sent a photo 📷").
   */
  private async forwardMedia(row: QueueRow): Promise<void> {
    const { store, transport, log } = this.deps;
    const files = sinceLastReply(store.messages(row.conversation_id)).filter((m) => m.media_id).slice(-MAX_FORWARDED);
    for (const m of files) {
      try {
        const id = await transport.forwardMedia(this.deps.ownerNumber!, m.media_id!, m.type);
        // Kept like any message to the owner, so swiping a reply onto the photo answers this customer.
        store.addOwnerChat("out", `<${m.type} forwarded>`, this.deps.now(), row.id, { waMessageId: id });
        logLine(log, "media_forward", { item: row.id, type: m.type, result: "sent" });
      } catch (err) {
        logLine(log, "media_forward", { item: row.id, type: m.type, result: "failed", reason: failureReason(err) });
      }
    }
  }

  /** The date in the customer's messages since the business last wrote (the question being answered). */
  private dateFor(row: QueueRow): AskedDate {
    const burst = sinceLastReply(this.deps.store.messages(row.conversation_id));
    const last = burst.at(-1);
    // Relative dates count from the customer's last message, not from when the owner taps.
    return last ? customerDate(burst.map((m) => m.text ?? "").join("\n"), new Date(last.at)) : undefined;
  }

  private sources(row: QueueRow) {
    return { profile: this.deps.profile, conversation: renderTurns(this.deps.store.messages(row.conversation_id), { customer: row.name ?? "", business: "" }) };
  }

  private markNudge(id: number, status: NudgeStatus): void {
    this.deps.store.setNudgeStatus(id, status, this.deps.now());
    logLine(this.deps.log, "nudge", { item: id, result: status });
  }

  private typing(): number[] {
    return JSON.parse(this.deps.store.ownerState(STATE.typing) ?? "[]") as number[];
  }

  private addTyping(item: number): void {
    this.deps.store.setOwnerState(STATE.typing, JSON.stringify([...this.typing().filter((i) => i !== item), item]));
  }

  private removeTyping(item: number): void {
    const items = this.typing();
    if (items.includes(item)) this.deps.store.setOwnerState(STATE.typing, JSON.stringify(items.filter((i) => i !== item)));
  }

  /** A text message to the owner (SEND_MODE applies), kept in owner_chat with its WhatsApp ID. False if sending failed. */
  private async say(text: string, item?: number): Promise<boolean> {
    const { store, transport, log, ownerNumber } = this.deps;
    if (!ownerNumber) return false;
    let waMessageId: string | undefined;
    try {
      waMessageId = await transport.sendText(ownerNumber, text);
    } catch (err) {
      logLine(log, "owner_reply", { result: "fail", reason: failureReason(err) });
      return false;
    }
    store.addOwnerChat("out", text, this.deps.now(), item, { waMessageId });
    return true;
  }

  /**
   * A message with buttons. If WhatsApp refuses the buttons, the same text goes out with "Reply 1 for Send, ..."
   * instead. Either way, typing 1 / 2 / 3 (or swiping onto this message and typing it) picks these buttons.
   */
  private async sayButtons(body: string, buttons: Button[], item: number): Promise<boolean> {
    const { store, transport, log, ownerNumber } = this.deps;
    if (!ownerNumber) return false;
    const ids = buttons.map((b) => b.id);
    let waMessageId: string | undefined;
    let shown: string;
    try {
      waMessageId = await transport.sendButtons(ownerNumber, body, buttons);
      shown = `${body}\n${buttons.map((b) => `[${b.title}]`).join(" ")}`;
    } catch (err) {
      logLine(log, "owner_reply", { kind: "buttons", result: "fail", reason: failureReason(err) });
      const choices = buttons.map((b, i) => `${i + 1} for ${b.title}`);
      shown = `${body}\n\nReply ${choices.length > 1 ? `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}` : choices[0]}.`;
      try {
        waMessageId = await transport.sendText(ownerNumber, shown);
      } catch (err2) {
        logLine(log, "owner_reply", { result: "fail", reason: failureReason(err2) });
        return false;
      }
    }
    store.addOwnerChat("out", shown, this.deps.now(), item, { waMessageId, buttons: ids });
    store.setOwnerState(STATE.buttons, JSON.stringify(ids));
    return true;
  }
}
