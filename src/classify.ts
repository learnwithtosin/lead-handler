// CLI: npm run classify -- <conversation.txt> <profile.md> [--today=YYYY-MM-DD]
// Scrubs the conversation, asks Gemini to classify it, checks the JSON and the draft, prints the result.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkDraft } from "./guard.js";
import { friendlyError, generate } from "./llm.js";
import { scrub, unscrub, type ScrubResult } from "./scrub.js";
import { describeTiming, localToday, takeTodayFlag, timing } from "./timing.js";

export const BUCKETS = ["hot", "warm", "lukewarm", "cold", "not_interested"] as const;
export const OBJECTIONS = ["price", "timing", "trust", "none"] as const;

export interface Classification {
  bucket: (typeof BUCKETS)[number];
  objection: (typeof OBJECTIONS)[number];
  reason: string;
  next_step: string;
  draft_reply: string;
}

/** Profile lines the prompt needs, e.g. "- **Price range:** ₦60,000 to ₦450,000" -> {price_range}. */
const PROFILE_FIELDS = { business_name: "Business name", offer: "Offer", price_range: "Price range", tone: "Tone" } as const;

export const DEFAULT_PROMPT = "prompts/classify-v4.md";

/** The model's reply wasn't valid JSON in the expected shape. */
export class InvalidOutputError extends Error {}

/** Parses and checks the model's reply. Throws InvalidOutputError with a short reason. */
export function parseClassification(raw: string): Classification {
  const body = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new InvalidOutputError("the reply was not valid JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new InvalidOutputError("the reply was not a JSON object");
  }
  const { bucket, objection, reason, next_step, draft_reply } = data as Record<string, unknown>;
  if (!BUCKETS.includes(bucket as never)) {
    throw new InvalidOutputError(`"bucket" must be one of ${BUCKETS.join(", ")} (got ${JSON.stringify(bucket)})`);
  }
  if (!OBJECTIONS.includes(objection as never)) {
    throw new InvalidOutputError(`"objection" must be one of ${OBJECTIONS.join(", ")} (got ${JSON.stringify(objection)})`);
  }
  const text = (name: string, value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) throw new InvalidOutputError(`"${name}" must be a non-empty string`);
    return value.trim();
  };
  return {
    bucket: bucket as Classification["bucket"],
    reason: text("reason", reason),
    objection: objection as Classification["objection"],
    next_step: text("next_step", next_step),
    draft_reply: text("draft_reply", draft_reply),
  };
}

/** Reads a "Label: value" line (bold or plain, with or without a "- ") from a profile. */
export function profileField(profile: string, label: string): string | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return profile.match(new RegExp(`^[\\s*-]*\\**${escaped}\\s*:?\\**:?[ \\t]*(.+)$`, "im"))?.[1].trim() || undefined;
}

/**
 * Fills {placeholders} in the prompt: {profile}, {conversation}, the profile fields in PROFILE_FIELDS,
 * and any `extra` values (e.g. {timing}). HTML comments (notes for humans) are removed.
 * Throws if the profile is missing a field the prompt uses.
 */
export function buildPrompt(template: string, profile: string, conversation: string, extra: Record<string, string> = {}): string {
  const values: Record<string, string> = { ...extra, profile: profile.trim(), conversation: conversation.trim() };
  const missing: string[] = [];
  for (const [key, label] of Object.entries(PROFILE_FIELDS)) {
    const value = profileField(profile, label);
    if (value) values[key] = value;
    else missing.push(`"${label}"`);
  }
  return template.replace(/<!--[\s\S]*?-->\s*/g, "").replace(/\{(\w+)\}/g, (whole, key: string) => {
    if (key in values) return values[key];
    if (key in PROFILE_FIELDS) throw new Error(`The profile is missing ${missing.join(", ")}. Add it as a line like "- **Offer:** ...".`);
    return whole; // not a placeholder we fill; leave as is
  });
}

/** Removes "EXPECTED: <bucket>" lines (eval labels) so they never reach the scrubber or the model. */
export function splitExpected(text: string): { expected?: string; conversation: string } {
  const expected = text.match(/^EXPECTED:[ \t]*(\S+)[ \t]*$/im)?.[1].toLowerCase();
  return { expected, conversation: text.replace(/^EXPECTED:.*(?:\r?\n|$)/gim, "") };
}

export interface Prepared {
  expected?: string;
  scrubbed: ScrubResult;
  prompt: string;
  /** Problems worth telling the user about (e.g. no speaker matched the business name). */
  warnings: string[];
}

/**
 * Everything that happens locally before the AI call. Throws if the profile is missing a field.
 * today: day number (see timing.ts) used for "last message was X days ago".
 */
export function prepare(rawConversation: string, profile: string, template: string, today = localToday()): Prepared {
  const { expected, conversation } = splitExpected(rawConversation);
  const businessName = profileField(profile, PROFILE_FIELDS.business_name);
  const scrubbed = scrub(conversation, { businessNames: businessName ? [businessName] : [] });
  // A brand-new lead may be the only speaker; two or more speakers and no business means the name didn't match.
  const warnings = scrubbed.businessFound || !scrubbed.mapping.has("Client 2")
    ? []
    : [`No speaker matched the profile's business name (${businessName ?? "missing"}), so every speaker is labelled as a client.`];
  const timingText = describeTiming(timing(scrubbed.text, today));
  return { expected, scrubbed, prompt: buildPrompt(template, profile, scrubbed.text, { timing: timingText }), warnings };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One answer from the model, as valid JSON. On invalid output, retries once with the reason. */
async function ask(prompt: string, pauseMs: number): Promise<Classification> {
  const first = await generate(prompt);
  try {
    return parseClassification(first);
  } catch (err) {
    if (!(err instanceof InvalidOutputError)) throw err;
    console.log(`The AI's answer wasn't usable (${err.message}). Asking once more...`);
    await sleep(pauseMs);
    const retry = `${prompt}\n\nYour previous reply was not usable: ${err.message}. Reply again with only the JSON object.`;
    return parseClassification(await generate(retry));
  }
}

export interface Checked {
  result: Classification;
  /** Problems the guard still found after the retry. Empty means the draft passed. */
  flags: string[];
}

/**
 * Classifies a prepared conversation, then checks the draft in code (src/guard.ts).
 * If the draft has problems, asks once more with the exact fixes; whatever is still wrong comes back as flags.
 * pauseMs: wait before each retry call (eval uses this to stay under the rate limit).
 */
export async function classify(prepared: Prepared, profile: string, pauseMs = 0): Promise<Checked> {
  const sources = { profile, conversation: prepared.scrubbed.text };
  const result = await ask(prepared.prompt, pauseMs);
  const flags = checkDraft(result.draft_reply, sources);
  if (!flags.length) return { result, flags };

  console.log(`The draft has ${flags.length} problem(s). Asking once more...`);
  await sleep(pauseMs);
  const fix = [
    prepared.prompt,
    "",
    `Your previous reply was:\n${JSON.stringify(result)}`,
    "",
    "Fix these problems in draft_reply and return the full JSON again (keep the other fields unless they were wrong):",
    ...flags.map((f) => `- ${f}`),
  ].join("\n");
  try {
    const second = await ask(fix, pauseMs);
    return { result: second, flags: checkDraft(second.draft_reply, sources) };
  } catch (err) {
    if (!(err instanceof InvalidOutputError)) throw err;
    return { result, flags }; // the fix attempt came back broken: keep the first answer and its flags
  }
}

/** The draft as the business owner will send it: first names back in, scrubbed details restored. */
export const readyDraft = (checked: Checked, prepared: Prepared) =>
  unscrub(checked.result.draft_reply, prepared.scrubbed.mapping, { firstNames: true });

function readInput(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error(`Couldn't read the ${what} file: ${path}`);
  }
}

/** Reads the three input files and prepares the prompt. Prints the reason and returns undefined on failure. */
export function load(conversationPath: string, profilePath: string, promptPath = DEFAULT_PROMPT, today = localToday()) {
  try {
    const profile = readInput(profilePath, "profile");
    const prepared = prepare(readInput(conversationPath, "conversation"), profile, readInput(promptPath, "prompt"), today);
    return { profile, prepared };
  } catch (err) {
    console.error((err as Error).message);
    return undefined;
  }
}

/** Friendly one-liner for anything classify() throws. */
export const classifyError = (err: unknown) =>
  err instanceof InvalidOutputError
    ? "The AI's answer still wasn't in the expected format after one retry. Try again, or check the prompt."
    : friendlyError(err, "classifying the conversation");

async function main(): Promise<void> {
  let parsed: ReturnType<typeof takeTodayFlag>;
  try {
    parsed = takeTodayFlag(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
    return;
  }
  const [conversationPath, profilePath] = parsed.args;
  if (!conversationPath || !profilePath) {
    console.error("Usage: npm run classify -- <conversation.txt> <profile.md> [--today=YYYY-MM-DD]");
    process.exitCode = 1;
    return;
  }
  const loaded = load(conversationPath, profilePath, DEFAULT_PROMPT, parsed.today);
  if (!loaded) {
    process.exitCode = 1;
    return;
  }
  const { profile, prepared } = loaded;
  for (const w of prepared.warnings) console.warn(`Warning: ${w}`);

  try {
    const checked = await classify(prepared, profile);
    console.log(JSON.stringify(checked.result, null, 2));
    console.log("\nDraft reply (read and edit before sending; nothing is sent automatically):\n");
    if (checked.flags.length) {
      console.log("CHECK THESE:");
      for (const f of checked.flags) console.log(`  - ${f}`);
      console.log("");
    }
    console.log(readyDraft(checked, prepared));
  } catch (err) {
    console.error(err);
    console.error(`\n${classifyError(err)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
