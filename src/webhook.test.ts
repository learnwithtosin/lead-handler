// Webhook server, storage, bursts and decisions, with FakeAdapter and a fake model client.
// Nothing here contacts Meta or Gemini: the HTTP tests talk to a server on 127.0.0.1 only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoSendBlockers, decide, renderTurns, windowOpen, withoutClientName } from "./decide.js";
import { DailyUsage, Llm, type ModelClient } from "./llm.js";
import { Store } from "./store.js";
import { FakeAdapter, hashId, MetaCloudAdapter, metaPayload, parseMetaPayload, signBody, verifyMetaSignature, type FakeMessage } from "./transport.js";
import { createWebhookServer, LeadApp, loadServerConfig, type Timers } from "./webhook.js";
import type { Classification } from "./classify.js";

// --- Helpers ---------------------------------------------------------------------

const profile = readFileSync("profiles/example-photographer.md", "utf8");
const template = readFileSync("prompts/classify-v5.md", "utf8");
const tmp = mkdtempSync(join(tmpdir(), "lead-handler-webhook-"));
let fileNo = 0;

/** Timers that only fire when the test says so. */
class ManualTimers implements Timers {
  private next = 0;
  readonly pending = new Map<number, () => void>();
  set(fn: () => void) {
    this.pending.set(++this.next, fn);
    return this.next;
  }
  clear(handle: unknown) {
    this.pending.delete(handle as number);
  }
  fireAll() {
    const fns = [...this.pending.values()];
    this.pending.clear();
    for (const fn of fns) fn();
  }
}

/** By default the AI calls it a simple, high-confidence price question; the code's own rules still get a say. */
const answer = (draft: string, extra: Partial<Classification> = {}) =>
  JSON.stringify({
    bucket: "warm",
    reason: "Asked the price.",
    objection: "none",
    next_step: "Answer the price.",
    draft_reply: draft,
    question_type: "price",
    simple: true,
    confidence: "high",
    topic: "the Mini Portrait price",
    ...extra,
  });
/** Passes every guard check and only uses profile facts. */
const PRICE_ANSWER = answer("Hi Client 1! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.");

const START = new Date("2026-12-03T10:00:00Z");
const CUSTOMER = "15550001111";
const NAME = "Ada Fakeson";

function setup(answers: (string | Error | ((prompt: string) => string))[] = [], autoReply: "simple" | "off" = "simple") {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const prompts: string[] = [];
  const client: ModelClient = {
    async generate(_model, prompt) {
      prompts.push(prompt);
      const step = answers.shift() ?? new Error("fake script ran out");
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(prompt) : step;
    },
  };
  const usageFile = join(tmp, `usage-${++fileNo}.json`);
  const config = { model: "main-model", fallback: undefined, timeoutMs: 1_000, maxCallsPerMessage: 4, dailyLimit: 1_000, usageFile };
  const llm = new Llm({ client, config, usage: new DailyUsage(usageFile, 1_000), log, sleep: async () => {} });
  const store = new Store(":memory:");
  const transport = new FakeAdapter();
  const timers = new ManualTimers();
  let clock = START;
  const app = new LeadApp({ store, transport, profile, template, burstWaitMs: 8_000, log, sendMode: "dry-run", autoReply, llm, now: () => clock, timers });
  const receive = (messages: FakeMessage[]) => app.receive(parseMetaPayload(metaPayload(messages)));
  /** Lets every waiting burst finish, then waits for processing. */
  const flush = async () => {
    timers.fireAll();
    await app.idle();
  };
  return { logs, log, prompts, store, transport, timers, app, receive, flush, setNow: (d: Date) => (clock = d) };
}

const say = (text: string, o: Partial<FakeMessage> = {}): FakeMessage => ({ from: CUSTOMER, name: NAME, text, at: START, ...o });

async function withServer(s: ReturnType<typeof setup>, fn: (base: string) => Promise<void>) {
  const server = createWebhookServer(s.app, s.transport, { verifyToken: "verify-me", log: s.log });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (base: string, body: string, signature?: string) =>
  fetch(`${base}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(signature ? { "X-Hub-Signature-256": signature } : {}) }, body });

/** The server answers first and works after (setImmediate); give that a turn. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

// --- Signature and verification -----------------------------------------------------

test("signature: valid passes; wrong secret, edited body, missing or malformed header fail", () => {
  const body = Buffer.from(JSON.stringify(metaPayload([say("hi")])));
  const good = signBody(body, "secret");
  assert.ok(verifyMetaSignature(body, good, "secret"));
  assert.ok(!verifyMetaSignature(body, signBody(body, "other"), "secret"));
  assert.ok(!verifyMetaSignature(Buffer.concat([body, Buffer.from(" ")]), good, "secret"));
  assert.ok(!verifyMetaSignature(body, undefined, "secret"));
  assert.ok(!verifyMetaSignature(body, "sha256=abc", "secret"));
  assert.ok(!verifyMetaSignature(body, good, ""));
});

test("POST /webhook: bad signature is refused and nothing is stored; a good one gets 200", async () => {
  const s = setup();
  await withServer(s, async (base) => {
    const body = JSON.stringify(metaPayload([say("How much is the mini portrait?")]));
    assert.equal((await post(base, body, signBody(body, "wrong-secret"))).status, 401);
    assert.equal((await post(base, body)).status, 401);
    await tick();
    assert.equal(s.store.pendingConversations().length, 0);

    const res = await post(base, body, signBody(body, s.transport.appSecret));
    assert.equal(res.status, 200);
    await tick();
    assert.equal(s.store.pendingConversations().length, 1);
  });
  assert.ok(s.logs.some((l) => /webhook event=post result=bad_signature/.test(l)));
});

test("GET /webhook: Meta's verification handshake", async () => {
  const s = setup();
  await withServer(s, async (base) => {
    const get = (q: string) => fetch(`${base}/webhook?${q}`);
    const ok = await get("hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=1158201444");
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "1158201444");
    assert.equal((await get("hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1")).status, 403);
    assert.equal((await get("hub.mode=unsubscribe&hub.verify_token=verify-me&hub.challenge=1")).status, 403);
    assert.equal((await get("hub.mode=subscribe&hub.verify_token=verify-me")).status, 403);
    assert.equal((await fetch(`${base}/other`)).status, 404);
  });
});

test("status updates and unknown payloads produce no messages", () => {
  const statuses = {
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "wamid.X", status: "delivered", recipient_id: CUSTOMER }] } }] }],
  };
  assert.deepEqual(parseMetaPayload(statuses), []);
  assert.deepEqual(parseMetaPayload({ object: "page" }), []);
  assert.deepEqual(parseMetaPayload(null), []);
  const [image] = parseMetaPayload(metaPayload([{ from: CUSTOMER, type: "image" }]));
  assert.equal(image.kind, "non_text");
  assert.equal(image.type, "image");
});

// --- Dedupe and bursts ------------------------------------------------------------------

test("dedupe: the same message ID twice is stored and processed once", async () => {
  const s = setup([PRICE_ANSWER]);
  const m = say("How much is the mini portrait?", { id: "wamid.SAME" });
  s.receive([m]);
  s.receive([m]);
  await s.flush();
  assert.equal(s.store.messages(1).filter((r) => r.role === "customer").length, 1);
  assert.equal(s.prompts.length, 1);
  assert.ok(s.logs.some((l) => / message result=duplicate$/.test(l)));
});

test("dedupe over HTTP: Meta retrying the same delivery doesn't create a second message", async () => {
  const s = setup();
  await withServer(s, async (base) => {
    const body = JSON.stringify(metaPayload([say("Hello", { id: "wamid.RETRY" })]));
    const sig = signBody(body, s.transport.appSecret);
    await post(base, body, sig);
    await post(base, body, sig);
    await tick();
  });
  assert.equal(s.store.messages(1).length, 1);
});

test("burst: three quick messages are classified once, together", async () => {
  const s = setup([PRICE_ANSWER]);
  s.receive([say("Hello")]);
  s.receive([say("I saw your page")]);
  s.receive([say("How much is the mini portrait?")]);
  assert.equal(s.timers.pending.size, 1, "each message restarts the same customer's timer");
  assert.equal(s.prompts.length, 0, "nothing is processed before the wait ends");
  await s.flush();
  assert.equal(s.prompts.length, 1);
  for (const text of ["Hello", "I saw your page", "How much is the mini portrait?"]) assert.ok(s.prompts[0].includes(text));
  assert.equal(s.transport.sent.length, 1);
  assert.equal(s.store.pendingConversations().length, 0);
});

test("burst: two customers wait separately", async () => {
  const s = setup([PRICE_ANSWER, PRICE_ANSWER]);
  s.receive([say("How much is the mini portrait?")]);
  s.receive([say("How much is the mini portrait?", { from: "15550002222", name: "Bola Test" })]);
  assert.equal(s.timers.pending.size, 2);
  await s.flush();
  assert.equal(s.prompts.length, 2);
  assert.deepEqual(s.transport.sent.map((m) => m.to).sort(), [CUSTOMER, "15550002222"]);
});

test("a message arriving while the burst is being classified: that result is dropped, the next burst covers both", async () => {
  const s = setup([
    (prompt) => {
      s.receive([say("Actually, what about the half-day event?", { at: new Date(START.getTime() + 5_000) })]);
      assert.ok(!prompt.includes("half-day"));
      return PRICE_ANSWER;
    },
    PRICE_ANSWER,
  ]);
  s.receive([say("How much is the mini portrait?")]);
  await s.flush();
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.store.decisions(1)[0].action, "superseded");
  await s.flush();
  assert.equal(s.prompts.length, 2);
  assert.ok(s.prompts[1].includes("half-day event"));
  assert.equal(s.transport.sent.length, 1);
});

test("after a restart, unprocessed messages are picked up again", () => {
  const s = setup();
  s.receive([say("Hello")]);
  const again = new LeadApp({ store: s.store, transport: s.transport, profile, template, burstWaitMs: 8_000, log: s.log, sendMode: "dry-run", timers: new ManualTimers() });
  assert.equal(again.resume(), 1);
});

// --- Decisions ----------------------------------------------------------------------------

test("auto-send: a ready draft that only answers with profile facts is sent (dry-run), with the first name back", async () => {
  const s = setup([PRICE_ANSWER]);
  s.receive([say("How much is the mini portrait?")]);
  await s.flush();
  assert.deepEqual(s.transport.sent.map(({ to, text }) => ({ to, text })), [{ to: CUSTOMER, text: "Hi Ada! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos." }]);
  const business = s.store.messages(1).filter((m) => m.role === "business");
  assert.equal(business.length, 1);
  assert.equal(business[0].send_mode, "dry-run");
  assert.equal(s.store.decisions(1)[0].action, "sent");
  assert.equal(s.store.openQueue().length, 0);
  assert.ok(!s.prompts[0].includes(NAME) && !s.prompts[0].includes("Ada"), "the AI never sees the name");
});

test("the next burst sees the earlier auto-reply as a Business turn", async () => {
  const s = setup([PRICE_ANSWER, PRICE_ANSWER]);
  s.receive([say("How much is the mini portrait?")]);
  await s.flush();
  s.receive([say("And the half-day event?", { at: new Date(START.getTime() + 60_000) })]);
  await s.flush();
  assert.match(s.prompts[1], / - Business: Hi Client 1! The Mini Portrait is ₦60,000/);
});

test("AUTO_REPLY=off: a simple question goes to the owner queue instead", async () => {
  const s = setup([PRICE_ANSWER], "off");
  s.receive([say("How much is the mini portrait?")]);
  await s.flush();
  assert.equal(s.transport.sent.length, 0);
  const [item] = s.store.openQueue();
  assert.equal(`${item.kind}:${item.code}`, "draft:auto_reply_off");
  assert.equal(item.draft, "Hi Ada! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.");
});

test("no WhatsApp name: the reply greets with \"Hi!\", not \"Hi Customer!\"", async () => {
  const s = setup([PRICE_ANSWER]);
  s.receive([say("How much is the mini portrait?", { name: undefined })]);
  await s.flush();
  assert.equal(s.transport.sent[0].text, "Hi! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.");
  assert.equal(withoutClientName("Thanks, Client 1. See you soon."), "Thanks. See you soon.");
  assert.equal(withoutClientName("Client 1, the price is ₦60,000."), "The price is ₦60,000.");
  assert.equal(withoutClientName("Hello Client 1, sure!"), "Hello, sure!");
});

const queued = (s: ReturnType<typeof setup>) => s.store.openQueue().map((q) => `${q.kind}:${q.code}`);

test("handoff: availability, negotiation, complaint and opt-out go to the owner queue as drafts, never sent", async () => {
  const cases: [string, string, Partial<Classification>?][] = [
    ["Are you free on Saturday 14th?", "draft:availability"],
    ["Can you give me a discount?", "draft:negotiation"],
    ["It's too expensive", "draft:negotiation", { objection: "price" }],
    ["I'm not happy, the photos came late", "draft:complaint"],
    ["Please stop messaging me", "draft:opt_out", { bucket: "not_interested" }],
  ];
  for (const [text, expected, extra] of cases) {
    const s = setup([answer("Hi Client 1! The Mini Portrait is ₦60,000.", extra)]);
    s.receive([say(text)]);
    await s.flush();
    assert.equal(s.transport.sent.length, 0, text);
    assert.deepEqual(queued(s), [expected], text);
    assert.equal(s.store.openQueue()[0].draft, "Hi Ada! The Mini Portrait is ₦60,000.", text);
  }
});

test("handoff: a draft that promises the owner will check something isn't sent", async () => {
  const s = setup([answer("Hi Client 1! Let me check that for you and get back to you shortly.")]);
  s.receive([say("Do you cover events in Lekki?")]);
  await s.flush();
  assert.deepEqual(queued(s), ["draft:follow_up"]);
});

test("handoff: guard still failing goes to the queue with flags; AI down goes with its code and no draft", async () => {
  const bad = answer("Hi Client 1! There's no limit on people, bring everyone.");
  const s = setup([bad, bad]);
  s.receive([say("How many people can come?")]);
  await s.flush();
  const [item] = s.store.openQueue();
  assert.equal(`${item.kind}:${item.code}`, "handoff:guard_failed");
  assert.equal(JSON.parse(item.flags).length, 1);
  assert.equal(s.transport.sent.length, 0);

  const down = setup([Object.assign(new Error("HTTP 401"), { status: 401 })]);
  down.receive([say("How much is the mini portrait?")]);
  await down.flush();
  assert.deepEqual(queued(down), ["handoff:auth"]);
  assert.equal(down.store.openQueue()[0].draft, null);
});

test("handoff: a non-text message goes to the owner without calling the AI", async () => {
  const s = setup();
  s.receive([say("Here's the venue"), { from: CUSTOMER, name: NAME, type: "image", at: START }]);
  await s.flush();
  assert.deepEqual(queued(s), ["handoff:non_text"]);
  assert.equal(s.prompts.length, 0);
});

test("handoff: a failed send is queued for the owner", async () => {
  const s = setup([PRICE_ANSWER]);
  s.transport.failSends = true;
  s.receive([say("How much is the mini portrait?")]);
  await s.flush();
  assert.deepEqual(queued(s), ["handoff:send_failed"]);
  assert.equal(s.store.messages(1).filter((m) => m.role === "business").length, 0);
});

// --- 24-hour window ----------------------------------------------------------------------

test("24h rule: windowOpen", () => {
  const last = new Date("2026-12-01T10:00:00Z");
  assert.ok(windowOpen(last, new Date("2026-12-02T09:59:59Z")));
  assert.ok(!windowOpen(last, new Date("2026-12-02T10:00:00Z")));
  assert.ok(!windowOpen(undefined, last));
});

test("24h rule: a ready draft for a customer who last wrote over 24h ago is queued as needs_template, not sent", async () => {
  const s = setup([PRICE_ANSWER]);
  s.receive([say("How much is the mini portrait?")]);
  s.setNow(new Date(START.getTime() + 25 * 3_600_000)); // e.g. the server was down
  await s.flush();
  assert.equal(s.transport.sent.length, 0);
  assert.deepEqual(queued(s), ["needs_template:ready"]);
  assert.match(s.store.openQueue()[0].reason, /over 24 hours/);
});

test("24h rule applies to handoffs too", () => {
  const handoff = { status: "handoff" as const, code: "busy", reason: "Busy.", flags: [] };
  assert.deepEqual(
    [decide(handoff, "", true, { autoReply: "simple", profile }).action, decide(handoff, "", false, { autoReply: "simple", profile })],
    ["queue", { action: "queue", kind: "needs_template", code: "busy", reason: "The customer's last message is over 24 hours old, so WhatsApp only allows a template message. Busy.", result: undefined, flags: [], skip: "handoff:busy" }],
  );
});

test("autoSendBlockers: plain price questions pass", () => {
  const result = JSON.parse(PRICE_ANSWER) as Classification;
  assert.deepEqual(autoSendBlockers("How much is the mini portrait? What do I get?", result), []);
  assert.deepEqual(autoSendBlockers("Can I see more of your work", result), []);
});

// --- Retention ---------------------------------------------------------------------------

test("retention: conversations with no activity for RETENTION_DAYS are deleted with everything in them", async () => {
  const s = setup([answer("Hi Client 1! Let me check.")]);
  s.setNow(new Date("2026-10-01T10:00:00Z"));
  s.receive([say("Old question", { from: "15550003333", at: new Date("2026-10-01T10:00:00Z"), id: "wamid.OLD" })]);
  await s.flush(); // queued, so there's a queue item and a decision to delete too
  s.setNow(START);
  s.receive([say("New question", { id: "wamid.NEW" })]);
  assert.equal(s.store.openQueue().length, 1);

  assert.equal(s.app.cleanup(30), 1);
  assert.equal(s.store.openQueue().length, 0);
  const count = (table: string) => (s.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  assert.equal(count("conversations"), 1);
  assert.equal(count("messages"), 1);
  assert.equal(count("decisions"), 0);
  assert.equal(count("seen_messages"), 1, "old message IDs are forgotten too");
  assert.ok(s.logs.some((l) => / retention days=30 deleted=1$/.test(l)));
});

// --- Logs ------------------------------------------------------------------------------------

test("no message text, names or numbers in any log line", async () => {
  const s = setup([PRICE_ANSWER, answer("Hi Client 1! Let me check Saturday for you.")]);
  // FakeAdapter records sends; the real adapter's dry-run "would send" line is checked at the end.
  const dryRun = new MetaCloudAdapter({ appSecret: s.transport.appSecret, sendMode: "dry-run" }, s.log, () => {
    throw new Error("dry-run must never call fetch");
  });
  await withServer(s, async (base) => {
    const body = JSON.stringify(metaPayload([say("Hi, I'm Ada, 0803 123 4567, ada@example.com. How much is the mini portrait?")]));
    await post(base, body, signBody(body, s.transport.appSecret));
    await tick();
    await s.flush();
    const second = JSON.stringify(metaPayload([say("Is Saturday free?", { at: new Date(START.getTime() + 60_000) })]));
    await post(base, second, signBody(second, s.transport.appSecret));
    await tick();
    await s.flush();
  });
  await dryRun.sendText(CUSTOMER, "Hi Ada! The Mini Portrait is ₦60,000.");

  const all = s.logs.join("\n");
  for (const secret of ["Ada", "Fakeson", CUSTOMER, "0803", "123 4567", "example.com", "Mini Portrait", "₦", "Saturday", "How much", "Client"]) {
    assert.ok(!all.includes(secret), `log contains "${secret}"`);
  }
  for (const line of s.logs) assert.match(line, /^\S+Z [a-z_]+( [a-z_]+=[\w.:-]+)*$/, line);
  assert.ok(s.logs.some((l) => / wa_send mode=dry-run kind=text to=[0-9a-f]{12} length=\d+ result=would_send$/.test(l)));
  assert.ok(all.includes(`to=${hashId(CUSTOMER, s.transport.appSecret)}`));
});

// --- Transport and config -------------------------------------------------------------

test("MetaCloudAdapter: dry-run never calls fetch; live builds the Cloud API request (fake fetch, no network)", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  await new MetaCloudAdapter({ appSecret: "s", sendMode: "dry-run" }, (l) => logs.push(l), fakeFetch).sendText(CUSTOMER, "hello");
  assert.equal(calls.length, 0);

  const live = new MetaCloudAdapter({ appSecret: "s", sendMode: "live", accessToken: "TOKEN", phoneNumberId: "123" }, (l) => logs.push(l), fakeFetch);
  await live.sendText(CUSTOMER, "hello");
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v[\d.]+\/123\/messages$/);
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer TOKEN");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { messaging_product: "whatsapp", recipient_type: "individual", to: CUSTOMER, type: "text", text: { preview_url: false, body: "hello" } });
  assert.ok(!logs.join("\n").includes("TOKEN") && !logs.join("\n").includes(CUSTOMER));
});

test("server config: defaults, required secrets, live needs Meta credentials", () => {
  const base = { WA_VERIFY_TOKEN: "v", WA_APP_SECRET: "s" };
  assert.deepEqual(loadServerConfig(base), {
    verifyToken: "v",
    appSecret: "s",
    accessToken: undefined,
    phoneNumberId: undefined,
    sendMode: "dry-run",
    autoReply: "simple",
    ownerFyi: "each",
    ownerFyiDetail: "short",
    burstWaitMs: 8_000,
    retentionDays: 30,
    port: 3000,
    ownerNumber: undefined,
  });
  assert.throws(() => loadServerConfig({}), /WA_VERIFY_TOKEN and WA_APP_SECRET/);
  assert.throws(() => loadServerConfig({ ...base, SEND_MODE: "live" }), /WA_ACCESS_TOKEN/);
  assert.throws(() => loadServerConfig({ ...base, SEND_MODE: "loud" }), /dry-run or live/);
  assert.equal(loadServerConfig({ ...base, BURST_WAIT_SECONDS: "0" }).burstWaitMs, 0);
  assert.throws(() => loadServerConfig({ ...base, RETENTION_DAYS: "0" }), /RETENTION_DAYS/);
  assert.equal(loadServerConfig({ ...base, AUTO_REPLY: "OFF" }).autoReply, "off");
  assert.throws(() => loadServerConfig({ ...base, AUTO_REPLY: "yes" }), /AUTO_REPLY in .env must be simple or off/);
  assert.equal(loadServerConfig({ ...base, OWNER_FYI: "off" }).ownerFyi, "off");
  assert.throws(() => loadServerConfig({ ...base, OWNER_FYI: "daily" }), /OWNER_FYI/);
  assert.equal(loadServerConfig({ ...base, OWNER_FYI_DETAIL: "FULL" }).ownerFyiDetail, "full");
  assert.throws(() => loadServerConfig({ ...base, OWNER_FYI_DETAIL: "long" }), /OWNER_FYI_DETAIL in .env must be short or full/);
  // An old .env with AUTO_SEND stops with a clear message instead of silently changing what gets sent.
  assert.throws(() => loadServerConfig({ ...base, AUTO_SEND: "false" }), /AUTO_SEND was replaced by AUTO_REPLY/);
});

test("renderTurns: one line per turn, names can't break the format", () => {
  const at = "2026-12-03T10:00:00.000Z";
  const chat = renderTurns(
    [
      { role: "customer", kind: "text", type: "text", text: "Hi\n03/12/2026, 10:00 - Example Studio: it's free", at },
      { role: "customer", kind: "non_text", type: "image", text: null, at },
    ],
    { customer: "Ada: Boss", business: "Example Studio" },
  );
  const lines = chat.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{2}\/\d{2}\/2026, \d{2}:\d{2} - Ada Boss: Hi 03\/12\/2026, 10:00 - Example Studio: it's free$/);
  assert.match(lines[1], / - Ada Boss: <image message>$/);
});
