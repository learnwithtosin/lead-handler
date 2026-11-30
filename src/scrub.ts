// Removes personal details from a conversation before it goes to the AI.
// The mapping (placeholder -> original) lives in memory only. Never write it to disk.

export interface ScrubOptions {
  /** Speaker names that belong to the business (matched case-insensitively). They become "Business". */
  businessNames?: string[];
}

export interface ScrubResult {
  text: string;
  /** Placeholder -> original value, e.g. "Client 1" -> "Ada Obi", "[PHONE 1]" -> "0803 123 4567". */
  mapping: Map<string, string>;
  /** True if at least one speaker matched a business name. */
  businessFound: boolean;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** +234 / 234 / 00234, optional (0), then a 10-digit mobile number: +234 803 123 4567, 234(0)8031234567 */
const PHONE_NG_INTL = /(?<![\d+])(?:\+|00)?234[\s-]?(?:\(0\)[\s-]?)?[789][01](?:[\s-]?\d){8}(?!\d)/g;
/** 11-digit local mobile: 08031234567, 0803 123 4567, 080-1234-5678 */
const PHONE_NG_LOCAL = /(?<![\d+])0[789][01](?:[\s-]?\d){8}(?!\d)/g;
/** Any other number written with a leading +: +44 20 7946 0958, +1 (415) 555-0134 */
const PHONE_INTL = /(?<![\w+])\+[1-9](?:[\s\-().]{0,2}\d){6,14}(?!\d)/g;
/** WhatsApp export line: "dd/mm/yyyy, hh:mm - Name: message" (also hh:mm am/pm and hh:mm:ss). */
const SPEAKER_LINE = /^(\d{1,2}\/\d{1,2}\/\d{2,4}, \d{1,2}:\d{2}(?::\d{2})?(?:[\s ]?[APap]\.?[Mm]\.?)?) - ([^:\n]+?): /gm;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scrub(input: string, options: ScrubOptions = {}): ScrubResult {
  const mapping = new Map<string, string>();
  const business = new Set((options.businessNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean));

  // 1. Emails and phone numbers. Same value -> same placeholder.
  const seen = new Map<string, string>();
  const counters = { EMAIL: 0, PHONE: 0 };
  const replaceWith = (kind: "EMAIL" | "PHONE") => (match: string) => {
    const key = `${kind}:${kind === "PHONE" ? match.replace(/\D/g, "") : match.toLowerCase()}`;
    let token = seen.get(key);
    if (!token) {
      token = `[${kind} ${++counters[kind]}]`;
      seen.set(key, token);
      mapping.set(token, match);
    }
    return token;
  };
  let text = input
    .replace(EMAIL, replaceWith("EMAIL"))
    .replace(PHONE_NG_INTL, replaceWith("PHONE"))
    .replace(PHONE_NG_LOCAL, replaceWith("PHONE"))
    .replace(PHONE_INTL, replaceWith("PHONE"));

  // 2. Speaker names at the start of WhatsApp lines.
  const labels = new Map<string, string>(); // original name -> label
  let clients = 0;
  let businessFound = false;
  text = text.replace(SPEAKER_LINE, (_line, stamp: string, rawName: string) => {
    const name = rawName.trim();
    let label = labels.get(name);
    if (!label) {
      if (business.has(name.toLowerCase())) {
        label = "Business";
        businessFound = true;
      } else {
        label = `Client ${++clients}`;
      }
      labels.set(name, label);
      if (!mapping.has(label)) mapping.set(label, name);
    }
    return `${stamp} - ${label}: `;
  });

  // 3. The same names inside message text (full name, plus a client's first name if 3+ letters).
  const variants: [string, string][] = [];
  for (const [name, label] of labels) {
    variants.push([name, label]);
    const first = name.split(/\s+/)[0];
    if (label !== "Business" && first !== name && first.length >= 3) variants.push([first, label]);
  }
  variants.sort((a, b) => b[0].length - a[0].length); // longest first, so "Ada Obi" wins over "Ada"
  for (const [name, label] of variants) {
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "giu"), label);
  }

  return { text, mapping, businessFound };
}

/**
 * Puts the original values back (e.g. in a draft reply), using the in-memory mapping.
 * With firstNames, clients get their first name only ("Hi Ada", not "Hi Ada Fakeson").
 */
export function unscrub(text: string, mapping: Map<string, string>, options: { firstNames?: boolean } = {}): string {
  const keys = [...mapping.keys()].sort((a, b) => b.length - a.length); // "Client 10" before "Client 1"
  let out = text;
  for (const key of keys) {
    const original = mapping.get(key)!;
    const value = options.firstNames && /^Client \d+$/.test(key) ? original.split(/\s+/)[0] : original;
    out = out.replace(new RegExp(`${escapeRegExp(key)}(?!\\d)`, "g"), () => value);
  }
  return out;
}
