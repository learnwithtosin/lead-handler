// What to do with a classify() outcome for a live conversation: reply automatically, or queue it for the owner.
// Auto-reply (AUTO_REPLY=simple) is the narrow case: a simple fact question (price, what's included, location,
// booking, payment, turnaround, portfolio) answered by a draft that passed every guard check using only profile facts,
// classified with high confidence, for a customer who wrote in the last 24 hours. Everything else goes to the owner.
import type { Classification, Outcome, QuestionType } from "./classify.js";
import { findIssues } from "./guard.js";
import type { MessageRow, QueueKind } from "./store.js";

/** WhatsApp only allows free-text replies within 24 hours of the customer's last message. */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

export const windowOpen = (lastCustomerAt: Date | undefined, now: Date) =>
  !!lastCustomerAt && now.getTime() - lastCustomerAt.getTime() < WINDOW_MS;

const pad = (n: number) => String(n).padStart(2, "0");
/** Local "dd/mm/yyyy, hh:mm", the timestamp format prepare() and timing.ts read. */
const stamp = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** One line per turn: newlines can't start a fake speaker line, and ":" can't end a name early. */
const oneLine = (s: string) => s.replace(/\s*[\r\n]+\s*/g, " ").trim();
const speaker = (s: string) => oneLine(s).replace(/:/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/**
 * Stored turns as timestamped chat lines, the shape prepare() already scrubs and dates.
 * Speakers are the customer's WhatsApp name and the profile's business name; prepare() then replaces them with
 * "Client 1" and "Business" (and removes the name, phone numbers and emails from the text) before the AI sees it.
 */
export function renderTurns(messages: Pick<MessageRow, "role" | "kind" | "type" | "text" | "at">[], names: { customer: string; business: string }): string {
  const customer = speaker(names.customer) || "Customer";
  const business = speaker(names.business);
  return messages
    .map((m) => {
      const body = m.kind === "text" && m.text ? oneLine(m.text) : `<${m.type} message>`;
      return `${stamp(new Date(m.at))} - ${m.role === "customer" ? customer : business}: ${body}`;
    })
    .join("\n");
}

/** For a customer with no WhatsApp name: "Hi Client 1!" -> "Hi!", "Thanks, Client 1." -> "Thanks.", "Client 1, the..." -> "The...". */
export function withoutClientName(draft: string): string {
  return draft
    .replace(/^\s*Client 1\s*[,!.:]?\s*(\p{L})?/u, (_m, first?: string) => (first ? first.toUpperCase() : ""))
    .replace(/[ \t]*,?[ \t]*\bClient 1\b/g, "")
    .trim();
}

/** Customer messages since the business last wrote (the burst being answered). */
export function sinceLastReply<T extends Pick<MessageRow, "role">>(messages: T[]): T[] {
  let i = messages.length;
  while (i > 0 && messages[i - 1].role === "customer") i--;
  return messages.slice(i);
}

// --- Acknowledgements -------------------------------------------------------------------

/** Words that only acknowledge or close ("ok thanks", "noted", "I'll be waiting"). Matched after lowercasing. */
const ACK_PHRASES = [
  "thank you so much", "thank you very much", "thanks so much", "thanks a lot", "thanks a million", "thank you", "thanks", "thank u",
  "thx", "tnx", "tanks", "i'll be waiting", "i will be waiting", "will be waiting", "i'll wait", "i will wait", "waiting",
  "sounds good", "all right", "alright", "alrighty", "okay", "okk", "ok", "k", "kk", "noted", "got it", "understood",
  "no problem", "no wahala", "cool", "great", "nice", "perfect", "sure", "fine", "lovely", "amazing", "awesome",
  "god bless", "bless you", "appreciate it", "much appreciated", "have a nice day", "have a good day", "talk soon",
  "see you", "bye", "goodbye", "good night", "goodnight", "chat later", "e don do",
];
/** Words that can sit around them without changing the meaning ("ok then", "thanks dear", "alright ma"). */
const ACK_FILLER = ["so", "much", "very", "then", "dear", "sir", "ma", "madam", "boss", "o", "oh", "ah", "and", "again", "really", "too", "for", "it", "the", "info", "information", "reply", "response", "now", "a", "lot"];

/** Non-text messages that are just a reaction to the last message. */
export const ACK_TYPES = ["reaction", "sticker"];

/**
 * True if the text only acknowledges or closes ("ok", "thanks", "alright", "I'll be waiting", "noted", emoji only).
 * Emoji (with any skin tone) are dropped with the punctuation, so "👍🏾" and "🙏🏾" are emoji-only.
 * Any question mark, or any other word, means it isn't ("ok, and the half-day?", "ok what time?").
 */
export function isAcknowledgement(text: string): boolean {
  if (text.includes("?")) return false;
  let rest = ` ${text.toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim()} `;
  for (const phrase of [...ACK_PHRASES].sort((a, b) => b.length - a.length)) rest = rest.split(` ${phrase} `).join(" ");
  for (const word of ACK_FILLER) rest = rest.split(` ${word} `).join(" ");
  // Repeat once: removing a phrase can leave another next to it ("ok ok thanks").
  for (const phrase of ACK_PHRASES) rest = rest.split(` ${phrase} `).join(" ");
  return rest.trim() === "";
}

/**
 * The business wrote last and every customer message since only acknowledges it: nothing to answer.
 * Not when the business never wrote (a "thanks" starts a conversation), and not when the business's last message
 * asked something ("Want me to hold it?" + "ok" is a yes, not a goodbye).
 */
export function noReplyNeeded(messages: Pick<MessageRow, "role" | "kind" | "type" | "text">[]): boolean {
  const burst = sinceLastReply(messages);
  if (!burst.length || burst.length === messages.length) return false;
  const lastBusiness = messages[messages.length - burst.length - 1];
  if (lastBusiness.text?.includes("?")) return false;
  return burst.every((m) => (m.kind === "text" ? isAcknowledgement(m.text ?? "") : ACK_TYPES.includes(m.type)));
}

interface Rule {
  code: string;
  reason: string;
  customer?: RegExp;
  draft?: RegExp;
  result?: (r: Classification) => boolean;
}

const MONTHS = "january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec";

/** Topics only the owner should answer. Any match stops auto-send (the draft still goes to the queue for approval). */
const RULES: Rule[] = [
  {
    code: "availability",
    reason: "It's about dates or availability, which only the owner can confirm.",
    customer: new RegExp(
      String.raw`\b(?:available|availability|free on|book|booking|slots?|dates?|schedule|reschedule|today|tonight|tomorrow|weekend|this week|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|${MONTHS}|\d{1,2}(?:st|nd|rd|th)|\d{1,2}\/\d{1,2}|when can|what time)\b`,
      "i",
    ),
    draft: /\b(?:available|availability|free on|slots?|booked|book you|reserve|calendar)\b/i,
  },
  {
    code: "negotiation",
    reason: "It's about price negotiation, discounts or payment plans.",
    customer:
      /\b(?:discount\w*|cheaper|reduce|reduction|last price|best price|final price|negotiat\w*|too expensive|too much|expensive|bring (?:it |the price )?down|lower (?:the )?price|deal|promo\w*|instal+ments?|part payment|pay half|\d+\s?% off)\b/i,
    draft: /\b(?:discount\w*|reduce|reduction|cheaper|special price|promo\w*|deal|instal+ments?|part payment|waive\w*|\d+\s?% off)\b/i,
    result: (r) => r.objection === "price",
  },
  {
    code: "complaint",
    reason: "The customer sounds unhappy or is complaining.",
    customer: /\b(?:complain\w*|disappoint\w*|refund\w*|angry|upset|not happy|unhappy|worst|terrible|awful|rude|scam\w*|fraud\w*|cheat\w*|late|delay\w*|still waiting|poor|bad service|unprofessional|never again)\b/i,
  },
  {
    code: "opt_out",
    reason: "The customer asked to stop or isn't interested.",
    customer: /\b(?:stop|unsubscribe|remove me|don'?t (?:message|text|contact) me|leave me alone)\b/i,
    result: (r) => r.bucket === "not_interested",
  },
  {
    // The draft can pull a date in from older history even when the customer only asked the price.
    code: "draft_date",
    reason: "The reply mentions a date or day, which only the owner can confirm.",
    draft: new RegExp(
      String.raw`\b(?:today|tonight|tomorrow|weekends?|this week|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|${MONTHS}|\d{1,2}(?:st|nd|rd|th)|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b`,
      "i",
    ),
  },
  {
    code: "follow_up",
    reason: "The draft promises the owner will check, confirm or send something.",
    draft:
      /\b(?:let me (?:check|confirm|find out|ask|get back)|i'?ll (?:check|confirm|get back|find out|send|call|ask)|i will (?:check|confirm|get back|find out|send|call|ask)|i'?m (?:checking|confirming|finding out)|i am (?:checking|confirming|finding out)|checking (?:now|on|for|that|it)|get back to you|will (?:check|confirm))\b/i,
  },
];

/** Why a ready draft can't be sent automatically (empty: it only answers with profile facts). */
export function autoSendBlockers(customerText: string, result: Classification): Blocker[] {
  return RULES.filter((r) => r.customer?.test(customerText) || r.draft?.test(result.draft_reply) || r.result?.(result)).map(({ code, reason }) => ({
    code,
    reason,
    skip: `rule:${code}`,
  }));
}

/**
 * code: the owner-queue code. skip: the code-only reason it wasn't auto-replied, for logs and eval
 * ("rule:<code>" from the code rules above, "type:<code>" from the AI's question type, "not_simple", "low_confidence",
 * "not_in_profile").
 */
export interface Blocker {
  code: string;
  reason: string;
  skip: string;
}

/** AUTO_REPLY: "simple" (default) answers simple fact questions by itself; "off" sends everything to the owner. */
export type AutoReply = "simple" | "off";

/** Question types a profile can answer on its own. */
export const SIMPLE_TYPES: QuestionType[] = ["price", "included", "location", "booking", "payment", "turnaround", "portfolio"];

/** Question types that always need the owner, by the AI's reading (the regex RULES above catch them in code too). */
const OWNER_TYPES: Partial<Record<QuestionType, Omit<Blocker, "skip">>> = {
  availability: { code: "availability", reason: "It's about dates or availability, which only the owner can confirm." },
  negotiation: { code: "negotiation", reason: "It's about price negotiation, discounts or payment plans." },
  complaint: { code: "complaint", reason: "The customer sounds unhappy or is complaining." },
  custom: { code: "custom", reason: "It's a custom request that isn't in the profile." },
  opt_out: { code: "opt_out", reason: "The customer asked to stop or isn't interested." },
};

/**
 * Why a ready draft isn't a simple question the bot may answer by itself (empty: it is one).
 * Checks the AI's question_type, simple and confidence, and that every fact in the draft is in the profile alone
 * (the guard also accepts facts from the conversation; an auto-reply may not).
 */
export function simpleBlockers(result: Classification, profile: string): Blocker[] {
  const out: Blocker[] = [];
  const ownerType = OWNER_TYPES[result.question_type];
  if (ownerType) out.push({ ...ownerType, skip: `type:${ownerType.code}` });
  else if (!SIMPLE_TYPES.includes(result.question_type)) {
    out.push({ code: "not_simple", reason: "It isn't a simple question about prices, packages, location, booking, payment, delivery time or the portfolio.", skip: "not_simple" });
  } else if (!result.simple) {
    out.push({ code: "not_simple", reason: "The AI wasn't sure the profile fully answers it.", skip: "not_simple" });
  }
  if (result.confidence !== "high") out.push({ code: "low_confidence", reason: "The AI wasn't confident about this one.", skip: "low_confidence" });
  if (findIssues(result.draft_reply, { profile, conversation: "" }).length) {
    out.push({ code: "not_in_profile", reason: "The reply uses details that aren't in the profile.", skip: "not_in_profile" });
  }
  return out;
}

export interface DecideOptions {
  autoReply: AutoReply;
  /** The business profile: an auto-reply's facts must all be in it. */
  profile: string;
}

/**
 * skip (queue only): why it wasn't auto-replied, codes only, for the log and eval: a Blocker skip, "guard" (the draft
 * failed the checks), "handoff:<code>" (the AI failed, a photo...), "window_closed", or "auto_reply_off".
 */
export type Decision =
  | { action: "send"; result: Classification }
  | { action: "queue"; kind: QueueKind; code: string; reason: string; result?: Classification; flags: string[]; skip: string };

/**
 * send only if: AUTO_REPLY=simple, the outcome is ready (so no guard flags), nothing in autoSendBlockers or
 * simpleBlockers, and the 24-hour window is open. A closed window always queues as "needs_template", whatever the outcome.
 */
export function decide(outcome: Outcome, customerText: string, open: boolean, options: DecideOptions): Decision {
  let decision: Decision;
  if (outcome.status === "handoff") {
    const skip = outcome.code === "guard_failed" ? "guard" : `handoff:${outcome.code}`;
    decision = { action: "queue", kind: "handoff", code: outcome.code, reason: outcome.reason, result: outcome.result, flags: outcome.flags, skip };
  } else {
    const found = [...autoSendBlockers(customerText, outcome.result), ...simpleBlockers(outcome.result, options.profile)];
    const blockers = found.filter((b, i) => found.findIndex((c) => c.code === b.code) === i);
    if (!blockers.length && options.autoReply === "off") {
      blockers.push({ code: "auto_reply_off", reason: "This is a simple question, but AUTO_REPLY is off. Approve and send it yourself.", skip: "auto_reply_off" });
    }
    decision = blockers.length
      ? { action: "queue", kind: "draft", code: blockers[0].code, reason: blockers.map((b) => b.reason).join(" "), result: outcome.result, flags: [], skip: blockers[0].skip }
      : { action: "send", result: outcome.result };
  }
  if (open) return decision;
  const code = decision.action === "queue" ? decision.code : "ready";
  const reason = decision.action === "queue" ? decision.reason : "The draft was ready to send.";
  const flags = decision.action === "queue" ? decision.flags : [];
  return {
    action: "queue",
    kind: "needs_template",
    code,
    reason: `The customer's last message is over 24 hours old, so WhatsApp only allows a template message. ${reason}`,
    result: decision.result,
    flags,
    // The window was the deciding reason only if nothing else had stopped it.
    skip: decision.action === "queue" ? decision.skip : "window_closed",
  };
}
