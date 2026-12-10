// CLI: npm run classify -- <conversation.txt> <profile.md> [--today=YYYY-MM-DD]
// Scrubs the conversation, asks Gemini to classify it, checks the JSON and the draft, prints the result.
// Fail-safe: classify() never throws for AI problems and never marks an unchecked draft as ready.
// It returns either { status: "ready" } (draft passed every check) or { status: "handoff" } for the owner.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkDraft } from "./guard.js";
import { CallBudget, createLlm, describeFailure, Llm, logLine, stderrLogger, type Logger } from "./llm.js";
import { scrub, unscrub, type ScrubResult } from "./scrub.js";
import { describeTiming, localToday, replyContext, takeTodayFlag, timing } from "./timing.js";

export const BUCKETS = ["hot", "warm", "lukewarm", "cold", "not_interested"] as const;
export const OBJECTIONS = ["price", "timing", "trust", "none"] as const;
/** What the lead's latest messages ask about. The first seven are the "simple" fact questions a profile can answer. */
export const QUESTION_TYPES = [
  "price",
  "included",
  "location",
  "booking",
  "payment",
  "turnaround",
  "portfolio",
  "availability",
  "negotiation",
  "complaint",
  "custom",
  "opt_out",
  "other",
  "none",
] as const;
export const CONFIDENCES = ["high", "low"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export interface Classification {
  bucket: (typeof BUCKETS)[number];
  objection: (typeof OBJECTIONS)[number];
  reason: string;
  next_step: string;
  draft_reply: string;
  /** Missing or invalid in the model's reply: "other" (never auto-replied). */
  question_type: QuestionType;
  /** The model's view: a straightforward fact question the profile fully answers. Missing or invalid: false. */
  simple: boolean;
  /** Missing or invalid: "low". */
  confidence: (typeof CONFIDENCES)[number];
  /** A few words for what the lead asked about ("the Mini Portrait price"), for the owner's FYI. Optional. */
  topic?: string;
}

/** Profile lines the prompt needs, e.g. "- **Price range:** ₦60,000 to ₦450,000" -> {price_range}. */
const PROFILE_FIELDS = { business_name: "Business name", offer: "Offer", price_range: "Price range", tone: "Tone" } as const;

export const DEFAULT_PROMPT = "prompts/classify-v6c.md";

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
  const { bucket, objection, reason, next_step, draft_reply, question_type, simple, confidence, topic } = data as Record<string, unknown>;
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
    // The auto-reply fields are fail-safe rather than required: missing or odd values (or an older prompt)
    // just mean "not simple", so the draft goes to the owner. No retry is spent on them.
    question_type: QUESTION_TYPES.includes(question_type as never) ? (question_type as QuestionType) : "other",
    simple: simple === true,
    confidence: confidence === "high" ? "high" : "low",
    ...(typeof topic === "string" && topic.trim() ? { topic: topic.replace(/\s+/g, " ").trim().slice(0, 80) } : {}),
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
async function ask(llm: Llm, budget: CallBudget, prompt: string, pauseMs: number, log: Logger): Promise<Classification> {
  const first = await llm.generate(prompt, budget);
  try {
    return parseClassification(first);
  } catch (err) {
    if (!(err instanceof InvalidOutputError)) throw err;
    logLine(log, "classify", { event: "retry", reason: "invalid_json" });
    await sleep(pauseMs);
    const retry = `${prompt}\n\nYour previous reply was not usable: ${err.message}. Reply again with only the JSON object.`;
    return parseClassification(await llm.generate(retry, budget));
  }
}

/** The draft passed every check and can be shown to the owner as ready to send (after their approval). */
export interface Ready {
  status: "ready";
  result: Classification;
}

/** The AI couldn't produce a checked draft. The owner should reply themselves. */
export interface Handoff {
  status: "handoff";
  /** e.g. "timeout", "busy", "call_limit", "daily_limit", "invalid_json", "guard_failed", "missing_key". */
  code: string;
  /** One short sentence for the owner. */
  reason: string;
  /** The AI's answer, if there was one. Its draft did NOT pass the checks: context only, never send as is. */
  result?: Classification;
  /** Why that draft failed the checks. */
  flags: string[];
}

export type Outcome = Ready | Handoff;

export interface ClassifyOptions {
  /** Defaults to Gemini with settings from .env. Tests pass a fake. */
  llm?: Llm;
  log?: Logger;
  /** Wait before each JSON or guard retry (eval uses this to stay under the rate limit). */
  pauseMs?: number;
}

function handoff(err: unknown, context?: { result: Classification; flags: string[] }): Handoff {
  if (err instanceof InvalidOutputError) {
    return {
      status: "handoff",
      code: "invalid_json",
      reason: "The AI's answer wasn't in the expected format, even after one retry.",
      result: context?.result,
      flags: context?.flags ?? [],
    };
  }
  return { status: "handoff", ...describeFailure(err), result: context?.result, flags: context?.flags ?? [] };
}

/**
 * Classifies a prepared conversation (one incoming message), then checks the draft in code (src/guard.ts).
 * If the draft has problems, asks once more with the exact fixes. All model calls for this message share
 * one budget (LLM_MAX_CALLS_PER_MESSAGE). Never throws for AI problems: returns a handoff instead.
 */
export async function classify(prepared: Prepared, profile: string, options: ClassifyOptions = {}): Promise<Outcome> {
  const log = options.log ?? stderrLogger;
  const pauseMs = options.pauseMs ?? 0;
  const outcome = await run();
  logLine(log, "classify", {
    outcome: outcome.status,
    code: outcome.status === "handoff" ? outcome.code : undefined,
    flags: outcome.status === "handoff" && outcome.flags.length ? outcome.flags.length : undefined,
  });
  return outcome;

  async function run(): Promise<Outcome> {
    let llm: Llm;
    try {
      llm = options.llm ?? createLlm(log);
    } catch (err) {
      return handoff(err);
    }
    const budget = llm.newBudget();
    const sources = { profile, conversation: prepared.scrubbed.text, reply: replyContext(prepared.scrubbed.text) };

    let result: Classification;
    try {
      result = await ask(llm, budget, prepared.prompt, pauseMs, log);
    } catch (err) {
      return handoff(err);
    }
    const flags = checkDraft(result.draft_reply, sources);
    if (!flags.length) return { status: "ready", result };

    logLine(log, "classify", { event: "retry", reason: "guard", flags: flags.length });
    await sleep(pauseMs);
    const fix = [
      prepared.prompt,
      "",
      `Your previous reply was:\n${JSON.stringify(result)}`,
      "",
      "Fix these problems in draft_reply and return the full JSON again (keep the other fields unless they were wrong):",
      ...flags.map((f) => `- ${f}`),
    ].join("\n");
    let second: Classification;
    try {
      second = await ask(llm, budget, fix, pauseMs, log);
    } catch (err) {
      return handoff(err, { result, flags }); // the fix attempt failed: the first draft (with its flags) is context only
    }
    const secondFlags = checkDraft(second.draft_reply, sources);
    if (!secondFlags.length) return { status: "ready", result: second };
    return {
      status: "handoff",
      code: "guard_failed",
      reason: `The draft still failed ${secondFlags.length} check(s) after one retry.`,
      result: second,
      flags: secondFlags,
    };
  }
}

/** A draft as the business owner will see it: first names back in, scrubbed details restored. */
export const restoreNames = (result: Classification, prepared: Prepared) => restoreText(result.draft_reply, prepared);

/** Any model text (e.g. the topic) with first names and scrubbed details put back, for the owner only. */
export const restoreText = (text: string, prepared: Prepared) => unscrub(text, prepared.scrubbed.mapping, { firstNames: true });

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

/** Prints an outcome for a person at the terminal. */
export function printOutcome(outcome: Outcome, prepared: Prepared): void {
  if (outcome.status === "ready") {
    console.log(JSON.stringify(outcome.result, null, 2));
    console.log("\nDraft reply (passed all checks; read and approve before sending, nothing is sent automatically):\n");
    console.log(restoreNames(outcome.result, prepared));
    return;
  }
  console.log(`HANDOFF TO OWNER (${outcome.code}): ${outcome.reason}`);
  console.log("Please reply to this lead yourself.");
  if (outcome.result) {
    console.log("\nThe AI's answer, for context only:\n");
    console.log(JSON.stringify(outcome.result, null, 2));
    if (outcome.flags.length) {
      console.log("\nCHECK THESE:");
      for (const f of outcome.flags) console.log(`  - ${f}`);
    }
    console.log("\nDraft that did NOT pass the checks (do not send as is):\n");
    console.log(restoreNames(outcome.result, prepared));
  }
}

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

  const outcome = await classify(prepared, profile);
  printOutcome(outcome, prepared);
  if (outcome.status === "handoff") process.exitCode = 2; // 2 = handed to the owner (1 = bad input)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
