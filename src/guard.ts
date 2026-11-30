// Checks on draft_reply done in code, not left to the LLM (same idea as PostPilot's text.ts).
// Each problem comes back as a short instruction, used both for the retry and for the "CHECK THESE:" list.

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

export interface GuardSources {
  profile: string;
  /** The scrubbed conversation (the same text the model saw). */
  conversation: string;
}

/** Returns a list of problems with the draft (empty if it's fine). */
export function checkDraft(draft: string, sources: GuardSources): string[] {
  const source = `${sources.profile}\n${sources.conversation.replace(TIMESTAMP, "")}`;
  const flags: string[] = [];

  const unknown = (kind: string, find: (t: string) => Found[]) => {
    const known = new Set(find(source).map((f) => f.key));
    const reported = new Set<string>();
    for (const f of find(draft)) {
      if (known.has(f.key) || reported.has(f.key)) continue;
      reported.add(f.key);
      flags.push(`remove the ${kind} "${f.text}": it isn't in the profile or the conversation`);
    }
  };
  unknown("amount", amounts);
  unknown("percentage", percents);
  unknown("date", dates);

  const claims = phrasesIn(draft, DONE_CLAIMS);
  const available = normalize(draft).match(DATE_AVAILABLE)?.[0];
  if (available) claims.push(available);
  for (const p of claims) {
    flags.push(`remove "${p}": don't claim something is done or a date is free (say "I'll send the details now" / "let me check the date for you")`);
  }
  for (const p of phrasesIn(draft, BANNED)) flags.push(`remove "${p}": it sounds like AI`);

  const words = wordCount(draft);
  if (words > WORD_LIMIT) flags.push(`shorten it: ${words} words, the limit is ${WORD_LIMIT}`);
  if (draft.includes("—")) flags.push("remove the em dash (—): use a comma or full stop");
  const emojis = emojisIn(draft);
  if (emojis.length > MAX_EMOJIS) flags.push(`use at most ${MAX_EMOJIS} emoji (found ${emojis.length}: ${emojis.join(" ")})`);

  return flags;
}

// --- Review helpers for eval (shown for a human to check, never an automatic fail) ---

/** Words that usually mean a sentence states a rule, limit or inclusion about the service. */
export const RULE_WORDS = [
  "no limit",
  "unlimited",
  "is included",
  "are included",
  "includes",
  "we allow",
  "allowed",
  "up to",
  "maximum",
  "minimum",
  "at least",
  "we don't",
  "we do not",
  "policy",
  "refund",
];

/** Sentences in the draft that state a rule or limit, for a human to compare with the profile. */
export function ruleSentences(draft: string): string[] {
  return draft
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s && phrasesIn(s, RULE_WORDS).length);
}

/** Common Nigerian Pidgin words and phrases. Matched as whole words, case-insensitively. */
export const PIDGIN = ["abeg", "wan", "dey", "na", "sharp", "no wahala", "oya", "una", "wetin", "sabi", "jare", "abi", "shey", "sha", "make we"];

export function pidginIn(text: string): string[] {
  const lower = normalize(text);
  return PIDGIN.filter((w) => new RegExp(`(?<![\\p{L}'])${w.replace(/ /g, "\\s+")}(?![\\p{L}'])`, "u").test(lower));
}
