// The webhook app: receives messages from a Transport, stores them, waits for the customer's burst to end,
// classifies the whole conversation once, then sends (narrow cases only) or queues it for the owner.
// HTTP: GET /webhook (Meta's verification handshake) and POST /webhook (signed messages, answered 200 at once).
// Logs carry ids, counts and codes only: never message text, names or numbers.
import { createServer, type IncomingMessage as HttpRequest, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { classify, prepare, profileField, restoreNames, restoreText, type Handoff, type Outcome, type Prepared } from "./classify.js";
import { decide, noReplyNeeded, renderTurns, sinceLastReply, windowOpen, withoutClientName, type AutoReply, type Decision } from "./decide.js";
import { NO_SYNC, type CrmSync } from "./hubspot.js";
import { ConfigError, envValue, failureReason, logLine, type Env, type Llm, type Logger } from "./llm.js";
import { looksLikeCommand, normalizeNumber, OwnerDesk, type FyiDetail, type OwnerFyi } from "./owner.js";
import type { ConversationRow, Store } from "./store.js";
import { localToday } from "./timing.js";
import type { IncomingMessage, SendMode, Transport } from "./transport.js";

const DAY_MS = 86_400_000;

// --- Config ------------------------------------------------------------------

export interface ServerConfig {
  verifyToken: string;
  appSecret: string;
  accessToken?: string;
  phoneNumberId?: string;
  sendMode: SendMode;
  /** AUTO_REPLY: "simple" (default) answers simple fact questions by itself; "off" sends everything to the owner. */
  autoReply: AutoReply;
  /** OWNER_FYI: "each" (default) tells the owner about every auto-reply; "off" doesn't. */
  ownerFyi: OwnerFyi;
  /** OWNER_FYI_DETAIL: "short" (default): one line with the topic; "full": the whole reply. */
  ownerFyiDetail: FyiDetail;
  burstWaitMs: number;
  retentionDays: number;
  port: number;
  /** OWNER_WA_NUMBER as digits-only E.164. Undefined: no nudges and no owner commands. */
  ownerNumber?: string;
}

function numberSetting(env: Env, name: string, fallback: number, min: number): number {
  const raw = envValue(env, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new ConfigError(`${name} in .env must be a number of at least ${min} (got "${raw}").`);
  return n;
}

function choiceSetting<T extends string>(env: Env, name: string, choices: readonly T[], fallback: T): T {
  const raw = envValue(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (choices.includes(raw as T)) return raw as T;
  throw new ConfigError(`${name} in .env must be ${choices.join(" or ")} (got "${raw}").`);
}

/** Server settings from .env. Throws ConfigError with a message for the owner. */
export function loadServerConfig(env: Env = process.env): ServerConfig {
  const verifyToken = envValue(env, "WA_VERIFY_TOKEN");
  const appSecret = envValue(env, "WA_APP_SECRET");
  if (!verifyToken || !appSecret) {
    throw new ConfigError("Set WA_VERIFY_TOKEN and WA_APP_SECRET in .env (for local testing, any long random strings).");
  }
  const sendMode = (envValue(env, "SEND_MODE") ?? "dry-run").toLowerCase();
  if (sendMode !== "dry-run" && sendMode !== "live") throw new ConfigError(`SEND_MODE in .env must be dry-run or live (got "${sendMode}").`);
  const accessToken = envValue(env, "WA_ACCESS_TOKEN");
  const phoneNumberId = envValue(env, "WA_PHONE_NUMBER_ID");
  if (sendMode === "live" && (!accessToken || !phoneNumberId)) {
    throw new ConfigError("SEND_MODE=live needs WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID in .env.");
  }
  if (envValue(env, "AUTO_SEND") !== undefined) {
    // Refuse rather than guess: AUTO_SEND=false meant "never send by itself", and AUTO_REPLY's default does.
    throw new ConfigError("AUTO_SEND was replaced by AUTO_REPLY. Remove AUTO_SEND from .env and set AUTO_REPLY=simple (answer simple questions) or AUTO_REPLY=off.");
  }
  return {
    verifyToken,
    appSecret,
    accessToken,
    phoneNumberId,
    sendMode,
    autoReply: choiceSetting(env, "AUTO_REPLY", ["simple", "off"] as const, "simple"),
    ownerFyi: choiceSetting(env, "OWNER_FYI", ["each", "off"] as const, "each"),
    ownerFyiDetail: choiceSetting(env, "OWNER_FYI_DETAIL", ["short", "full"] as const, "short"),
    burstWaitMs: numberSetting(env, "BURST_WAIT_SECONDS", 8, 0) * 1000,
    retentionDays: numberSetting(env, "RETENTION_DAYS", 30, 1),
    port: Math.floor(numberSetting(env, "PORT", 3000, 1)),
    ownerNumber: ownerSetting(env),
  };
}

function ownerSetting(env: Env): string | undefined {
  const raw = envValue(env, "OWNER_WA_NUMBER");
  if (raw === undefined) return undefined;
  const number = normalizeNumber(raw);
  if (number.length < 8 || number.length > 15) throw new ConfigError(`OWNER_WA_NUMBER in .env must be a phone number like +2348031234567 (got "${raw}").`);
  return number;
}

// --- App -----------------------------------------------------------------------

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface AppDeps {
  store: Store;
  transport: Transport;
  profile: string;
  template: string;
  burstWaitMs: number;
  log: Logger;
  /** "dry-run" or "live", recorded on stored business messages. */
  sendMode: SendMode;
  /** "simple" (the default): simple fact questions are answered automatically; "off": everything goes to the owner. */
  autoReply?: AutoReply;
  /** "each" (the default): the owner gets an FYI for every auto-reply. */
  ownerFyi?: OwnerFyi;
  /** "short" (the default): one-line FYIs; "full": with the whole reply. */
  ownerFyiDetail?: FyiDetail;
  /** Undefined: classify() builds Gemini from .env (and hands off if there's no key). Tests pass a fake. */
  llm?: Llm;
  now?: () => Date;
  timers?: Timers;
  /** OWNER_WA_NUMBER, normalised. Undefined: no nudges and no owner commands. */
  ownerNumber?: string;
  /** HubSpot sync, run after each decision. Undefined: none. */
  crm?: CrmSync;
}

const NON_TEXT: Handoff = {
  status: "handoff",
  code: "non_text",
  reason: "The customer sent a photo, voice note or other non-text message. Only text is handled for now.",
  flags: [],
};

export class LeadApp {
  private readonly waiting = new Map<number, unknown>();
  private readonly running = new Map<number, Promise<void>>();
  private readonly now: () => Date;
  private readonly timers: Timers;
  private readonly businessName: string;
  private readonly owner: OwnerDesk;
  private readonly crm: CrmSync;
  /** The owner's messages, handled one at a time and in order. */
  private ownerRun: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AppDeps) {
    this.now = deps.now ?? (() => new Date());
    this.timers = deps.timers ?? realTimers;
    this.crm = deps.crm ?? NO_SYNC;
    this.owner = new OwnerDesk({ ...deps, crm: this.crm, ownerNumber: deps.ownerNumber && normalizeNumber(deps.ownerNumber), autoReply: deps.autoReply ?? "simple", now: this.now });
    const name = profileField(deps.profile, "Business name");
    if (!name) throw new ConfigError('The profile needs a "Business name" line.');
    this.businessName = name;
    prepare("", deps.profile, deps.template); // fail at startup, not per message, if the profile is missing a field
  }

  /**
   * Stores new messages (dropping duplicates by message ID) and restarts each customer's burst timer.
   * The owner's messages are commands: handled at once, never stored as a customer conversation or sent to the AI.
   */
  receive(messages: IncomingMessage[]): void {
    const { store, log } = this.deps;
    for (const m of messages) {
      const now = this.now();
      if (!store.markSeen(m.id, now)) {
        logLine(log, "message", { result: "duplicate" });
        continue;
      }
      if (this.owner.isOwner(m.from)) {
        this.ownerRun = this.ownerRun
          .then(() => this.owner.handle(m))
          .catch((err) => logLine(log, "owner_cmd", { result: "error", reason: failureReason(err) }));
        continue;
      }
      // Commands only count from OWNER_WA_NUMBER. A customer's "ok 2" is an ordinary message (it may be a real reply).
      if (m.button || (m.kind === "text" && m.text && looksLikeCommand(m.text))) logLine(log, "owner_cmd", { result: "ignored_not_owner" });
      const conv = store.upsertConversation(m.from, m.name, now);
      store.addMessage(conv, { role: "customer", kind: m.kind, type: m.type, text: m.text, at: m.at, waMessageId: m.id, mediaId: m.mediaId });
      logLine(log, "message", { conv, kind: m.kind, type: m.type, result: "stored" });
      this.schedule(conv);
    }
  }

  /** Waits BURST_WAIT_SECONDS after the customer's latest message, then processes the burst once. */
  private schedule(conv: number): void {
    const previous = this.waiting.get(conv);
    if (previous !== undefined) this.timers.clear(previous);
    this.waiting.set(
      conv,
      this.timers.set(() => {
        this.waiting.delete(conv);
        this.enqueue(conv);
      }, this.deps.burstWaitMs),
    );
  }

  /** One run at a time per conversation. */
  private enqueue(conv: number): void {
    const run = (this.running.get(conv) ?? Promise.resolve())
      .then(() => this.process(conv))
      .catch((err) => logLine(this.deps.log, "process", { conv, result: "error", reason: failureReason(err) }))
      .finally(() => {
        if (this.running.get(conv) === run) this.running.delete(conv);
      });
    this.running.set(conv, run);
  }

  /** Bursts still waiting for their timer. */
  get waitingCount(): number {
    return this.waiting.size;
  }

  /** Resolves once every started run has finished (bursts still waiting aren't started). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running.values());
    await this.ownerRun;
    await this.crm.idle();
  }

  /** After a restart: schedules conversations with unprocessed messages. Returns how many. */
  resume(): number {
    const pending = this.deps.store.pendingConversations();
    for (const conv of pending) this.schedule(conv);
    return pending.length;
  }

  /** Deletes conversations with no activity for retentionDays. Returns how many. */
  cleanup(retentionDays: number): number {
    const deleted = this.deps.store.deleteOlderThan(new Date(this.now().getTime() - retentionDays * DAY_MS));
    logLine(this.deps.log, "retention", { days: retentionDays, deleted });
    return deleted;
  }

  /** Classifies the conversation once for all unprocessed customer messages, then sends or queues. */
  async process(conv: number): Promise<void> {
    const { store, log, profile, template } = this.deps;
    const messages = store.messages(conv);
    const pending = messages.filter((m) => m.role === "customer" && !m.processed);
    const conversation = store.conversation(conv);
    if (!pending.length || !conversation) return;
    const upTo = Math.max(...pending.map((m) => m.id));
    const burst = sinceLastReply(messages);
    logLine(log, "burst", { conv, messages: pending.length });

    if (noReplyNeeded(messages)) {
      // "ok", "thanks", a 👍 after the business answered: no AI call, no draft, no nudge, no reply, no FYI.
      store.markProcessed(conv, upTo);
      store.addDecision(conv, { action: "no_reply_needed" }, this.now());
      logLine(log, "decision", { conv, action: "no_reply_needed" });
      return;
    }

    let outcome: Outcome;
    let prepared: Prepared | undefined;
    if (burst.some((m) => m.kind === "non_text")) {
      outcome = NON_TEXT;
    } else {
      const chat = renderTurns(messages, { customer: conversation.name ?? "", business: this.businessName });
      prepared = prepare(chat, profile, template, localToday());
      outcome = await classify(prepared, profile, { llm: this.deps.llm, log });
      if (store.hasUnprocessedAfter(conv, upTo)) {
        // The customer wrote again while we were classifying; their new burst will cover everything.
        store.addDecision(conv, { action: "superseded" }, this.now());
        logLine(log, "decision", { conv, action: "superseded" });
        return;
      }
    }

    const lastCustomer = messages.filter((m) => m.role === "customer").at(-1);
    const open = windowOpen(lastCustomer && new Date(lastCustomer.at), this.now());
    const customerText = burst.map((m) => m.text ?? "").join("\n");
    const decision = decide(outcome, customerText, open, { autoReply: this.deps.autoReply ?? "simple", profile });
    store.markProcessed(conv, upTo); // before sending: a crash must never cause a second send
    await this.apply(conv, conversation, decision, prepared);
  }

  private async apply(conv: number, conversation: ConversationRow, decision: Decision, prepared: Prepared | undefined): Promise<void> {
    const { store, log, transport } = this.deps;
    const waId = conversation.wa_id;
    const hasName = !!conversation.name;
    // No WhatsApp name: drop the name ("Hi!") rather than greet them as "Customer".
    const result = decision.result && !hasName ? { ...decision.result, draft_reply: withoutClientName(decision.result.draft_reply) } : decision.result;
    const draft = result && prepared ? restoreNames(result, prepared) : undefined;
    const meta = { bucket: decision.result?.bucket, objection: decision.result?.objection };
    // This result replaces anything still open for the conversation, so a stale draft can't be approved.
    const superseded = store.supersedeOpen(conv, this.now());
    if (superseded.length) logLine(log, "queue", { conv, superseded: superseded.length });

    if (decision.action === "send" && draft) {
      try {
        await transport.sendText(waId, draft);
        const now = this.now();
        store.addMessage(conv, { role: "business", kind: "text", type: "text", text: draft, at: now, processed: true, sendMode: this.deps.sendMode });
        store.addDecision(conv, { action: "sent", code: "ready", ...meta }, now);
        logLine(log, "decision", { conv, action: "sent", bucket: meta.bucket, question: decision.result.question_type });
        this.crm.after(conv, { bucket: meta.bucket, sent: "auto" }); // after WhatsApp, never waited on
        await this.owner.afterDecision(undefined, superseded);
        const topic = decision.result.topic && prepared ? restoreText(decision.result.topic, prepared) : undefined;
        await this.owner.fyi(conversation, topic, decision.result.question_type, draft);
        return;
      } catch (err) {
        decision = {
          action: "queue",
          kind: "handoff",
          code: "send_failed",
          reason: "Sending the reply failed. Please send it yourself.",
          result: decision.result,
          flags: [],
          skip: "handoff:send_failed",
        };
        logLine(log, "wa_send", { conv, result: "fail", reason: failureReason(err) });
      }
    }
    if (decision.action !== "queue") return this.owner.afterDecision(undefined, superseded);
    const now = this.now();
    const decisionId = store.addDecision(conv, { action: "queued", kind: decision.kind, code: decision.code, ...meta }, now);
    const itemId = store.addQueueItem(
      conv,
      decisionId,
      { kind: decision.kind, code: decision.code, reason: decision.reason, bucket: meta.bucket, nextStep: decision.result?.next_step, draft, flags: decision.flags },
      now,
    );
    // auto_skip: why AUTO_REPLY=simple didn't answer it by itself (codes only).
    const autoSkip = (this.deps.autoReply ?? "simple") === "simple" ? decision.skip : undefined;
    logLine(log, "decision", { conv, action: "queued", kind: decision.kind, code: decision.code, bucket: meta.bucket, item: itemId, auto_skip: autoSkip });
    this.crm.after(conv, { bucket: meta.bucket });
    await this.owner.afterDecision(itemId, superseded);
  }
}

// --- HTTP ------------------------------------------------------------------------

/** Meta's webhook bodies are small; anything bigger is refused. */
const MAX_BODY_BYTES = 1_000_000;

function readBody(req: HttpRequest): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(undefined);
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createWebhookServer(app: LeadApp, transport: Transport, opts: { verifyToken: string; log: Logger }): Server {
  const { log } = opts;
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reply = (status: number, body = "") => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(body);
    };
    if (url.pathname !== "/webhook") return reply(404, "Not found");

    if (req.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token") ?? "";
      const challenge = url.searchParams.get("hub.challenge") ?? "";
      const ok = mode === "subscribe" && !!challenge && sameText(token, opts.verifyToken);
      logLine(log, "webhook", { event: "verify", result: ok ? "ok" : "refused" });
      return ok ? reply(200, challenge) : reply(403, "Forbidden");
    }

    if (req.method !== "POST") return reply(405, "Method not allowed");
    let raw: Buffer | undefined;
    try {
      raw = await readBody(req);
    } catch {
      return reply(400, "Bad request");
    }
    if (!raw) return reply(413, "Too large");
    const signature = req.headers["x-hub-signature-256"];
    if (!transport.verifySignature(raw, Array.isArray(signature) ? signature[0] : signature)) {
      logLine(log, "webhook", { event: "post", result: "bad_signature" });
      return reply(401, "Bad signature");
    }
    reply(200, "OK"); // answer Meta at once; the work happens after
    setImmediate(() => {
      try {
        const messages = transport.parseIncoming(JSON.parse(raw.toString("utf8")));
        logLine(log, "webhook", { event: "post", result: "accepted", messages: messages.length });
        app.receive(messages);
      } catch (err) {
        logLine(log, "webhook", { event: "post", result: err instanceof SyntaxError ? "bad_json" : "error" });
      }
    });
  });
}
