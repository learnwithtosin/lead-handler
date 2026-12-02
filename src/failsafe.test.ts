// Fail-safe, limits and logging, with a fake model client: no test here calls Gemini.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, prepare, type Outcome } from "./classify.js";
import { ConfigError, DailyUsage, DEFAULTS, Llm, loadConfig, type ModelClient } from "./llm.js";
import { parseToday } from "./timing.js";

// --- Helpers ---------------------------------------------------------------

/** A scripted step: model text, an error to throw, or "hang" (never answers until aborted). */
type Step = string | Error | "hang";

function fakeClient(steps: Step[]) {
  const models: string[] = [];
  const signals: AbortSignal[] = [];
  const client: ModelClient = {
    generate(model, _prompt, signal) {
      models.push(model);
      signals.push(signal);
      const step = steps.shift() ?? new Error("fake script ran out");
      if (step === "hang") return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
    },
  };
  return { client, models, signals };
}

/** Error messages mention a customer on purpose: logs must never show them. */
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status} while answering Ada Fakeson`), { status });
const busy = () => httpError(503);

const tmp = mkdtempSync(join(tmpdir(), "lead-handler-test-"));
let fileNo = 0;
const usageFile = () => join(tmp, `usage-${++fileNo}.json`);

interface Setup {
  max?: number;
  daily?: number;
  fallback?: string;
  timeoutMs?: number;
  file?: string;
  day?: () => string;
}

function setup(steps: Step[], s: Setup = {}) {
  const fake = fakeClient(steps);
  const logs: string[] = [];
  const config = {
    model: "main-model",
    fallback: "fallback" in s ? s.fallback : "backup-model",
    timeoutMs: s.timeoutMs ?? 1_000,
    maxCallsPerMessage: s.max ?? 4,
    dailyLimit: s.daily ?? 200,
    usageFile: s.file ?? usageFile(),
  };
  const usage = new DailyUsage(config.usageFile, config.dailyLimit, s.day ?? (() => "2026-12-02"));
  const log = (line: string) => logs.push(line);
  const llm = new Llm({ client: fake.client, config, usage, log, sleep: async () => {} });
  return { ...fake, logs, log, llm, usage };
}

const profile = readFileSync("profiles/example-photographer.md", "utf8");
const template = readFileSync("prompts/classify-v5.md", "utf8");
const chat = [
  "27/11/2026, 16:02 - Ada Fakeson: Hi! I'm Ada, call me on 0803 123 4567 or ada@example.com. How much is the mini portrait?",
  "27/11/2026, 16:08 - Example Studio: Hi Ada! Mini Portrait is ₦60,000.",
  "27/11/2026, 16:15 - Ada Fakeson: Ok. Can we do Saturday?",
].join("\n");
const prepared = prepare(chat, profile, template, parseToday("2026-11-28"));

const answer = (draft: string, bucket = "warm") =>
  JSON.stringify({ bucket, reason: 'Said "Can we do Saturday?"', objection: "none", next_step: "Check the date today.", draft_reply: draft });
const GOOD = answer("Hi Client 1! Let me check Saturday for you and get back to you today.");
const BAD = answer("Hi Client 1! There's no limit on people, bring everyone."); // unbacked policy

const run = (llm: Llm, log: (l: string) => void) => classify(prepared, profile, { llm, log });

function assertHandoff(outcome: Outcome, code: string): asserts outcome is Extract<Outcome, { status: "handoff" }> {
  assert.equal(outcome.status, "handoff");
  assert.equal(outcome.status === "handoff" && outcome.code, code);
}

// --- Fail-safe handoff -------------------------------------------------------

test("a draft that passes every check is ready, after one call", async () => {
  const s = setup([GOOD]);
  const outcome = await run(s.llm, s.log);
  assert.equal(outcome.status, "ready");
  assert.equal(s.models.length, 1);
});

test("bad JSON twice: handoff, no draft", async () => {
  const s = setup(["not json", '{"bucket":"very_hot"}']);
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "invalid_json");
  assert.equal(outcome.result, undefined);
  assert.equal(s.models.length, 2);
});

test("guard still failing after the retry: handoff with the failed draft as context, never ready", async () => {
  const s = setup([BAD, BAD]);
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "guard_failed");
  assert.equal(outcome.result?.bucket, "warm");
  assert.match(outcome.flags[0], /no limit/);
});

test("guard fails, the retry fixes it: ready", async () => {
  const s = setup([BAD, GOOD]);
  assert.equal((await run(s.llm, s.log)).status, "ready");
  assert.equal(s.models.length, 2);
});

test("guard fails and the fix attempt errors: handoff keeps the first draft as context", async () => {
  const s = setup([BAD, httpError(401)]);
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "auth");
  assert.match(outcome.result?.draft_reply ?? "", /no limit/);
  assert.equal(outcome.flags.length, 1);
});

test("timeouts: each call is cancelled, then handoff", async () => {
  const s = setup(["hang", "hang"], { timeoutMs: 20, fallback: undefined });
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "timeout");
  assert.deepEqual(s.models, ["main-model", "main-model"]);
  assert.ok(s.signals.every((sig) => sig.aborted));
});

test("busy: main model twice, fallback once, then handoff", async () => {
  const s = setup([busy(), busy(), busy()]);
  assertHandoff(await run(s.llm, s.log), "busy");
  assert.deepEqual(s.models, ["main-model", "main-model", "backup-model"]);
});

test("busy main model, fallback answers: ready", async () => {
  const s = setup([busy(), busy(), GOOD]);
  assert.equal((await run(s.llm, s.log)).status, "ready");
});

test("errors that won't fix themselves (e.g. bad key) aren't retried", async () => {
  const s = setup([httpError(401)]);
  assertHandoff(await run(s.llm, s.log), "auth");
  assert.equal(s.models.length, 1);
});

// --- Per-message cap ---------------------------------------------------------

test("per-message cap: retries, fallback and JSON retry share 4 calls, then handoff", async () => {
  // busy, busy, fallback returns bad JSON (3 calls), JSON retry gets 1 call left: busy, then out of budget.
  const s = setup([busy(), busy(), "not json", busy(), GOOD, GOOD]);
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "call_limit");
  assert.match(outcome.reason, /Stopped after 4 AI calls for this message \(last problem: busy\)/);
  assert.equal(s.models.length, 4);
});

test("per-message cap covers the guard retry too", async () => {
  // bad JSON, then a flagged draft (2 calls), guard retry: bad JSON, then bad JSON again (4 calls): stop.
  const s = setup(["nope", BAD, "nope", "nope", GOOD]);
  const outcome = await run(s.llm, s.log);
  assert.equal(outcome.status, "handoff");
  assert.equal(s.models.length, 4);
});

test("a smaller cap from config is respected", async () => {
  const s = setup([busy(), busy(), busy()], { max: 2 });
  assertHandoff(await run(s.llm, s.log), "call_limit");
  assert.equal(s.models.length, 2);
});

test("each message gets a fresh budget", async () => {
  const s = setup([BAD, BAD, GOOD], { max: 2 });
  assertHandoff(await run(s.llm, s.log), "guard_failed");
  assert.equal((await run(s.llm, s.log)).status, "ready");
  assert.equal(s.models.length, 3);
});

// --- Daily cap ---------------------------------------------------------------

test("daily cap reached: handoff without calling the AI", async () => {
  const file = usageFile();
  writeFileSync(file, JSON.stringify({ date: "2026-12-02", calls: 5 }));
  const s = setup([GOOD], { daily: 5, file });
  const outcome = await run(s.llm, s.log);
  assertHandoff(outcome, "daily_limit");
  assert.match(outcome.reason, /Daily AI call limit reached \(5\)/);
  assert.equal(s.models.length, 0);
});

test("daily counter counts every call, stops at the limit and resets the next day", async () => {
  const file = usageFile();
  let day = "2026-12-02";
  const s = setup([busy(), GOOD, GOOD, GOOD], { daily: 3, file, day: () => day });
  assert.equal((await run(s.llm, s.log)).status, "ready"); // 2 calls (busy + retry)
  assert.equal((await run(s.llm, s.log)).status, "ready"); // 1 call: limit reached
  assertHandoff(await run(s.llm, s.log), "daily_limit");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { date: "2026-12-02", calls: 3 });
  assert.equal(s.models.length, 3);
  day = "2026-12-03";
  assert.equal((await run(s.llm, s.log)).status, "ready");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { date: "2026-12-03", calls: 1 });
});

test("the daily limit can stop a message halfway through its retries", async () => {
  const s = setup([busy(), busy(), GOOD], { daily: 1 });
  assertHandoff(await run(s.llm, s.log), "daily_limit");
  assert.equal(s.models.length, 1);
});

// --- Logs ----------------------------------------------------------------------

test("one log line per model call; no message text or customer details in any log line", async () => {
  const s = setup([busy(), BAD, GOOD]);
  await run(s.llm, s.log);

  const calls = s.logs.filter((l) => / llm_call /.test(l));
  assert.equal(calls.length, s.models.length);
  assert.match(calls[0], /^\S+Z llm_call model=main-model latency_ms=\d+ result=fail reason=busy$/);
  assert.match(calls[1], /^\S+Z llm_call model=main-model latency_ms=\d+ result=ok$/);

  // Every line is "<time> <event> key=value...", with short code-like values only.
  for (const line of s.logs) assert.match(line, /^\S+Z (llm_call|classify)( [a-z_]+=[\w.-]+)*$/, line);
  const all = s.logs.join("\n");
  for (const secret of ["Ada", "Fakeson", "0803", "123 4567", "example.com", "Client", "₦", "Saturday", "limit on people", "Mini Portrait"]) {
    assert.ok(!all.includes(secret), `log contains "${secret}"`);
  }
});

// --- Config --------------------------------------------------------------------

test("config: defaults, overrides, fallback 'none', bad values", () => {
  assert.deepEqual(loadConfig({}), {
    model: DEFAULTS.model,
    fallback: DEFAULTS.fallback,
    timeoutMs: 30_000,
    maxCallsPerMessage: 4,
    dailyLimit: 200,
    usageFile: "data/llm-usage.json",
  });
  const custom = loadConfig({
    GEMINI_MODEL: "m1",
    GEMINI_FALLBACK_MODEL: "none",
    LLM_CALL_TIMEOUT_SECONDS: "12.5",
    LLM_MAX_CALLS_PER_MESSAGE: "3",
    LLM_DAILY_CALL_LIMIT: "50",
  });
  assert.equal(custom.model, "m1");
  assert.equal(custom.fallback, undefined);
  assert.equal(custom.timeoutMs, 12_500);
  assert.equal(custom.maxCallsPerMessage, 3);
  assert.equal(custom.dailyLimit, 50);
  assert.equal(loadConfig({ GEMINI_MODEL: "your-gemini-model-id", GEMINI_FALLBACK_MODEL: "" }).model, DEFAULTS.model);
  assert.throws(() => loadConfig({ LLM_CALL_TIMEOUT_SECONDS: "0" }), ConfigError);
  assert.throws(() => loadConfig({ LLM_DAILY_CALL_LIMIT: "lots" }), ConfigError);
});
