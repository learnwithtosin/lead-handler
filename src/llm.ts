// The only place lead-handler talks to an LLM. To switch providers (e.g. Claude),
// add another ModelClient and keep Llm.generate(prompt, budget) the same.
//
// Safety limits (all from .env, see .env.example):
// - a per-call timeout,
// - a cap on model calls per incoming message (retries, fallback and guard retries all count),
// - a daily cap, counted in a small local file (numbers only, no message text).
// Every model call is logged as one line with no message text or customer details.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config as loadDotenv } from "dotenv";
import { GoogleGenAI } from "@google/genai";

loadDotenv({ quiet: true });

export const DEFAULTS = {
  model: "gemini-3.8-flash",
  fallback: "gemini-flash-lite-latest",
  timeoutSeconds: 30,
  maxCallsPerMessage: 4,
  dailyLimit: 200,
  usageFile: "data/llm-usage.json",
} as const;

/** 429 (rate limited) and 503 (busy) are worth retrying; so is a timeout. */
const BUSY_STATUSES = [429, 503];
/** Wait before each retry inside one generate(): main model, main model again, then the fallback. */
const RETRY_DELAY_MS = 2_000;
/** v1beta serves "-latest" model aliases (e.g. gemini-flash-lite-latest); v1 doesn't. */
const API_VERSION = "v1beta";

// --- Errors ---------------------------------------------------------------

const NO_KEY = "Copy .env.example to .env and add your Gemini key.";

/** Thrown when .env is missing or GEMINI_API_KEY isn't filled in. */
export class MissingKeyError extends Error {
  constructor() {
    super(NO_KEY);
  }
}
/** A setting in .env has an invalid value. */
export class ConfigError extends Error {}
/** The model didn't answer within the per-call timeout. */
export class TimeoutError extends Error {}
/** The model answered with no text. */
export class EmptyResponseError extends Error {}
/** This message has used all its model calls. `last` is the last failure reason, if any. */
export class CallLimitError extends Error {
  constructor(
    readonly max: number,
    readonly last?: string,
  ) {
    super(`Call limit per message reached (${max}).`);
  }
}
/** Today's model calls have reached LLM_DAILY_CALL_LIMIT. */
export class DailyLimitError extends Error {
  constructor(readonly limit: number) {
    super(`Daily call limit reached (${limit}).`);
  }
}

const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status;

/** A short, safe code for a failed call. Never includes the error message (it could contain text). */
export function failureReason(err: unknown): string {
  if (err instanceof TimeoutError) return "timeout";
  if (err instanceof EmptyResponseError) return "empty_response";
  const status = statusOf(err);
  if (status === 429) return "rate_limited";
  if (status === 503) return "busy";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "model_not_found";
  if (status === 400) return "bad_request";
  if (typeof status === "number") return `http_${status}`;
  return "error";
}

const isBusy = (err: unknown) => err instanceof TimeoutError || BUSY_STATUSES.includes(statusOf(err) as number);

/** What to tell the owner when the AI couldn't help: a code for programs, a short reason for people. */
export function describeFailure(err: unknown): { code: string; reason: string } {
  if (err instanceof MissingKeyError) return { code: "missing_key", reason: NO_KEY };
  if (err instanceof ConfigError) return { code: "config", reason: err.message };
  if (err instanceof DailyLimitError) {
    return { code: "daily_limit", reason: `Daily AI call limit reached (${err.limit}). Reply yourself, or raise LLM_DAILY_CALL_LIMIT in .env.` };
  }
  if (err instanceof CallLimitError) {
    return { code: "call_limit", reason: `Stopped after ${err.max} AI calls for this message${err.last ? ` (last problem: ${err.last})` : ""}.` };
  }
  const code = failureReason(err);
  const reasons: Record<string, string> = {
    timeout: "The AI didn't answer in time.",
    busy: "The AI model is busy.",
    rate_limited: "The AI hit its rate or usage limit.",
    auth: "The Gemini API key isn't working. Check GEMINI_API_KEY in .env.",
    model_not_found: "The AI model name isn't working. Check GEMINI_MODEL and GEMINI_FALLBACK_MODEL in .env.",
    empty_response: "The AI returned an empty answer.",
    bad_request: "The AI rejected the request.",
  };
  return { code, reason: reasons[code] ?? "Something went wrong while asking the AI." };
}

// --- Config ---------------------------------------------------------------

export interface LlmConfig {
  model: string;
  /** Undefined when GEMINI_FALLBACK_MODEL=none. */
  fallback?: string;
  timeoutMs: number;
  maxCallsPerMessage: number;
  dailyLimit: number;
  usageFile: string;
}

export type Env = Record<string, string | undefined>;

/** A setting from .env, trimmed; blank or a "your-..." placeholder counts as not set. */
export function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value && !value.startsWith("your-") ? value : undefined;
}

function positiveNumber(env: Env, name: string, fallback: number): number {
  const raw = envValue(env, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} in .env must be a positive number (got "${raw}").`);
  return n;
}

/** Reads the model and limit settings from .env, with defaults. Throws ConfigError on bad values. */
export function loadConfig(env: Env = process.env): LlmConfig {
  const fallback = envValue(env, "GEMINI_FALLBACK_MODEL") ?? DEFAULTS.fallback;
  return {
    model: envValue(env, "GEMINI_MODEL") ?? DEFAULTS.model,
    fallback: fallback.toLowerCase() === "none" ? undefined : fallback,
    timeoutMs: positiveNumber(env, "LLM_CALL_TIMEOUT_SECONDS", DEFAULTS.timeoutSeconds) * 1000,
    maxCallsPerMessage: Math.floor(positiveNumber(env, "LLM_MAX_CALLS_PER_MESSAGE", DEFAULTS.maxCallsPerMessage)),
    dailyLimit: Math.floor(positiveNumber(env, "LLM_DAILY_CALL_LIMIT", DEFAULTS.dailyLimit)),
    usageFile: envValue(env, "LLM_USAGE_FILE") ?? DEFAULTS.usageFile,
  };
}

// --- Logging --------------------------------------------------------------

/** Receives one finished log line. The default writes to stderr, so stdout stays clean for results. */
export type Logger = (line: string) => void;
export const stderrLogger: Logger = (line) => console.error(line);

/**
 * One log line: "<ISO time> <event> key=value ...". Values must be codes, model names or numbers,
 * never message text or customer details.
 */
export function logLine(log: Logger, event: string, fields: Record<string, string | number | undefined>): void {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  log([new Date().toISOString(), event, ...parts].join(" "));
}

// --- Daily usage counter --------------------------------------------------

/** Local date as YYYY-MM-DD. */
export function localDateString(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Counts model calls per day in a small JSON file ({"date":"2026-12-02","calls":17}).
 * Not safe for several processes writing at once; fine for one CLI or one server process.
 */
export class DailyUsage {
  constructor(
    private readonly file: string,
    readonly limit: number,
    private readonly today: () => string = localDateString,
  ) {}

  /** Calls made today. */
  used(): number {
    return this.read().calls;
  }

  /** Counts one call. Returns false, and counts nothing, if today's limit is already reached. */
  take(): boolean {
    const usage = this.read();
    if (usage.calls >= this.limit) return false;
    usage.calls++;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(usage)}\n`);
    return true;
  }

  private read(): { date: string; calls: number } {
    const date = this.today();
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      if (data?.date === date && Number.isInteger(data.calls) && data.calls >= 0) return { date, calls: data.calls };
    } catch {
      // missing or unreadable file: start today's count from zero
    }
    return { date, calls: 0 };
  }
}

// --- Model clients --------------------------------------------------------

/** Anything that can answer a prompt. Tests use a fake; production uses GeminiClient. */
export interface ModelClient {
  generate(model: string, prompt: string, signal: AbortSignal): Promise<string>;
}

export class GeminiClient implements ModelClient {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey, apiVersion: API_VERSION });
  }

  async generate(model: string, prompt: string, signal: AbortSignal): Promise<string> {
    const response = await this.ai.models.generateContent({ model, contents: prompt, config: { abortSignal: signal } });
    const text = response.text?.trim();
    if (!text) throw new EmptyResponseError(`Gemini (${model}) returned an empty response.`);
    return text;
  }
}

// --- Llm: retries, fallback, limits, logging ------------------------------

/** Model calls allowed for one incoming message. Shared by every retry for that message. */
export class CallBudget {
  used = 0;
  constructor(readonly max: number) {}
}

export interface LlmDeps {
  client: ModelClient;
  config: LlmConfig;
  usage: DailyUsage;
  log?: Logger;
  /** Replaced in tests so retries don't really wait. */
  sleep?: (ms: number) => Promise<void>;
}

export class Llm {
  private readonly log: Logger;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: LlmDeps) {
    this.log = deps.log ?? stderrLogger;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** A fresh budget for one incoming message. */
  newBudget(): CallBudget {
    return new CallBudget(this.deps.config.maxCallsPerMessage);
  }

  /**
   * One answer to the prompt. On busy/rate-limited/timeout: retries the main model once,
   * then tries the fallback once. Every attempt counts against the budget and the daily cap.
   */
  async generate(prompt: string, budget: CallBudget): Promise<string> {
    const { model, fallback } = this.deps.config;
    const plan = fallback ? [model, model, fallback] : [model, model];
    let last: unknown;
    for (const [i, m] of plan.entries()) {
      if (i > 0) {
        if (budget.used >= budget.max) break; // don't wait for a call we're not allowed to make
        await this.sleep(RETRY_DELAY_MS);
      }
      try {
        return await this.callOnce(m, prompt, budget);
      } catch (err) {
        if (err instanceof CallLimitError) break;
        if (!isBusy(err)) throw err;
        last = err;
      }
    }
    if (budget.used >= budget.max) throw new CallLimitError(budget.max, last === undefined ? undefined : failureReason(last));
    throw last;
  }

  private async callOnce(model: string, prompt: string, budget: CallBudget): Promise<string> {
    if (budget.used >= budget.max) throw new CallLimitError(budget.max);
    if (!this.deps.usage.take()) throw new DailyLimitError(this.deps.usage.limit);
    budget.used++;

    const started = Date.now();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject first: aborting can make the call itself reject straight away, and the race must see the timeout.
        reject(new TimeoutError(`${model} didn't answer within ${this.deps.config.timeoutMs / 1000} seconds.`));
        controller.abort(); // then cancel the request itself, not just stop waiting for it
      }, this.deps.config.timeoutMs);
    });
    const call = this.deps.client.generate(model, prompt, controller.signal);
    call.catch(() => {}); // after a timeout, the aborted call's own rejection is expected; don't report it as unhandled
    try {
      const text = await Promise.race([call, timeout]);
      logLine(this.log, "llm_call", { model, latency_ms: Date.now() - started, result: "ok" });
      return text;
    } catch (err) {
      logLine(this.log, "llm_call", { model, latency_ms: Date.now() - started, result: "fail", reason: failureReason(err) });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The production Llm: Gemini, settings from .env. Throws MissingKeyError or ConfigError. */
export function createLlm(log: Logger = stderrLogger): Llm {
  const apiKey = envValue(process.env, "GEMINI_API_KEY");
  if (!apiKey) throw new MissingKeyError();
  const config = loadConfig();
  return new Llm({ client: new GeminiClient(apiKey), config, usage: new DailyUsage(config.usageFile, config.dailyLimit), log });
}
