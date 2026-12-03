// What to do with a classify() outcome for a live conversation: send automatically, or queue it for the owner.
// Auto-send is the narrow case: a ready draft (passed every guard check) that only answers with profile facts,
// for a customer who wrote in the last 24 hours. Everything else goes to the owner queue.
import type { Classification, Outcome } from "./classify.js";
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
    code: "follow_up",
    reason: "The draft promises the owner will check, confirm or send something.",
    draft: /\b(?:let me (?:check|confirm|find out|ask|get back)|i'?ll (?:check|confirm|get back|find out|send|call|ask)|i will (?:check|confirm|get back|find out|send|call|ask)|get back to you|will confirm)\b/i,
  },
];

/** Why a ready draft can't be sent automatically (empty: it only answers with profile facts). */
export function autoSendBlockers(customerText: string, result: Classification): { code: string; reason: string }[] {
  return RULES.filter((r) => r.customer?.test(customerText) || r.draft?.test(result.draft_reply) || r.result?.(result)).map(({ code, reason }) => ({ code, reason }));
}

export type Decision =
  | { action: "send"; result: Classification }
  | { action: "queue"; kind: QueueKind; code: string; reason: string; result?: Classification; flags: string[] };

/**
 * send only if: the outcome is ready (so no guard flags), nothing in autoSendBlockers, and the 24-hour window is open.
 * A closed window always queues as "needs_template", whatever the outcome.
 */
export function decide(outcome: Outcome, customerText: string, open: boolean): Decision {
  let decision: Decision;
  if (outcome.status === "handoff") {
    decision = { action: "queue", kind: "handoff", code: outcome.code, reason: outcome.reason, result: outcome.result, flags: outcome.flags };
  } else {
    const blockers = autoSendBlockers(customerText, outcome.result);
    decision = blockers.length
      ? { action: "queue", kind: "draft", code: blockers[0].code, reason: blockers.map((b) => b.reason).join(" "), result: outcome.result, flags: [] }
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
  };
}
