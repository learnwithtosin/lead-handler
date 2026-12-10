// How long ago the lead and the business last wrote, from the WhatsApp timestamps (dd/mm/yyyy, as Nigerian exports use).
// Works on the scrubbed chat, where speakers are "Business" and "Client n".

/** "dd/mm/yyyy, hh:mm - Speaker: " (also 2-digit years, am/pm, seconds). */
const LINE = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}), [^-\n]*- (Business|Client \d+): /gm;
const DAY_MS = 86_400_000;

/** A calendar date as days since 1970 (no time zones involved). */
const dayNumber = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / DAY_MS;

/** Parses "YYYY-MM-DD". Throws a friendly error if it isn't a real date. */
export function parseToday(value: string): number {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const day = m ? dayNumber(Number(m[1]), Number(m[2]), Number(m[3])) : NaN;
  if (!m || new Date(day * DAY_MS).toISOString().slice(0, 10) !== value) {
    throw new Error(`--today must be a real date like 2026-11-28 (got "${value}").`);
  }
  return day;
}

/** Today's local date as a day number. */
export function localToday(): number {
  const now = new Date();
  return dayNumber(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** Reads --today=YYYY-MM-DD from the arguments; returns the other arguments and the day (local today if not given). */
export function takeTodayFlag(args: string[], fallback = localToday()): { args: string[]; today: number } {
  const flag = args.find((a) => a.startsWith("--today="));
  return {
    args: args.filter((a) => a !== flag),
    today: flag ? parseToday(flag.slice("--today=".length)) : fallback,
  };
}

export const isoDate = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

export interface Timing {
  today: number;
  /** Days since the lead's last message (undefined if the lead never wrote). */
  leadDaysAgo?: number;
  /** Days since the business's last message (undefined if the business never wrote). */
  businessDaysAgo?: number;
  /** The business wrote last and the lead hasn't replied since. */
  businessUnanswered: boolean;
}

export function timing(scrubbedChat: string, today: number): Timing {
  let lead: number | undefined;
  let business: number | undefined;
  let lastSpeaker: string | undefined;
  for (const m of scrubbedChat.matchAll(LINE)) {
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    const day = dayNumber(year, Number(m[2]), Number(m[1]));
    if (m[4] === "Business") business = day;
    else lead = day;
    lastSpeaker = m[4];
  }
  return {
    today,
    leadDaysAgo: lead === undefined ? undefined : today - lead,
    businessDaysAgo: business === undefined ? undefined : today - business,
    businessUnanswered: lastSpeaker === "Business",
  };
}

const ago = (days: number) => (days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`);

/** The {timing} block for the prompt. */
export function describeTiming(t: Timing): string {
  return [
    `Today's date: ${isoDate(t.today)}`,
    t.leadDaysAgo === undefined ? "The lead hasn't written yet." : `Lead's last message was ${ago(t.leadDaysAgo)}.`,
    t.businessDaysAgo === undefined
      ? "The business hasn't replied yet."
      : `Business's last message was ${ago(t.businessDaysAgo)}, unanswered: ${t.businessUnanswered ? "yes" : "no"}.`,
  ].join("\n");
}

// --- Reply context (Stage 6 polish) --------------------------------------------------------

/** "dd/mm/yyyy, hh:mm[:ss][ am|pm] - Speaker: text"; lines without a timestamp continue the previous message. */
const TURN = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}), (\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?[^-\n]*- (Business|Client \d+): ?(.*)$/i;

export interface Turn {
  business: boolean;
  /** Minutes since 1970 (chat time, no time zone), or undefined if the line's time couldn't be read. */
  at?: number;
  text: string;
}

export function turns(scrubbedChat: string): Turn[] {
  const out: Turn[] = [];
  for (const line of scrubbedChat.split("\n")) {
    const m = TURN.exec(line);
    if (!m) {
      if (out.length && line.trim()) out[out.length - 1].text += `\n${line}`;
      continue;
    }
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    let hour = Number(m[4]);
    const half = m[6]?.toLowerCase().replace(/\./g, "");
    if (half === "pm" && hour < 12) hour += 12;
    if (half === "am" && hour === 12) hour = 0;
    const ms = Date.UTC(year, Number(m[2]) - 1, Number(m[1]), hour, Number(m[5]));
    out.push({ business: m[7] === "Business", at: Number.isFinite(ms) ? ms / 60_000 : undefined, text: m[8] });
  }
  return out;
}

/** What a reply is answering, from the scrubbed chat. */
export interface ReplyContext {
  /** The lead's messages since the business last wrote: the question being answered now. */
  latest: string;
  /** The business's last message before them, if any. */
  lastBusiness?: string;
  /** The business replied within 24 hours before the lead's latest message: a follow-up, not a first reply. */
  followUp: boolean;
}

export function replyContext(scrubbedChat: string): ReplyContext {
  const all = turns(scrubbedChat);
  let i = all.length;
  while (i > 0 && !all[i - 1].business) i--;
  const latest = all.slice(i);
  const business = i > 0 ? all[i - 1] : undefined;
  const lastLead = latest.at(-1);
  const gap = business?.at !== undefined && lastLead?.at !== undefined ? lastLead.at - business.at : undefined;
  return {
    latest: latest.map((t) => t.text).join("\n"),
    lastBusiness: business?.text,
    followUp: gap !== undefined && gap >= 0 && gap <= 24 * 60,
  };
}
