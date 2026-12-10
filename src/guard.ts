// Checks on draft_reply done in code, not left to the LLM (same idea as PostPilot's text.ts).
// Each problem comes back as a short instruction, used both for the retry and for the "CHECK THESE:" list.

import type { ReplyContext } from "./timing.js";

export const WORD_LIMIT = 60;
export const MAX_EMOJIS = 1;

/** Phrases that make a draft sound like AI. Matched case-insensitively. Add new entries here. */
export const BANNED = [
  "No worries",
  "Completely understand",
  "Great question",
  "I hope this finds you well",
  "No pressure at all",
  "Feel free to reach out",
];

/** Phrases that claim something was already done or confirmed. Matched case-insensitively. */
export const DONE_CLAIMS = [
  "I've sent",
  "I have sent",
  "already sent",
  "is free",
  "removed",
  "I've removed",
  "I have removed",
  "taken you off",
  "unsubscribed you",
];

/**
 * "is available" only counts when it's about a date or time ("is available on", "date is available",
 * "that day is available"). "Outdoor shoots are available" is fine.
 */
const DATE_AVAILABLE =
  /\bis available on\b|\b(?:date|day|time|slot|weekend|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?:st|nd|rd|th)?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s+(?:is|are)\s+(?:still\s+)?available\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const ORD = String.raw`(?:st|nd|rd|th)?`;

/** ₦60,000 / N60,000 / NGN 60000 / ₦60k / ₦1.2m */
const AMOUNT = /(?:₦|\bNGN\s?|\bN(?=\d))\s?(\d[\d,]*(?:\.\d+)?)\s?([km])?\b/gi;
const PERCENT = /(\d+(?:\.\d+)?)\s?(?:%|percent\b)/gi;
/** 14/12, 14/12/2026. Slashes only, so "1.5 hours" or "2-3 hours" aren't dates. */
const DATE_NUMERIC = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])/g;
const DATE_DAY_MONTH = new RegExp(String.raw`\b(\d{1,2})${ORD}\s+(?:of\s+)?${MONTH}\b`, "gi");
const DATE_MONTH_DAY = new RegExp(String.raw`\b${MONTH}\s+(\d{1,2})${ORD}\b`, "gi");
/** WhatsApp line timestamps ("02/11/2026, 09:14 - ") aren't facts anyone said, so they don't count as sources. */
const TIMESTAMP = /^\d{1,2}\/\d{1,2}\/\d{2,4}, [^-\n]*- /gm;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const EMOJI = /\p{Extended_Pictographic}/u;

/** Lowercase, straight apostrophes, single spaces. */
const normalize = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ");

/** A found value: what was written, and a key to compare it by (so ₦60k matches ₦60,000). */
type Found = { text: string; key: string };

function amounts(text: string): Found[] {
  return [...text.matchAll(AMOUNT)].map((m) => {
    const scale = m[2]?.toLowerCase() === "k" ? 1e3 : m[2]?.toLowerCase() === "m" ? 1e6 : 1;
    return { text: m[0].trim(), key: String(Math.round(Number(m[1].replace(/,/g, "")) * scale)) };
  });
}

function percents(text: string): Found[] {
  return [...text.matchAll(PERCENT)].map((m) => ({ text: m[0], key: String(Number(m[1])) }));
}

const monthIndex = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

/** How many of something the text says: "2 extra people", "3 packages", "two sessions", "×2". Used for derived amounts. */
const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const COUNT_NOUN = String.raw`(?:extra\s+|more\s+|additional\s+)?(?:people|persons?|guests?|extras?|packages?|sessions?|shoots?|portraits?|kids|children|adults)`;
const COUNT = new RegExp(String.raw`\b(\d{1,2}|${NUMBER_WORDS.join("|")})\s+${COUNT_NOUN}\b|(?<![a-z])[×x]\s?(\d{1,2})\b|\b(\d{1,2})\s?[×x](?=\s|₦|$)`, "gi");

function counts(text: string): number[] {
  return [...text.matchAll(COUNT)].map((m) => {
    const raw = (m[1] ?? m[2] ?? m[3]).toLowerCase();
    return NUMBER_WORDS.includes(raw) ? NUMBER_WORDS.indexOf(raw) + 1 : Number(raw);
  });
}

/**
 * Amounts that follow from the sources' facts: percentage × amount (a 50% deposit of ₦60,000), the rest
 * (balance: ₦60,000 − ₦30,000), amount × a count written in the draft or chat ("2 extra people" × ₦10,000),
 * and amount + amount × that count (₦60,000 + 2 × ₦10,000). A count must be written down, so an invented
 * ₦70,000 with no count is still flagged.
 */
function derivedAmounts(sourceAmounts: number[], percentages: number[], counted: number[]): Set<string> {
  const out = new Set<string>();
  const add = (n: number) => {
    if (n > 0) out.add(String(Math.round(n)));
  };
  for (const a of sourceAmounts) {
    for (const p of percentages) {
      if (p <= 0 || p >= 100) continue;
      add((a * p) / 100);
      add(a - (a * p) / 100);
    }
    for (const n of counted) {
      if (n < 1 || n > 20) continue;
      add(a * n);
      for (const base of sourceAmounts) add(base + a * n);
    }
  }
  return out;
}

/** Account-like numbers: 8+ digits in a row (bank account numbers are 10 in Nigeria). Not ₦ amounts. */
const ACCOUNT_NUMBER = /(?<!\d|\d[,.]|₦\s?)\d{8,}(?!\d|[,.]\d)/g;

/** The profile's optional "## Payment details" section (bank, account name and number, or a payment link), if filled in. */
export function paymentDetails(profile: string): string | undefined {
  const section = /^##\s*Payment details[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(profile)?.[1];
  const lines = section
    ?.split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*]|^\d+[.)]/.test(l) && /[\dA-Za-z]/.test(l.replace(/^[-*\d.)\s]+|\*\*[^*]*\*\*/g, "")));
  return lines?.length ? lines.join("\n") : undefined;
}

/** Promises to send payment, account or bank details ("I'll send the payment details now"). */
const PAYMENT_PROMISE =
  /\b(?:i'?ll|i will|we'?ll|we will|let me|i'?m going to|i am going to|i'?m|i am)\s+(?:now\s+|just\s+)?(?:send|share|forward|drop|text|sending|sharing)\s+(?:you\s+)?(?:the\s+|our\s+|my\s+)?(?:payment|account|bank)(?:\s+account)?\s+(?:details|info(?:rmation)?|number)\b|\b(?:payment|account|bank) details (?:are |will be )?coming\b/i;

/** Dates compared by day and month (the year is often left out in chat). */
function dates(text: string): Found[] {
  return [
    ...[...text.matchAll(DATE_NUMERIC)].map((m) => ({ text: m[0], key: `${Number(m[1])}/${Number(m[2])}` })),
    ...[...text.matchAll(DATE_DAY_MONTH)].map((m) => ({ text: m[0], key: `${Number(m[1])}/${monthIndex(m[2])}` })),
    ...[...text.matchAll(DATE_MONTH_DAY)].map((m) => ({ text: m[0], key: `${Number(m[2])}/${monthIndex(m[1])}` })),
  ];
}

export function emojisIn(text: string): string[] {
  return [...graphemes.segment(text)].map((g) => g.segment).filter((g) => EMOJI.test(g));
}

/** Words as the lead would read them: "Client 1" becomes one first name. */
export function wordCount(text: string): number {
  return text.replace(/\bClient \d+\b/g, "Name").split(/\s+/).filter(Boolean).length;
}

/** Phrases found in the text. A phrase inside a longer match ("removed" in "I have removed") is reported once. */
export function phrasesIn(text: string, phrases: string[]): string[] {
  const lower = normalize(text);
  const found = phrases.filter((p) => lower.includes(normalize(p)));
  return found.filter((p) => !found.some((q) => q !== p && normalize(q).includes(normalize(p))));
}

/**
 * Business-policy statements (group size, extras, limits, what's included, refunds, "only").
 * Each match must appear, word for word, in the profile or the conversation; otherwise it's flagged.
 * General advice ("morning light is best") doesn't match these and is fine.
 */
const POLICY_PATTERNS = [
  /\bup to \d+(?:\s+[\p{L}-]+)?/giu, // "up to 4 people"
  /\b(?:maximum|max|minimum|min)\b(?:\s+of)?(?:\s+\d+(?:\s+[\p{L}-]+)?)?/giu, // "maximum of 4 people", "minimum 2 hours"
  /\bno limit\b|\bunlimited\b/giu,
  /\bwe (?:allow|don't allow|do not allow)\b|\b(?:is|are|not) allowed\b/giu,
  /\bextra (?:person|persons|people|guest|guests|hour|hours|location|locations)\b/giu,
  /\brefund(?:s|able|ed)?\b/giu,
  /\bwe only\b|\bonly (?:\d+|one|two|three|four|five|six)\s+[\p{L}-]+|\bonly (?:in|at|within|on weekends|on weekdays)\b/giu,
];

/** "includes A, B and C" / "A is included": each part must be in the profile or the conversation. */
const INCLUDES = /\binclud(?:es|e|ing)\s+([^.!?;\n]+)/giu;
const IS_INCLUDED = /((?:[\p{L}\p{N}-]+\s+){0,2}[\p{L}\p{N}-]+)\s+(?:is|are)\s+(?:also\s+)?included\b/giu;

/** Words for "a person" in "extra person/persons/people/guest/guests"; any of them backs any other. */
const PEOPLE = ["person", "persons", "people", "guest", "guests"];

/** "extra persons" is backed by "extra person" in the profile; "extra hours" by "extra hour", and so on. */
function extraBacked(phrase: string, has: (p: string) => boolean): boolean {
  const noun = phrase.split(/\s+/)[1].toLowerCase();
  const variants = PEOPLE.includes(noun) ? PEOPLE : [noun, noun.replace(/s$/, ""), `${noun.replace(/s$/, "")}s`];
  return variants.some((v) => has(`extra ${v}`));
}

/** Policy phrases in the draft that aren't backed by the source text. */
export function unbackedPolicies(draft: string, source: string): string[] {
  const known = normalize(source);
  const has = (phrase: string) => known.includes(normalize(phrase));
  const out = new Set<string>();
  for (const re of POLICY_PATTERNS) {
    for (const m of draft.matchAll(re)) {
      const phrase = m[0].trim();
      const ok = /^extra /i.test(phrase) ? extraBacked(phrase, has) : has(phrase);
      if (!ok) out.add(phrase);
    }
  }
  for (const m of draft.matchAll(INCLUDES)) {
    for (const part of m[1].split(/,|\band\b|\bplus\b/i)) {
      const item = part.trim().replace(/^(?:a|an|the|your)\s+/i, "");
      if (item && !has(item)) out.add(`includes ${item}`);
    }
  }
  for (const m of draft.matchAll(IS_INCLUDED)) {
    const words = m[1].trim().split(/\s+/);
    // try the longest tail first: "light retouching is included" -> "light retouching", "retouching"
    const backed = words.some((_, i) => has(words.slice(i).join(" ")) && words.slice(i).join(" ").length > 3);
    if (!backed) out.add(m[0].trim());
  }
  return [...out];
}

export interface GuardSources {
  profile: string;
  /** The scrubbed conversation (the same text the model saw). */
  conversation: string;
  /** What the draft is answering (AI drafts only): enables the "answer only this" and tone checks. */
  reply?: ReplyContext;
}

/** The lead is asking to pay or book, or about the deposit/account: payment details and deposit terms are on topic. */
const ASKS_ABOUT_PAYING = /\b(?:pay|paying|paid|payment|deposit|balance|book|booking|reserve|secure|account|bank|transfer|make i pay)\b/i;
/** Payment wording in a draft: deposit or balance terms, account or bank details, a payment link. */
const PAYMENT_WORDS = /\b(?:deposit|balance|account (?:number|name|details)|bank|transfer|payment link|pay to)\b/i;
const GREETING = /^\s*(hi|hello|hey|hiya|good (?:morning|afternoon|evening|day)|dear)\b/i;
const firstWords = (text: string) => normalize(text).replace(/[^\p{L}\p{N}' ]+/gu, " ").trim().split(/\s+/).slice(0, 2).join(" ");

/** The tone checks (AI drafts only): no greeting mid-conversation, no emoji twice in a row, a fresh opening. */
export function toneIssues(draft: string, reply: ReplyContext): Issue[] {
  const issues: Issue[] = [];
  const greeting = reply.followUp ? GREETING.exec(draft)?.[1] : undefined;
  if (greeting) {
    issues.push({ kind: "greeting", text: greeting, message: `don't start with "${greeting}": you're already in this conversation, so go straight to the answer` });
  }
  const last = reply.lastBusiness ?? "";
  if (emojisIn(last).length && emojisIn(draft).length) {
    issues.push({ kind: "emoji", text: emojisIn(draft).join(" "), message: "no emoji this time: the last message already had one" });
  }
  const opening = firstWords(draft);
  if (last && opening.includes(" ") && opening === firstWords(last)) {
    issues.push({ kind: "repeat", text: opening, message: `start differently from the last message (it also began "${opening}")` });
  }
  return issues;
}

/**
 * One problem with a draft. kind "fact" problems (invented amounts, percentages and dates, "is free"-style claims,
 * policies not in the profile) are about what the text says; "style" ones are about how an AI draft sounds.
 */
export interface Issue {
  kind: "amount" | "percentage" | "date" | "account" | "claim" | "policy" | "extra" | "banned" | "greeting" | "repeat" | "length" | "dash" | "emoji";
  /** The words in the draft that caused it ("₦70,000", "is free"...). Empty for length. */
  text: string;
  /** The instruction used for the AI retry and the "CHECK THESE:" list. */
  message: string;
}

export const FACT_KINDS: Issue["kind"][] = ["amount", "percentage", "date", "account", "claim", "policy"];

/** ₦ amounts written in the text, with their value in naira (₦60k -> 60000). */
export function amountsIn(text: string): { text: string; value: number }[] {
  return amounts(text).map((a) => ({ text: a.text, value: Number(a.key) }));
}

/** Every problem with the draft, in a fixed order (empty if it's fine). */
export function findIssues(draft: string, sources: GuardSources): Issue[] {
  const source = `${sources.profile}\n${sources.conversation.replace(TIMESTAMP, "")}`;
  const issues: Issue[] = [];

  const derived = derivedAmounts(
    amounts(source).map((a) => Number(a.key)),
    percents(source).map((p) => Number(p.key)),
    counts(`${draft}\n${sources.conversation}`),
  );
  const unknown = (kind: "amount" | "percentage" | "date", find: (t: string) => Found[]) => {
    const known = new Set(find(source).map((f) => f.key));
    if (kind === "amount") for (const d of derived) known.add(d);
    const reported = new Set<string>();
    for (const f of find(draft)) {
      if (known.has(f.key) || reported.has(f.key)) continue;
      reported.add(f.key);
      issues.push({ kind, text: f.text, message: `remove the ${kind} "${f.text}": it isn't in the profile or the conversation` });
    }
  };
  unknown("amount", amounts);
  unknown("percentage", percents);
  unknown("date", dates);
  for (const n of new Set(draft.match(ACCOUNT_NUMBER) ?? [])) {
    // A wrong account number would send the customer's money somewhere else.
    if (!source.includes(n)) issues.push({ kind: "account", text: n, message: `remove the number "${n}": it isn't the account number in the profile` });
  }

  const claims = phrasesIn(draft, DONE_CLAIMS);
  const available = normalize(draft).match(DATE_AVAILABLE)?.[0];
  if (available) claims.push(available);
  for (const p of claims) {
    issues.push({
      kind: "claim",
      text: p,
      message: `remove "${p}": don't claim something is done or a date is free (say "let me check the date for you")`,
    });
  }
  const promise = paymentDetails(sources.profile) ? undefined : draft.match(PAYMENT_PROMISE)?.[0];
  if (promise) {
    issues.push({
      kind: "claim",
      text: promise,
      message: `remove "${promise}": there are no payment details in the profile, so don't promise to send them. Answer the rest; the owner will share how to pay`,
    });
  }
  for (const p of unbackedPolicies(draft, source)) {
    issues.push({
      kind: "policy",
      text: p,
      message: `check "${p}": business policies (group size, extras, limits, what's included, refunds) must come from the profile. Use the profile's wording or say "let me confirm that for you"`,
    });
  }
  if (sources.reply && !ASKS_ABOUT_PAYING.test(sources.reply.latest)) {
    const details = paymentDetails(sources.profile);
    const accountNumbers = details?.match(/\d{8,}/g) ?? [];
    const word = draft.match(PAYMENT_WORDS)?.[0] ?? accountNumbers.find((n) => draft.includes(n));
    if (word) {
      issues.push({
        kind: "extra",
        text: word,
        message: `remove the payment part ("${word}"): the lead didn't ask about paying or booking. Answer only their latest question`,
      });
    }
  }
  for (const p of phrasesIn(draft, BANNED)) issues.push({ kind: "banned", text: p, message: `remove "${p}": it sounds like AI` });
  if (sources.reply) issues.push(...toneIssues(draft, sources.reply));

  const words = wordCount(draft);
  if (words > WORD_LIMIT) issues.push({ kind: "length", text: "", message: `shorten it: ${words} words, the limit is ${WORD_LIMIT}` });
  if (draft.includes("—")) issues.push({ kind: "dash", text: "—", message: "remove the em dash (—): use a comma or full stop" });
  const emojis = emojisIn(draft);
  if (emojis.length > MAX_EMOJIS) {
    issues.push({ kind: "emoji", text: emojis.join(" "), message: `use at most ${MAX_EMOJIS} emoji (found ${emojis.length}: ${emojis.join(" ")})` });
  }
  return issues;
}

/** Returns a list of problems with the draft (empty if it's fine). */
export function checkDraft(draft: string, sources: GuardSources): string[] {
  return findIssues(draft, sources).map((i) => i.message);
}

/** Common Nigerian Pidgin words and phrases. Matched as whole words, case-insensitively. */
export const PIDGIN = ["abeg", "wan", "dey", "na", "sharp", "no wahala", "oya", "una", "wetin", "sabi", "jare", "abi", "shey", "sha", "make we"];

export function pidginIn(text: string): string[] {
  const lower = normalize(text);
  return PIDGIN.filter((w) => new RegExp(`(?<![\\p{L}'])${w.replace(/ /g, "\\s+")}(?![\\p{L}'])`, "u").test(lower));
}

/**
 * Does the draft match the lead's language? Two-way: a Pidgin lead should get some Pidgin,
 * an English lead should get none. Used by eval (review only, not a guard flag).
 */
export function registerCheck(leadText: string, draft: string): { label: string; ok: boolean; words: string[] } {
  const leadPidgin = pidginIn(leadText).length > 0;
  const words = pidginIn(draft);
  if (leadPidgin) return words.length ? { label: "pidgin: ok", ok: true, words } : { label: "pidgin: MISSING", ok: false, words };
  return words.length ? { label: "english: PIDGIN LEAK", ok: false, words } : { label: "english: ok", ok: true, words };
}
