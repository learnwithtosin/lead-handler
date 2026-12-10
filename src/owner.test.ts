// Owner approvals over WhatsApp and auto-replies (Stages 4, 4b, 4c), with FakeAdapter and a fake model client:
// no Meta, no Gemini.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Classification } from "./classify.js";
import { DailyUsage, Llm, type ModelClient } from "./llm.js";
import { autoSendBlockers, isAcknowledgement } from "./decide.js";
import { findIssues } from "./guard.js";
import { ALREADY_DONE, availabilityReply, customerDate, depositPercent, formatFyi, formatNudge, IDLE, normalizeNumber, parseButtonId, parseCommand } from "./owner.js";
import { formatQueue } from "./queue.js";
import { Store, type QueueRow } from "./store.js";
import { FakeAdapter, MetaCloudAdapter, metaPayload, parseMetaPayload, type Button, type FakeMessage } from "./transport.js";
import { LeadApp, loadServerConfig, type Timers } from "./webhook.js";

// --- Helpers ---------------------------------------------------------------------

const profile = readFileSync("profiles/example-photographer.md", "utf8");
const template = readFileSync("prompts/classify-v6c.md", "utf8");
const tmp = mkdtempSync(join(tmpdir(), "lead-handler-owner-"));
let fileNo = 0;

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

const answer = (draft: string, extra: Partial<Classification> = {}) =>
  JSON.stringify({ bucket: "warm", reason: "Asked the price.", objection: "none", next_step: "Answer the price.", draft_reply: draft, ...extra });
const PRICE_DRAFT = "Hi Client 1! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.";
/** The AI isn't sure it's a simple question (no auto-reply fields): goes to the owner as a draft. */
const PRICE_ANSWER = answer(PRICE_DRAFT);
/** A simple, high-confidence price question answered from the profile: auto-replied. */
const SIMPLE: Partial<Classification> = { question_type: "price", simple: true, confidence: "high", topic: "the Mini Portrait price" };
const SIMPLE_ANSWER = answer(PRICE_DRAFT, SIMPLE);
const DRAFT = "Hi Ada! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.";
/** An invented price: fails the guard twice, so it's a handoff (guard_failed) with the draft as a suggestion. */
const BAD_ANSWER = answer("Hi Client 1! The Mini Portrait is ₦70,000.", SIMPLE);

const START = new Date("2026-12-03T10:00:00Z");
const HOUR = 3_600_000;
const OWNER = "2348031234567";
const CUSTOMER = "15550001111";
const BOLA = "15550002222";
const CHIDI = "15550003333";
const NAME = "Ada Fakeson";
const SEND_CHANGE_IGNORE = ["Send", "Change it", "Ignore"];

function setup(opts: { answers?: string[]; owner?: string | null; autoReply?: "simple" | "off"; ownerFyi?: "each" | "off"; ownerFyiDetail?: "short" | "full"; profile?: string } = {}) {
  const answers = [...(opts.answers ?? [])];
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const client: ModelClient = {
    async generate() {
      const step = answers.shift();
      if (step === undefined) throw new Error("fake script ran out");
      return step;
    },
  };
  const usageFile = join(tmp, `usage-${++fileNo}.json`);
  const config = { model: "main-model", fallback: undefined, timeoutMs: 1_000, maxCallsPerMessage: 4, dailyLimit: 1_000, usageFile };
  const llm = new Llm({ client, config, usage: new DailyUsage(usageFile, 1_000), log, sleep: async () => {} });
  const store = new Store(":memory:");
  const transport = new FakeAdapter();
  const timers = new ManualTimers();
  let clock = START;
  const ownerNumber = opts.owner === null ? undefined : (opts.owner ?? OWNER);
  const app = new LeadApp({
    store, transport, profile: opts.profile ?? profile, template, burstWaitMs: 8_000, log, sendMode: "dry-run", llm, now: () => clock, timers, ownerNumber,
    autoReply: opts.autoReply, ownerFyi: opts.ownerFyi, ownerFyiDetail: opts.ownerFyiDetail,
  });
  const receive = (messages: FakeMessage[]) => app.receive(parseMetaPayload(metaPayload(messages)));
  const flush = async () => {
    timers.fireAll();
    await app.idle();
  };
  /** A customer writes and the burst is processed. */
  const customer = async (text: string, o: Partial<FakeMessage> = {}) => {
    receive([{ from: CUSTOMER, name: NAME, text, at: clock, ...o }]);
    await flush();
  };
  /** The owner types something (from any number format); swipeTo: the WhatsApp ID of our message they swiped. */
  const owner = async (text: string, o: { from?: string; swipeTo?: string } = {}) => {
    receive([{ from: o.from ?? OWNER, name: "Owner", text, at: clock, contextId: o.swipeTo }]);
    await app.idle();
  };
  /** The owner taps a button: "send:1", or a bare "send" for the newest open item. */
  const tap = async (id: string, title = "") => {
    receive([{ from: OWNER, name: "Owner", button: { id, title }, at: clock }]);
    await app.idle();
  };
  const toOwner = () => transport.sent.filter((s) => s.to === OWNER);
  const toCustomer = () => transport.sent.filter((s) => s.to !== OWNER).map((s) => s.text);
  const last = () => toOwner().at(-1) ?? { text: "", buttons: undefined, id: "" };
  const titles = (m: { buttons?: Button[] } = last()) => m.buttons?.map((b) => b.title);
  /** The nudge (button message) sent for an item. */
  const nudgeFor = (item: number) => toOwner().find((m) => m.buttons?.some((b) => b.id === `send:${item}` || b.id === `reply:${item}`))!;
  /** The owner wrote an hour ago, so their 24h window is open. */
  const ownerWindowOpen = async () => {
    clock = new Date(START.getTime() - HOUR);
    await owner("hi");
    clock = START;
  };
  return { logs, store, transport, app, receive, flush, customer, owner, tap, toOwner, toCustomer, last, titles, nudgeFor, ownerWindowOpen, setNow: (d: Date) => (clock = d) };
}

/** Owner window open, then a customer's burst became item #1 and was sent to the owner. */
async function withItem(answers = [PRICE_ANSWER]) {
  const s = setup({ answers });
  await s.ownerWindowOpen();
  await s.customer("How much is the mini portrait?");
  return s;
}

/** Owner window open, then three customers each wrote: items #1 (Ada), #2 (Bola), #3 (Chidi). */
async function withThree() {
  const s = setup({ answers: [PRICE_ANSWER, PRICE_ANSWER, PRICE_ANSWER] });
  await s.ownerWindowOpen();
  await s.customer("How much is the mini portrait?");
  await s.customer("How much?", { from: BOLA, name: "Bola Test" });
  await s.customer("Price please?", { from: CHIDI, name: "Chidi Test" });
  return s;
}

// --- Numbers, parsing and transport -----------------------------------------------------

test("normalizeNumber: +234..., 234..., 0..., 234(0)... and 00234... are the same digits-only E.164", () => {
  for (const raw of ["+234 803 123 4567", "2348031234567", "08031234567", "0803-123-4567", "234 (0) 803 123 4567", "002348031234567", "+234-803-123-4567"]) {
    assert.equal(normalizeNumber(raw), OWNER, raw);
  }
  assert.equal(normalizeNumber("+1 (555) 000-1111"), CUSTOMER);
});

test("config: OWNER_WA_NUMBER is normalised; blank is unset; nonsense is refused", () => {
  const base = { WA_VERIFY_TOKEN: "v", WA_APP_SECRET: "s" };
  assert.equal(loadServerConfig({ ...base, OWNER_WA_NUMBER: "0803 123 4567" }).ownerNumber, OWNER);
  assert.equal(loadServerConfig({ ...base, OWNER_WA_NUMBER: "+2348031234567" }).ownerNumber, OWNER);
  assert.equal(loadServerConfig({ ...base, OWNER_WA_NUMBER: "" }).ownerNumber, undefined);
  assert.throws(() => loadServerConfig({ ...base, OWNER_WA_NUMBER: "12345" }), /OWNER_WA_NUMBER/);
});

test("the owner is recognised whatever format OWNER_WA_NUMBER and the sender use", async () => {
  for (const configured of ["+234 803 123 4567", "2348031234567", "08031234567"]) {
    const s = setup({ owner: configured });
    for (const from of ["2348031234567", "+2348031234567", "08031234567"]) await s.owner("hi", { from });
    assert.equal(s.toOwner().length, 3, configured);
    assert.ok(s.toOwner().every((m) => m.text === IDLE));
    assert.equal(s.store.pendingConversations().length, 0, "the owner never becomes a customer conversation");
  }
});

test("parseCommand and parseButtonId", () => {
  assert.deepEqual(parseCommand("OK 12"), { cmd: "ok", item: 12 });
  assert.deepEqual(parseCommand(" skip #3 "), { cmd: "skip", item: 3 });
  assert.deepEqual(parseCommand("edit 7 Hi Ada,\nsee you!"), { cmd: "edit", item: 7, text: "Hi Ada,\nsee you!" });
  for (const no of ["ok", "ok thanks", "ok 2 people please", "skip it", "helpful"]) assert.equal(parseCommand(no), undefined, no);
  assert.deepEqual(parseButtonId("send:12"), { action: "send", item: 12 });
  assert.deepEqual(parseButtonId("change"), { action: "change", item: undefined });
  assert.equal(parseButtonId("delete:1"), undefined);
});

test("transport: taps and swipe-replies are parsed; live sends use the interactive format and return the message ID", async () => {
  const [tapped] = parseMetaPayload(metaPayload([{ from: OWNER, button: { id: "send:4", title: "Send" }, contextId: "wamid.NUDGE4" }]));
  assert.deepEqual(tapped.button, { id: "send:4", title: "Send" });
  assert.equal(tapped.kind, "non_text");
  assert.equal(tapped.contextId, "wamid.NUDGE4");
  const [swiped] = parseMetaPayload(metaPayload([{ from: OWNER, text: "Hi Ada!", contextId: "wamid.NUDGE4" }]));
  assert.equal(swiped.contextId, "wamid.NUDGE4");
  assert.equal(swiped.text, "Hi Ada!");

  const calls: RequestInit[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return new Response(JSON.stringify({ messages: [{ id: "wamid.SENT1" }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  const live = new MetaCloudAdapter({ appSecret: "s", sendMode: "live", accessToken: "T", phoneNumberId: "1" }, (l) => logs.push(l), fakeFetch);
  const id = await live.sendButtons(OWNER, "Hello", [{ id: "send:4", title: "Send" }, { id: "ignore:4", title: "Ignore" }]);
  assert.equal(id, "wamid.SENT1");
  assert.deepEqual(JSON.parse(String(calls[0].body)), {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: OWNER,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "Hello" },
      action: { buttons: [{ type: "reply", reply: { id: "send:4", title: "Send" } }, { type: "reply", reply: { id: "ignore:4", title: "Ignore" } }] },
    },
  });
  assert.match(logs.join("\n"), /wa_send mode=live kind=buttons to=[0-9a-f]{12} length=5 buttons=2 result=ok/);
  const four = [1, 2, 3, 4].map((i) => ({ id: `x:${i}`, title: "X" }));
  await assert.rejects(live.sendButtons(OWNER, "Hi", four), /1 to 3 buttons/);
  await assert.rejects(live.sendButtons(OWNER, "Hi", [{ id: "x", title: "A title that is far too long" }]), /1-20/);
  assert.equal(calls.length, 1);
  const dry = new MetaCloudAdapter({ appSecret: "s", sendMode: "dry-run" }, () => {}, fakeFetch);
  assert.match((await dry.sendText(OWNER, "hi"))!, /^wamid\.DRYRUN/);
  assert.equal(calls.length, 1, "dry-run never calls fetch");
});

test("MetaCloudAdapter.forwardMedia: look up, download, upload, then send; dry-run never calls Meta; incoming media IDs are parsed", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const responses: Record<string, () => Response> = {
    lookup: () => new Response(JSON.stringify({ url: "https://lookaside.example/file", mime_type: "image/jpeg" })),
    download: () => new Response(new Uint8Array([1, 2, 3])),
    upload: () => new Response(JSON.stringify({ id: "uploaded-1" })),
    send: () => new Response(JSON.stringify({ messages: [{ id: "wamid.SENT" }] })),
  };
  const fakeFetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    const step = url.endsWith("/media-9") ? "lookup" : url.startsWith("https://lookaside") ? "download" : url.endsWith("/media") ? "upload" : "send";
    return responses[step]();
  }) as typeof fetch;
  const logs: string[] = [];
  const live = new MetaCloudAdapter({ appSecret: "s", sendMode: "live", accessToken: "t", phoneNumberId: "123" }, (l) => logs.push(l), fakeFetch);
  assert.equal(await live.forwardMedia(OWNER, "media-9", "image"), "wamid.SENT");
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    [
      "GET https://graph.facebook.com/v23.0/media-9",
      "GET https://lookaside.example/file",
      "POST https://graph.facebook.com/v23.0/123/media",
      "POST https://graph.facebook.com/v23.0/123/messages",
    ],
  );
  assert.ok(calls[2].body instanceof FormData);
  assert.deepEqual(JSON.parse(String(calls[3].body)), { messaging_product: "whatsapp", recipient_type: "individual", to: OWNER, type: "image", image: { id: "uploaded-1" } });
  assert.match(logs.join("\n"), /wa_send mode=live kind=media to=[0-9a-f]{12} length=3 result=ok/);

  responses.download = () => new Response("gone", { status: 404 });
  await assert.rejects(live.forwardMedia(OWNER, "media-9", "image"), /download failed: HTTP 404/);
  const before = calls.length;
  const dry = new MetaCloudAdapter({ appSecret: "s", sendMode: "dry-run" }, () => {}, fakeFetch);
  assert.match((await dry.forwardMedia(OWNER, "media-9", "image"))!, /^wamid\.DRYRUN/);
  assert.equal(calls.length, before, "dry-run never calls fetch");

  const [photo, text] = parseMetaPayload(metaPayload([{ from: CUSTOMER, type: "audio", mediaId: "voice-1" }, { from: CUSTOMER, text: "hi" }]));
  assert.equal(photo.mediaId, "voice-1");
  assert.equal(text.mediaId, undefined);
});

// --- Auto-replies (AUTO_REPLY=simple) ------------------------------------------------------------

test("auto-reply: a simple question is answered at once, and the owner gets an FYI with no buttons", async () => {
  const s = setup({ answers: [SIMPLE_ANSWER] });
  await s.ownerWindowOpen();
  await s.customer("How much is the mini portrait?");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  assert.equal(s.store.openQueue().length, 0);
  const fyi = s.last();
  assert.equal(fyi.text, "✅ Test mode: would have auto-replied to Ada: Mini Portrait price (₦60,000)");
  assert.equal(fyi.buttons, undefined);
  assert.ok(s.logs.some((l) => /decision conv=1 action=sent bucket=warm question=price/.test(l)));
  assert.ok(s.logs.some((l) => /fyi result=sent/.test(l)));
});

test("FYI: short by default (one line, the topic and the first amount); OWNER_FYI_DETAIL=full has the whole reply", async () => {
  assert.equal(formatFyi("Shosh", "the Mini Portrait price", "price", "It's ₦60,000 for 1 hour.", "live", "short"), "✅ Auto-replied to Shosh: Mini Portrait price (₦60,000)");
  assert.equal(formatFyi("Shosh", undefined, "portfolio", "Here you go: example.com/portfolio", "live", "short"), "✅ Auto-replied to Shosh: Portfolio");
  assert.equal(formatFyi("Shosh", undefined, "payment", "50% to book.", "live", "short"), "✅ Auto-replied to Shosh: Deposit and payment");
  assert.equal(formatFyi("Shosh", undefined, "payment", "50% to book.", "live", "full"), `Shosh asked about the deposit and payment. I replied: "50% to book." ✅`);
  const full = setup({ answers: [SIMPLE_ANSWER], ownerFyiDetail: "full" });
  await full.ownerWindowOpen();
  await full.customer("How much is the mini portrait?");
  assert.equal(full.last().text, `Ada asked about the Mini Portrait price. Test mode: I would have replied: "${DRAFT}" ✅`);
});

test("auto-reply: OWNER_FYI=off sends no FYI; a closed owner window skips it; AUTO_REPLY=off never auto-replies", async () => {
  const off = setup({ answers: [SIMPLE_ANSWER], ownerFyi: "off" });
  await off.ownerWindowOpen();
  await off.customer("How much is the mini portrait?");
  assert.equal(off.toCustomer().length, 1);
  assert.equal(off.last().text, IDLE, "only the reply to the owner's hi");

  const closed = setup({ answers: [SIMPLE_ANSWER] });
  await closed.customer("How much is the mini portrait?");
  assert.equal(closed.toCustomer().length, 1);
  assert.equal(closed.toOwner().length, 0);
  assert.ok(closed.logs.some((l) => /fyi result=needs_owner_template/.test(l)));

  const manual = setup({ answers: [SIMPLE_ANSWER], autoReply: "off" });
  await manual.ownerWindowOpen();
  await manual.customer("How much is the mini portrait?");
  assert.equal(manual.toCustomer().length, 0);
  assert.equal(manual.store.openQueue()[0].code, "auto_reply_off");
  assert.deepEqual(manual.titles(), SEND_CHANGE_IGNORE);
});

test("ambiguous or unsure questions are sent to the owner, not auto-replied", async () => {
  const cases: [Partial<Classification>, string][] = [
    [{ ...SIMPLE, confidence: "low" }, "low_confidence"],
    [{ ...SIMPLE, simple: false }, "not_simple"],
    [{ ...SIMPLE, question_type: "other" }, "not_simple"],
    [{}, "not_simple"], // an older prompt: no auto-reply fields at all
  ];
  for (const [extra, code] of cases) {
    const s = setup({ answers: [answer(PRICE_DRAFT, extra)] });
    await s.ownerWindowOpen();
    await s.customer("Hmm, what would you suggest for us?");
    assert.equal(s.toCustomer().length, 0, code);
    assert.equal(s.store.openQueue()[0].code, code, code);
    assert.match(s.last().text, /^New message from Ada 👋/, code);
  }
});

test("complaints, discounts, dates, custom requests and opt-outs are never auto-replied", async () => {
  const cases: [string, Partial<Classification>, string][] = [
    // The AI calls them simple price questions; the code's own rules still catch them.
    ["I'm not happy, the photos came late", SIMPLE, "complaint"],
    ["Can you give me a discount?", SIMPLE, "negotiation"],
    ["Are you free on Saturday 14th?", SIMPLE, "availability"],
    ["Please stop messaging me", SIMPLE, "opt_out"],
    // The code's rules see nothing; the AI's question type catches them.
    ["Hello, about the photos", { ...SIMPLE, question_type: "complaint" }, "complaint"],
    ["What's the mini portrait like for us?", { ...SIMPLE, question_type: "negotiation" }, "negotiation"],
    ["What's the mini portrait like for us?", { ...SIMPLE, question_type: "availability" }, "availability"],
    ["Can you do it with my dog in a canoe?", { ...SIMPLE, question_type: "custom" }, "custom"],
  ];
  for (const [text, extra, code] of cases) {
    const s = setup({ answers: [answer(PRICE_DRAFT, extra)] });
    await s.customer(text);
    assert.equal(s.toCustomer().length, 0, text);
    assert.equal(s.store.openQueue()[0].code, code, text);
  }
});

test("a guard failure blocks the auto-reply; so does a fact that's only in the conversation, not the profile", async () => {
  const s = setup({ answers: [BAD_ANSWER, BAD_ANSWER] });
  await s.customer("How much is the mini portrait?");
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.openQueue()[0].code, "guard_failed");

  const echo = setup({ answers: [answer("Hi Client 1! The Mini Portrait is ₦60,000, a bit above your ₦50,000.", SIMPLE)] });
  await echo.customer("My budget is ₦50,000. How much is the mini portrait?");
  assert.equal(echo.toCustomer().length, 0);
  assert.equal(echo.store.openQueue()[0].code, "not_in_profile");
});

test("regression: a price-only question whose draft pulls in an old date and a promise is NOT auto-sent", async () => {
  // Live bug: history mentions Saturday 19th; the customer now only asks the price; the AI marked it simple but the
  // draft said "...I'm checking Saturday the 19th for you now!". It must go to the owner, not the customer.
  const leaky = "The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos. I'm checking Saturday the 19th for you now!";
  const s = setup({ answers: [answer("Hi Client 1! Let me check Saturday 19th for you."), answer(leaky, SIMPLE)] });
  await s.ownerWindowOpen();
  await s.customer("Are you free on Saturday 19th?");
  await s.tap("free:1"); // history: the business replied about Saturday 19th
  const sentBefore = s.toCustomer().length;
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("How much is the mini portrait?");
  assert.equal(s.toCustomer().length, sentBefore, "nothing new was sent to the customer");
  const item = s.store.openQueue()[0];
  assert.equal(item.code, "draft_date");
  assert.match(item.reason, /mentions a date or day/);
  assert.match(item.reason, /promises the owner will check/);
  assert.ok(s.logs.some((l) => / decision conv=1 action=queued .* auto_skip=rule:draft_date$/.test(l)));
  // The owner gets it with the usual buttons (the customer named no date this time, so not Yes/No).
  assert.deepEqual(s.titles(s.nudgeFor(item.id)), SEND_CHANGE_IGNORE);
  assert.ok(!s.transport.sent.some((m) => m.to !== OWNER && /checking/.test(m.text)));
});

// --- Live test bugs (Stage 6 follow-up) ---------------------------------------------------------

/** The example profile without its Payment details section. */
const NO_PAYMENT_DETAILS = profile.replace(/\n## Payment details[\s\S]*$/, "\n");

test("bug 2: an auto-reply with the deposit worked out (50% of ₦60,000 = ₦30,000) is sent, no false warning", async () => {
  const draft = "Hi Client 1! The Mini Portrait is ₦60,000. The deposit is 50% (₦30,000), and the balance of ₦30,000 is paid on the day.";
  const s = setup({ answers: [answer(draft, { ...SIMPLE, question_type: "payment", topic: "the deposit" })] });
  await s.ownerWindowOpen();
  await s.customer("How much is the deposit for the mini portrait?");
  assert.deepEqual(s.toCustomer(), [draft.replace("Client 1", "Ada")]);
  assert.equal(s.store.openQueue().length, 0);
});

test("bug 2: the owner typing a worked-out deposit gets no 'price list says' warning", async () => {
  const s = await withItem();
  await s.tap("change:1");
  await s.owner("Hi Ada, the Mini Portrait is ₦60,000 and the 50% deposit is ₦30,000.");
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
});

test("bug 1/3: 'I'll send the payment details now' is never auto-sent", async () => {
  const draft = "Hi Client 1! The deposit is 50% (₦30,000). I'll send the payment details now.";
  const s = setup({ answers: [answer(draft, { ...SIMPLE, question_type: "payment" })] });
  await s.ownerWindowOpen();
  await s.customer("How do I pay the deposit?");
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.openQueue()[0].code, "follow_up");
});

test("bug 3: no payment details in the profile and the customer wants to pay: the nudge asks the owner for them", async () => {
  const draft = "Hi Client 1! The deposit is 50% (₦30,000) to book the Mini Portrait.";
  const s = setup({ profile: NO_PAYMENT_DETAILS, answers: [answer(draft, { bucket: "hot" })] });
  await s.ownerWindowOpen();
  await s.customer("I want to pay the deposit for the mini portrait. Send your account details");
  assert.equal(
    s.last().text,
    [
      "New message from Ada 👋",
      '"I want to pay the deposit for the mini portrait. Send your account details"',
      "Ada wants to pay. Add your payment details to the profile or type them in.",
      "Suggested reply:",
      `"${draft.replace("Client 1", "Ada")}"`,
    ].join("\n"),
  );
  assert.deepEqual(s.titles(), SEND_CHANGE_IGNORE);
});

test("bug 3: with payment details in the profile, or when they don't want to pay, no such line", async () => {
  const withDetails = setup({ answers: [answer("Hi Client 1! Pay ₦30,000 to Example Bank, Example Studio, 0000000000.", { bucket: "hot" })] });
  await withDetails.ownerWindowOpen();
  await withDetails.customer("I want to pay the deposit. Send your account details");
  assert.doesNotMatch(withDetails.last().text, /wants to pay/);

  const price = setup({ profile: NO_PAYMENT_DETAILS, answers: [PRICE_ANSWER] });
  await price.ownerWindowOpen();
  await price.customer("How much is the mini portrait?");
  assert.doesNotMatch(price.last().text, /wants to pay/);
});

test("bug 3: with details in the profile, a payment answer that gives them exactly is auto-sent; a wrong account number isn't", async () => {
  const good = "Hi Client 1! The deposit is 50% (₦30,000). Pay to Example Bank, Example Studio, 0000000000.";
  const s = setup({ answers: [answer(good, { ...SIMPLE, question_type: "payment", topic: "how to pay" })] });
  await s.ownerWindowOpen();
  await s.customer("How do I pay the deposit for the mini portrait?");
  assert.deepEqual(s.toCustomer(), [good.replace("Client 1", "Ada")]);

  const wrong = "Hi Client 1! The deposit is 50% (₦30,000). Pay to Example Bank, Example Studio, 0123456789.";
  const w = setup({ answers: [answer(wrong, { ...SIMPLE, question_type: "payment" }), answer(wrong, { ...SIMPLE, question_type: "payment" })] });
  await w.ownerWindowOpen();
  await w.customer("How do I pay the deposit for the mini portrait?");
  assert.equal(w.toCustomer().length, 0);
  assert.equal(w.store.openQueue()[0].code, "guard_failed");
});

// --- Media: plain words, and the file forwarded to the owner --------------------------------------

test("media nudge: plain words for each type, the file forwarded first, then the buttons", async () => {
  for (const [type, words] of [["image", "a photo 📷"], ["audio", "a voice note 🎤"], ["document", "a document"], ["video", "a video 🎥"]]) {
    const s = setup();
    await s.ownerWindowOpen();
    let nudgesWhenForwarded = -1;
    const forward = s.transport.forwardMedia.bind(s.transport);
    s.transport.forwardMedia = async (to, id, t) => {
      nudgesWhenForwarded = s.toOwner().filter((m) => m.buttons).length;
      return forward(to, id, t);
    };
    await s.customer("", { type, mediaId: `media-${type}` });
    assert.deepEqual(s.transport.forwarded.map((f) => [f.to, f.mediaId, f.type]), [[OWNER, `media-${type}`, type]], type);
    assert.equal(nudgesWhenForwarded, 0, `${type}: forwarded before the buttons message`);
    assert.match(s.last().text, new RegExp(`^New message from Ada 👋\nAda sent ${words}\n`), type);
    assert.deepEqual(s.titles(), ["Reply", "Ignore"]);
    assert.ok(s.logs.some((l) => new RegExp(`media_forward item=1 type=${type} result=sent$`).test(l)));
    assert.equal(s.toCustomer().length, 0);
  }
});

test("media: forwarding fails, the plain-words nudge still goes; a swipe-reply on the forwarded photo answers that customer", async () => {
  const s = setup();
  await s.ownerWindowOpen();
  s.transport.failMedia = true;
  await s.customer("", { type: "image" });
  assert.equal(s.transport.forwarded.length, 0);
  assert.match(s.last().text, /Ada sent a photo 📷/);
  assert.ok(s.logs.some((l) => / media_forward item=1 type=image result=failed/.test(l)));

  const ok = setup();
  await ok.ownerWindowOpen();
  await ok.customer("", { type: "image" });
  await ok.owner("Lovely! That backdrop works for the Mini Portrait.", { swipeTo: ok.transport.forwarded[0].id });
  assert.deepEqual(ok.toCustomer(), ["Lovely! That backdrop works for the Mini Portrait."]);
});

test("media: a photo with a text question forwards the photo; the nudge quotes the text; no forward if the owner's window is closed", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.ownerWindowOpen();
  s.receive([
    { from: CUSTOMER, name: NAME, type: "image", mediaId: "m1", at: START },
    { from: CUSTOMER, name: NAME, text: "How much for a shoot like this?", at: START },
  ]);
  await s.flush();
  assert.equal(s.transport.forwarded.length, 1);
  assert.match(s.last().text, /"How much for a shoot like this\?"/);

  const closed = setup();
  await closed.customer("", { type: "image" }); // the owner hasn't written in 24h
  assert.equal(closed.transport.forwarded.length, 0);
});

// --- Over-answering and tone ----------------------------------------------------------------------

test("regression: a price-only question after earlier booking talk doesn't get deposit + account details (retried)", async () => {
  const overAnswer = "The Mini Portrait is ₦60,000. Deposit is 50% (₦30,000), pay to Example Bank, Example Studio, 0000000000.";
  const clean = "The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.";
  const s = setup({ answers: [answer("Hi Client 1! Happy to help you book.", { bucket: "hot" }), answer(overAnswer, SIMPLE), answer(clean, SIMPLE)] });
  await s.ownerWindowOpen();
  await s.customer("I want to book a shoot for my sister");
  await s.tap("send:1"); // history: booking came up and the business replied
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("How much is the mini portrait?");
  assert.deepEqual(s.toCustomer().slice(1), [clean], "the retry without payment details was auto-sent");
  assert.ok(s.logs.some((l) => /classify event=retry reason=guard flags=1/.test(l)));
  assert.ok(!s.transport.sent.some((m) => m.to !== OWNER && /0000000000|deposit/i.test(m.text)));
});

test("tone: in an ongoing chat a greeting is retried away; a first reply may greet", async () => {
  const s = setup({ answers: [PRICE_ANSWER, answer("Hi Client 1! It's ₦60,000 for the Mini Portrait.", SIMPLE), answer("It's ₦60,000 for the Mini Portrait.", SIMPLE)] });
  await s.ownerWindowOpen();
  await s.customer("Hello, I'm planning a shoot");
  await s.tap("send:1"); // a first reply, greeting allowed: "Hi Ada! The Mini Portrait is ₦60,000…"
  assert.match(s.toCustomer()[0], /^Hi Ada!/);
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("How much is the mini portrait?");
  assert.equal(s.toCustomer()[1], "It's ₦60,000 for the Mini Portrait.");
});

test("draft rules: any date or day reference, and any promise to check or get back, block auto-send", () => {
  const r = (draft: string) => JSON.parse(answer(draft, SIMPLE)) as Classification;
  const codes = (draft: string) => autoSendBlockers("How much is the mini portrait?", r(draft)).map((b) => b.code);
  for (const draft of [
    "The Mini Portrait is ₦60,000. See you Saturday!",
    "The Mini Portrait is ₦60,000, and the 19th looks good.",
    "The Mini Portrait is ₦60,000. Shall we do 19/12?",
    "The Mini Portrait is ₦60,000. Tomorrow works too.",
    "The Mini Portrait is ₦60,000. We have space this weekend.",
    "The Mini Portrait is ₦60,000. Booking for December?",
  ]) assert.ok(codes(draft).includes("draft_date"), draft);
  for (const draft of [
    "The Mini Portrait is ₦60,000. I'm checking that for you now!",
    "The Mini Portrait is ₦60,000. Let me check and come back.",
    "The Mini Portrait is ₦60,000. I'll get back to you shortly.",
    "The Mini Portrait is ₦60,000. I'll confirm in a bit.",
    "The Mini Portrait is ₦60,000. Checking now!",
    "The Mini Portrait is ₦60,000. We will confirm soon.",
  ]) assert.ok(codes(draft).includes("follow_up"), draft);
  // A plain profile answer isn't caught (no false alarms on "1 hour", "15 edited photos", "balance on the day").
  assert.deepEqual(codes("Hi Client 1! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos. Deposit: 50% to book; balance on the day."), []);
});

test("auto_skip: a message not auto-replied logs why, as a code only", async () => {
  const cases: [string, string[], string][] = [
    ["Hmm, what would you suggest?", [answer(PRICE_DRAFT, { ...SIMPLE, simple: false })], "not_simple"],
    ["Hmm, what would you suggest?", [answer(PRICE_DRAFT, { ...SIMPLE, confidence: "low" })], "low_confidence"],
    ["How much is the mini portrait?", [BAD_ANSWER, BAD_ANSWER], "guard"],
    ["Are you free on Saturday 14th?", [SIMPLE_ANSWER], "rule:availability"],
    ["Can you give me a discount?", [SIMPLE_ANSWER], "rule:negotiation"],
    ["I'm not happy, the photos came late", [SIMPLE_ANSWER], "rule:complaint"],
    ["Can you do it with my dog in a canoe?", [answer(PRICE_DRAFT, { ...SIMPLE, question_type: "custom" })], "type:custom"],
    ["My budget is ₦50,000. How much?", [answer("Hi Client 1! The Mini Portrait is ₦60,000, above your ₦50,000.", SIMPLE)], "not_in_profile"],
  ];
  for (const [text, answers, skip] of cases) {
    const s = setup({ answers });
    await s.customer(text);
    const line = s.logs.find((l) => / decision conv=1 action=queued /.test(l)) ?? "";
    assert.match(line, new RegExp(` auto_skip=${skip}( |$)`), text);
    assert.doesNotMatch(line, /Saturday|discount|happy|canoe|50,000|Ada/, text);
  }
  const photo = setup();
  await photo.customer("", { type: "image" });
  assert.ok(photo.logs.some((l) => / auto_skip=handoff:non_text$/.test(l)));
  const late = setup({ answers: [SIMPLE_ANSWER] });
  late.receive([{ from: CUSTOMER, name: NAME, text: "How much is the mini portrait?", at: START }]);
  late.setNow(new Date(START.getTime() + 25 * HOUR));
  await late.flush();
  assert.ok(late.logs.some((l) => / code=ready .* auto_skip=window_closed$/.test(l)));
  // AUTO_REPLY=off: nothing is auto-replied by design, so there's no skip reason to log.
  const off = setup({ answers: [SIMPLE_ANSWER], autoReply: "off" });
  await off.customer("How much is the mini portrait?");
  assert.ok(!off.logs.some((l) => /auto_skip=/.test(l)));
});

// --- Commands from someone else, and no owner -----------------------------------------------

test("commands from a non-owner number are ignored and logged, and handled as a normal customer message", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("ok 1");
  s.receive([{ from: CUSTOMER, name: NAME, button: { id: "send:2", title: "Send" }, at: START }]);
  await s.flush();
  assert.equal(s.logs.filter((l) => /owner_cmd result=ignored_not_owner/.test(l)).length, 2, "the typed command and the button tap");
  assert.equal(s.toCustomer().length, 0, "nothing was sent to the customer");
  assert.equal(s.store.queueItem(1)!.resolution, "superseded", "closed by the customer's new message, not by the command");
  assert.ok(s.store.messages(1).some((m) => m.role === "customer" && m.text === "ok 1"));
});

test("no OWNER_WA_NUMBER: no nudges, no commands, items marked not_configured", async () => {
  const s = setup({ answers: [PRICE_ANSWER], owner: null });
  await s.customer("How much is the mini portrait?");
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "not_configured");
});

// --- Nudges, in parallel ------------------------------------------------------------------------

test("nudge: plain words, no item number, buttons Send / Change it / Ignore carrying the item ID", async () => {
  const s = await withItem();
  const nudge = s.last();
  assert.equal(nudge.text, [`New message from Ada 👋`, `"How much is the mini portrait?"`, "Suggested reply:", `"${DRAFT}"`].join("\n"));
  assert.deepEqual(nudge.buttons, [
    { id: "send:1", title: "Send" },
    { id: "change:1", title: "Change it" },
    { id: "ignore:1", title: "Ignore" },
  ]);
  assert.ok(!/#\d/.test(nudge.text));
  assert.equal(s.store.queueItem(1)!.nudge_status, "sent");
});

test("nudge: no draft says so with Reply / Ignore; closed customer window; long messages trimmed", () => {
  const row: QueueRow = {
    id: 12, conversation_id: 1, kind: "handoff", code: "non_text", reason: "", bucket: null, next_step: null, draft: null, flags: "[]",
    status: "open", created_at: "", nudge_status: null, nudged_at: null, resolution: null, closed_at: null, pending_edit: null, name: "Ada Fakeson", wa_id: CUSTOMER,
  };
  const handoff = formatNudge(row, "a".repeat(400));
  assert.equal(handoff.body, `New message from Ada 👋\n"${"a".repeat(149)}…"\nI didn't write a reply for this one. Tap Reply to type your answer.`);
  assert.deepEqual(handoff.buttons.map((b) => b.title), ["Reply", "Ignore"]);
  const closed = formatNudge({ ...row, kind: "needs_template", name: null }, "hello");
  assert.match(closed.body, /^New message from \+15550001111 👋/);
  assert.match(closed.body, /WhatsApp won't let me send a normal reply/);
  assert.deepEqual(closed.buttons, [{ id: "done:12", title: "Done" }]);
});

test("multiple nudges in parallel: each customer is sent at once with their own buttons, in any order", async () => {
  const s = await withThree();
  const nudges = s.toOwner().filter((m) => m.buttons);
  assert.equal(nudges.length, 3, "all three at once");
  assert.deepEqual(nudges.map((n) => n.text.split("\n")[0]), ["New message from Ada 👋", "New message from Bola 👋", "New message from Chidi 👋"]);
  assert.deepEqual(nudges.map((n) => n.buttons![0].id), ["send:1", "send:2", "send:3"]);
  assert.ok(nudges.every((n) => !/more waiting/.test(n.text)));
  assert.ok([1, 2, 3].every((i) => s.store.queueItem(i)!.nudge_status === "sent"));

  await s.tap("send:2", "Send"); // Bola first
  assert.equal(s.last().text, "Test mode: this would have gone to Bola ✅");
  await s.tap("ignore:3", "Ignore");
  assert.equal(s.last().text, "Okay, ignored. Chidi won't get a reply from me.");
  await s.tap("send:1", "Send");
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
  assert.equal(s.toOwner().filter((m) => m.buttons).length, 3, "no nudge was sent twice");
});

test("late tap on an old button for a closed item: already done, nothing sent", async () => {
  const s = await withItem();
  await s.tap("send:1", "Send");
  assert.equal(s.toCustomer().length, 1);
  for (const id of ["send:1", "change:1", "ignore:1"]) {
    await s.tap(id);
    assert.equal(s.last().text, ALREADY_DONE, id);
  }
  assert.equal(s.toCustomer().length, 1);
});

test("when the customer writes again, the old message's buttons say it was replaced", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("Also, is the weekend ok?");
  assert.equal(s.store.queueItem(1)!.resolution, "superseded");
  assert.match(s.last().text, /^New message from Ada 👋\n"Also, is the weekend ok\?"/);
  await s.tap("send:1");
  assert.equal(s.last().text, "Ada sent a newer message, so I've replaced this one.");
  assert.equal(s.toCustomer().length, 0);
});

// --- Change it / Reply: swipe-replies and the last tapped customer -------------------------------

test("swipe-reply routing: text swiped onto a customer's message goes to THAT customer", async () => {
  const s = await withThree();
  await s.tap("change:1", "Change it");
  await s.tap("change:2", "Change it"); // Bola was tapped last...
  await s.owner("Hi Ada! The Mini Portrait is ₦60,000 for 1 hour.", { swipeTo: s.nudgeFor(1).id }); // ...but this swipes Ada's
  assert.deepEqual(s.toCustomer(), ["Hi Ada! The Mini Portrait is ₦60,000 for 1 hour."]);
  assert.equal(s.store.messages(1).filter((m) => m.role === "business").length, 1, "stored in Ada's conversation");
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
  assert.equal(s.store.queueItem(2)!.status, "open", "Bola is still waiting for a reply");
});

test("swipe-reply works without tapping Change it, also onto the 'Type the reply' prompt", async () => {
  const s = await withThree();
  await s.owner("Hi Chidi, it's ₦60,000.", { swipeTo: s.nudgeFor(3).id });
  assert.equal(s.toCustomer().at(-1), "Hi Chidi, it's ₦60,000.");

  await s.tap("change:2");
  const prompt = s.last();
  assert.equal(prompt.text, "Type the reply you want to send to Bola.");
  await s.tap("change:1");
  await s.owner("Hi Bola, it's ₦60,000.", { swipeTo: prompt.id });
  assert.equal(s.toCustomer().at(-1), "Hi Bola, it's ₦60,000.");
  assert.equal(s.last().text, "Test mode: this would have gone to Bola ✅");
});

test("a swiped 'ok' on a message means Send; a swiped digit picks that message's button", async () => {
  const s = await withThree();
  await s.owner("ok", { swipeTo: s.nudgeFor(2).id });
  assert.deepEqual(s.toCustomer(), ["Hi Bola! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos."]);
  await s.owner("3", { swipeTo: s.nudgeFor(1).id }); // Ignore Ada, although Chidi's nudge was the last one sent
  assert.equal(s.store.queueItem(1)!.resolution, "skipped");
  assert.equal(s.store.queueItem(3)!.status, "open");
});

test("no swipe: typed text goes to the customer whose Change it was tapped most recently, then the one before", async () => {
  const s = await withThree();
  await s.tap("change:1");
  await s.tap("change:2");
  await s.owner("Hi Bola, it's ₦60,000.");
  assert.equal(s.toCustomer().at(-1), "Hi Bola, it's ₦60,000.");
  assert.equal(s.last().text, "Test mode: this would have gone to Bola ✅", "the confirmation names the customer");
  await s.owner("Hi Ada, it's ₦60,000.");
  assert.equal(s.toCustomer().at(-1), "Hi Ada, it's ₦60,000.");
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
  await s.owner("Thanks!"); // nobody is waiting for a typed reply now
  assert.equal(s.last().text, "You have 1 customer waiting for an answer. Tap a button under their message, or swipe right on it to reply.");
  assert.equal(s.toCustomer().length, 2);
});

// --- Send / Change it / Ignore / Reply ----------------------------------------------------------

test("Send: the draft goes to the customer, is stored, and the item is closed", async () => {
  const s = await withItem();
  await s.tap("send:1", "Send");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
  assert.equal(s.store.queueItem(1)!.resolution, "sent");
  assert.equal(s.store.messages(1).filter((m) => m.role === "business")[0].text, DRAFT);
  assert.ok(s.store.decisions(1).some((d) => d.action === "sent" && d.code === "owner_sent"));
});

test("guard warning in plain words; nothing sent until Send anyway; Change it lets the owner try again", async () => {
  const s = await withItem();
  await s.tap("change:1");
  await s.owner("Hi Ada! It's ₦70,000.");
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.last().text, "Heads up: your reply to Ada says ₦70,000 but your price list says ₦60,000.");
  assert.deepEqual(s.titles(), ["Send anyway", "Change it"]);
  assert.equal(s.store.queueItem(1)!.status, "open");
  assert.ok(s.logs.some((l) => /owner_cmd cmd=typed_reply_text item=1 result=guard_warning/.test(l)));

  await s.tap("change:1", "Change it");
  await s.owner("Hi Ada, Saturday is free! It's ₦45,000.");
  assert.equal(
    s.last().text,
    ["Heads up:", "• your reply to Ada says ₦45,000 but your price list says ₦60,000.", `• your reply to Ada says "is free". Only send that if you're sure it's true.`].join("\n"),
  );
  await s.tap("force:1", "Send anyway");
  assert.deepEqual(s.toCustomer(), ["Hi Ada, Saturday is free! It's ₦45,000."]);
  assert.equal(s.store.queueItem(1)!.resolution, "edited");
});

test("the owner's own reply skips the AI style checks (long, emojis); only facts are checked", async () => {
  const s = await withItem();
  await s.tap("change:1");
  const long = `Hi Ada! 😊🎉 ${"Lovely to hear from you. ".repeat(15)}The Mini Portrait is ₦60,000.`;
  await s.owner(long);
  assert.deepEqual(s.toCustomer(), [long]);
});

test("a suggested reply that failed the checks: Send explains why and offers Send anyway", async () => {
  const s = await withItem([BAD_ANSWER, BAD_ANSWER]);
  assert.match(s.last().text, /Suggested reply:\n"Hi Ada! The Mini Portrait is ₦70,000\."/);
  await s.tap("send:1");
  assert.equal(s.last().text, "Heads up: the suggested reply to Ada says ₦70,000 but your price list says ₦60,000.");
  assert.equal(s.toCustomer().length, 0);
  await s.tap("force:1");
  assert.deepEqual(s.toCustomer(), ["Hi Ada! The Mini Portrait is ₦70,000."]);
  assert.equal(s.store.queueItem(1)!.resolution, "sent");
});

test("handoff with no draft: Reply, then the typed answer is sent", async () => {
  const s = setup();
  await s.ownerWindowOpen();
  await s.customer("", { type: "image" });
  assert.match(s.last().text, /^New message from Ada 👋\nAda sent a photo 📷\nI didn't write a reply for this one/);
  await s.tap("reply:1", "Reply");
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  await s.owner("Thanks Ada, lovely photo!");
  assert.deepEqual(s.toCustomer(), ["Thanks Ada, lovely photo!"]);
});

test("typed fallbacks 1 / 2 / 3 pick the buttons of the last button message", async () => {
  const s = await withThree();
  await s.owner("2"); // Change it, for Chidi (the newest nudge)
  assert.equal(s.last().text, "Type the reply you want to send to Chidi.");
  await s.owner("Hi Chidi! It's ₦60,000.");
  assert.equal(s.toCustomer().at(-1), "Hi Chidi! It's ₦60,000.");
});

test("a lone digit or a photo while typing a reply is never sent to the customer", async () => {
  const s = await withItem();
  await s.tap("change:1");
  s.store.setOwnerState("last_buttons", undefined); // no buttons to match
  await s.owner("7");
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  s.receive([{ from: OWNER, type: "image", at: START }]);
  await s.app.idle();
  assert.equal(s.last().text, "I can only send text replies for now. Type the reply you want to send to Ada.");
  assert.equal(s.toCustomer().length, 0);
});

// --- Plain replies --------------------------------------------------------------------------------

test("hi with nothing waiting: friendly idle message; Ignore says so in plain words", async () => {
  const s = await withItem();
  await s.tap("ignore:1", "Ignore");
  assert.equal(s.last().text, "Okay, ignored. Ada won't get a reply from me.");
  await s.owner("hi");
  assert.equal(s.last().text, IDLE);
});

test("help: two short lines with the business name, no command syntax", async () => {
  const s = setup();
  await s.owner("Help");
  const lines = s.last().text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^I'm your Example Studio assistant\. I answer simple questions/);
  assert.doesNotMatch(s.last().text, /\b(ok|edit|skip|force) \d|<|#/);
});

test("hidden shortcuts still work: ok N, edit N <text>, skip N, force N", async () => {
  const s = await withThree();
  await s.owner("OK 1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  await s.owner("edit 2 It's ₦99,000.");
  assert.match(s.last().text, /^Heads up: your reply to Bola says ₦99,000/);
  await s.owner("force 2");
  assert.equal(s.toCustomer().at(-1), "It's ₦99,000.");
  await s.owner("skip 3");
  assert.equal(s.store.queueItem(3)!.resolution, "skipped");
  await s.owner("ok 99");
  assert.equal(s.last().text, "I couldn't find that one.");
  await s.owner("ok 1");
  assert.equal(s.last().text, ALREADY_DONE);
});

// --- 24-hour rules, failures ---------------------------------------------------------------------

test("owner window closed: no nudges (needs_owner_template); they're all sent when the owner writes", async () => {
  const s = setup({ answers: [PRICE_ANSWER, PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?"); // the owner has never written
  await s.customer("How much?", { from: BOLA, name: "Bola Test" });
  assert.equal(s.toOwner().length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "needs_owner_template");
  assert.ok(s.logs.some((l) => /nudge item=1 result=needs_owner_template/.test(l)));

  s.setNow(new Date(START.getTime() + HOUR));
  await s.owner("hi");
  assert.deepEqual(s.toOwner().map((m) => m.text.split("\n")[0]), ["New message from Ada 👋", "New message from Bola 👋"], "just the nudges");
  assert.equal(s.store.queueItem(2)!.nudge_status, "sent");
});

test("owner window: catch-up sends at most 5, then says there are more", async () => {
  const s = setup({ answers: Array(7).fill(PRICE_ANSWER) });
  for (let i = 0; i < 7; i++) await s.customer("How much?", { from: `1555000400${i}`, name: `Client${i} Test` });
  await s.owner("hi");
  const out = s.toOwner();
  assert.equal(out.length, 6);
  assert.equal(out[5].text, "…and 2 more. Send any message to see the next ones.");
  await s.owner("hi");
  assert.equal(s.store.waitingNudges().length, 0);
});

test("customer window closed when the owner taps Send: not sent, explained, Done closes it", async () => {
  const s = await withItem();
  s.setNow(new Date(START.getTime() + 25 * HOUR));
  await s.tap("send:1");
  assert.match(s.last().text, /^Ada's last message is over 24 hours old, so WhatsApp won't let me send a normal reply/);
  assert.deepEqual(s.titles(), ["Done"]);
  assert.equal(s.toCustomer().length, 0);
  await s.tap("done:1", "Done");
  assert.equal(s.last().text, "Okay ✅ (Ada)");
  assert.equal(s.store.queueItem(1)!.resolution, "skipped");
});

test("a failed send to the customer: plain apology with Try again, which resends the same text", async () => {
  const s = await withItem();
  const realSend = s.transport.sendText.bind(s.transport);
  let fail = true;
  s.transport.sendText = async (to, text) => {
    if (to === CUSTOMER && fail) throw new Error("boom");
    return realSend(to, text);
  };
  await s.tap("send:1");
  assert.equal(s.last().text, "Sorry, sending to Ada didn't work. Try again in a minute, or reply to Ada yourself.");
  assert.deepEqual(s.titles(), ["Try again", "Ignore"]);
  fail = false;
  await s.tap("force:1", "Try again");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

test("if WhatsApp refuses the buttons, the nudge goes out as text with 1 / 2 / 3, and typing works", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  s.transport.sendButtons = async () => {
    throw new Error("buttons refused");
  };
  await s.ownerWindowOpen();
  await s.customer("How much is the mini portrait?");
  assert.match(s.last().text, /Suggested reply:[\s\S]*\n\nReply 1 for Send, 2 for Change it or 3 for Ignore\.$/);
  await s.owner("1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

// --- Availability: [Yes, free] [No, booked] [Reply] (Stage 4d) -----------------------------------

const CHECK_DATE = answer("Hi Client 1! Let me check Saturday 19th for you.");

test("customerDate: the customer's own words for one clear date; none or several gives none", () => {
  const cases: [string, string | undefined][] = [
    ["Are you free on Saturday 19th?", "Saturday 19th"],
    ["is 19/12 available", "19/12"],
    ["what about 19th December", "19th December"],
    ["Dec 19?", "Dec 19"],
    ["this saturday?", "this Saturday"],
    ["next weekend", "next weekend"],
    ["the 19th?", "the 19th"],
    ["sat 19 dec", "Sat 19 Dec"],
    ["I sat in the sun on Saturday", "Saturday"],
    ["May I book?", undefined],
    ["free on the 14th or Sunday?", undefined],
    ["Saturday 19th? Saturday 19th please", "Saturday 19th"],
  ];
  for (const [text, said] of cases) assert.equal(customerDate(text, START)?.said, said, text);
});

test("relative dates are worked out from the customer's message time in Lagos; 'this weekend' isn't one day", () => {
  // START is Thursday 3 December 2026, 11:00 in Lagos.
  const cases: [string, string | undefined][] = [
    ["Are you free today?", "Thursday 3rd"],
    ["tonight?", "Thursday 3rd"],
    ["Can we do tomorrow?", "Friday 4th"],
    ["this Saturday?", "Saturday 5th"],
    ["Saturday?", "Saturday 5th"],
    ["next Saturday?", "Saturday 5th"],
    ["this Thursday?", "Thursday 3rd"], // today
    ["next Thursday?", "Thursday 10th"],
    ["Is Wednesday free?", "Wednesday 9th"],
    ["this weekend?", undefined],
    ["next weekend?", undefined],
    ["Saturday 19th?", "Saturday 19th"], // absolute: as written
    ["19/12?", "19/12"],
  ];
  for (const [text, date] of cases) assert.equal(customerDate(text, START)!.date, date, text);
  // 23:30 UTC on Thursday is already Friday 00:30 in Lagos.
  assert.equal(customerDate("tomorrow?", new Date("2026-12-03T23:30:00Z"))!.date, "Saturday 5th");
  // Into the next month: the month is added.
  assert.equal(customerDate("tomorrow?", new Date("2026-12-31T12:00:00Z"))!.date, "Friday 1st January");
  assert.equal(customerDate("next Monday?", new Date("2026-12-31T12:00:00Z"))!.date, "Monday 4th January");
});

test("relative date: the nudge shows the worked-out date and what they said; the reply uses the date", async () => {
  const s = setup({ answers: [CHECK_DATE] });
  await s.ownerWindowOpen();
  await s.customer("Are you free this Saturday?");
  assert.match(s.last().text, /\nIs Saturday 5th \(they said "this Saturday"\) free\?$/);
  await s.tap("free:1");
  assert.deepEqual(s.toCustomer(), ["Good news, Saturday 5th is free! Want me to hold it? A 50% deposit secures the date."]);

  const vague = setup({ answers: [CHECK_DATE] });
  await vague.ownerWindowOpen();
  await vague.customer("Any space this weekend?");
  assert.match(vague.last().text, /\nIs "this weekend" free\?$/);
  await vague.tap("free:1");
  assert.deepEqual(vague.toCustomer(), ["Good news, that date is free! Want me to hold it? A 50% deposit secures the date."]);
  const no = setup({ answers: [CHECK_DATE] });
  await no.ownerWindowOpen();
  await no.customer("Any space this weekend?");
  await no.tap("booked:1");
  assert.deepEqual(no.toCustomer(), ["Sorry, that date is already booked. Do you have another date in mind?"]);
});

test("availability reply: deposit wording only if the profile has it; 'is free' is the owner's confirmed answer", () => {
  assert.equal(depositPercent(profile), 50);
  assert.equal(availabilityReply(true, "Saturday 19th", profile), "Good news, Saturday 19th is free! Want me to hold it? A 50% deposit secures the date.");
  const noDeposit = profile.replace(/^.*Payment terms.*$/m, "- **Payment terms:** Pay in full on the day.");
  assert.equal(depositPercent(noDeposit), undefined);
  assert.equal(availabilityReply(true, "Saturday 19th", noDeposit), "Good news, Saturday 19th is free! Want me to hold it?");
  assert.equal(availabilityReply(false, "19/12", profile), "Sorry, 19/12 is already booked. Do you have another date in mind?");
  // The guard does run on it: the only finding is the "is free" claim the owner confirmed by tapping the button.
  const issues = findIssues(availabilityReply(true, "Saturday 19th", profile), { profile, conversation: "Are you free on Saturday 19th?" });
  assert.deepEqual(issues.map((i) => `${i.kind}:${i.text}`), ["claim:is free"]);
});

test("availability nudge: Is <date> free? with [Yes, free] [No, booked] [Reply]", async () => {
  const s = setup({ answers: [CHECK_DATE] });
  await s.ownerWindowOpen();
  await s.customer("Are you free on Saturday 19th?");
  assert.equal(s.store.openQueue()[0].code, "availability");
  assert.equal(s.last().text, `New message from Ada 👋\n"Are you free on Saturday 19th?"\nIs Saturday 19th free?`);
  assert.deepEqual(s.last().buttons, [
    { id: "free:1", title: "Yes, free" },
    { id: "booked:1", title: "No, booked" },
    { id: "reply:1", title: "Reply" },
  ]);
});

test("Yes, free / No, booked send the short reply, follow SEND_MODE, and name the customer", async () => {
  const yes = setup({ answers: [CHECK_DATE] });
  await yes.ownerWindowOpen();
  await yes.customer("Are you free on Saturday 19th?");
  await yes.tap("free:1", "Yes, free");
  assert.deepEqual(yes.toCustomer(), ["Good news, Saturday 19th is free! Want me to hold it? A 50% deposit secures the date."]);
  assert.equal(yes.last().text, "Test mode: this would have gone to Ada ✅");
  assert.equal(yes.store.queueItem(1)!.resolution, "yes_free");
  assert.ok(yes.store.decisions(1).some((d) => d.code === "owner_yes_free"));
  await yes.tap("booked:1");
  assert.equal(yes.last().text, ALREADY_DONE);

  const no = setup({ answers: [CHECK_DATE] });
  await no.ownerWindowOpen();
  await no.customer("Is 19/12 available?");
  await no.owner("2"); // typed fallback for the second button
  assert.deepEqual(no.toCustomer(), ["Sorry, 19/12 is already booked. Do you have another date in mind?"]);
  assert.equal(no.store.queueItem(1)!.resolution, "no_booked");
});

test("availability: Reply lets the owner type their own; a closed customer window still blocks Yes", async () => {
  const s = setup({ answers: [CHECK_DATE] });
  await s.ownerWindowOpen();
  await s.customer("Are you free on Saturday 19th?");
  await s.tap("reply:1", "Reply");
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  await s.owner("Saturday morning is taken, but 3pm works!");
  assert.deepEqual(s.toCustomer(), ["Saturday morning is taken, but 3pm works!"]);

  const late = setup({ answers: [CHECK_DATE] });
  await late.ownerWindowOpen();
  await late.customer("Are you free on Saturday 19th?");
  late.setNow(new Date(START.getTime() + 25 * HOUR));
  await late.tap("free:1");
  assert.match(late.last().text, /over 24 hours old/);
  assert.equal(late.toCustomer().length, 0);
});

test("availability with no clear date (none, or two): the usual Send / Change it / Ignore", async () => {
  const s = setup({ answers: [CHECK_DATE] });
  await s.ownerWindowOpen();
  await s.customer("Are you free on the 14th or Sunday?");
  assert.equal(s.store.openQueue()[0].code, "availability");
  assert.deepEqual(s.titles(), SEND_CHANGE_IGNORE);
  await s.tap("free:1"); // e.g. a typed shortcut or an old button: there's no single date to answer about
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  assert.equal(s.toCustomer().length, 0);
});

// --- Acknowledgements: no reply needed (Stage 4d) -----------------------------------------------

test("isAcknowledgement: closing words and emoji only; any question or other words is not", () => {
  for (const yes of [
    "ok", "Ok thanks 🙏", "Thank you so much!", "alright ma", "I'll be waiting", "noted", "👍👍", "Okay thank you for the info", "Thanks, have a nice day",
    // Stage 4d additions
    "ok o", "Okay o", "alright o", "No wahala", "e don do", "thanks ma", "Thanks sir", "thank you ma", "Thank you sir", "tnx", "thx",
    "noted sir", "Noted ma", "okay boss", "Ok boss 👍🏾", "God bless", "👍🏾", "🙏🏾", "🙏🏿🙏🏻", "👌🏽", "Ok o 🙏🏾",
  ]) {
    assert.ok(isAcknowledgement(yes), yes);
  }
  for (const no of ["ok, and the half-day?", "ok?", "ok what time", "thanks, how much is it", "Great, book me", "yes please", "Can I pay tomorrow"]) {
    assert.ok(!isAcknowledgement(no), no);
  }
});

test("after the business answered, 'ok thanks' gets no draft, no nudge, no reply, no FYI, and no AI call", async () => {
  for (const ack of [{ text: "Ok thanks 🙏" }, { text: "I'll be waiting" }, { text: "noted" }, { text: "👍" }, { text: "", type: "reaction" }, { text: "", type: "sticker" }]) {
    const s = setup({ answers: [SIMPLE_ANSWER] }); // one answer only: a second AI call would fail and be queued
    await s.ownerWindowOpen();
    await s.customer("How much is the mini portrait?"); // auto-replied, with an FYI
    const before = s.transport.sent.length;
    await s.customer(ack.text, { type: ack.type, at: new Date(START.getTime() + 60_000) });
    const label = ack.type ?? ack.text;
    assert.equal(s.transport.sent.length, before, `${label}: nothing sent to anyone`);
    assert.equal(s.store.openQueue().length, 0, label);
    assert.ok(s.logs.some((l) => /decision conv=1 action=no_reply_needed$/.test(l)), label);
    assert.equal(s.store.decisions(1).at(-1)!.action, "no_reply_needed", label);
    assert.equal(s.store.pendingConversations().length, 0, `${label}: marked processed`);
  }
});

test("after the owner's reply, 'thank you' also needs nothing", async () => {
  const s = await withItem();
  await s.tap("send:1");
  const before = s.transport.sent.length;
  await s.customer("Thank you so much!", { at: new Date(START.getTime() + 60_000) });
  assert.equal(s.transport.sent.length, before);
  assert.ok(s.logs.some((l) => /action=no_reply_needed/.test(l)));
});

test("not a closing message: a question after 'ok', a first-message 'thanks', or 'ok' to the business's own question", async () => {
  const more = setup({ answers: [SIMPLE_ANSWER, PRICE_ANSWER] });
  await more.ownerWindowOpen();
  await more.customer("How much is the mini portrait?");
  await more.customer("ok, and the half-day?", { at: new Date(START.getTime() + 60_000) });
  assert.equal(more.store.openQueue().length, 1, "classified and sent to the owner");

  const first = setup({ answers: [PRICE_ANSWER] });
  await first.ownerWindowOpen();
  await first.customer("Thanks");
  assert.equal(first.store.openQueue().length, 1, "the business never wrote, so it isn't a reply to anything");

  const asked = setup({ answers: [CHECK_DATE, PRICE_ANSWER] });
  await asked.ownerWindowOpen();
  await asked.customer("Are you free on Saturday 19th?");
  await asked.tap("free:1"); // "...Want me to hold it?"
  await asked.customer("ok", { at: new Date(START.getTime() + 60_000) });
  assert.ok(!asked.logs.some((l) => /no_reply_needed/.test(l)), "'ok' to 'Want me to hold it?' is a yes");
  assert.equal(asked.store.openQueue().length, 1);
});

// --- Logs and the queue printout ---------------------------------------------------------------

test("logs: codes and item numbers only, never text, names or numbers", async () => {
  const s = setup({ answers: [PRICE_ANSWER, SIMPLE_ANSWER] });
  await s.ownerWindowOpen();
  await s.customer("How much is the mini portrait?");
  await s.tap("change:1");
  await s.owner("Hi Ada, Saturday is free! It's ₦45,000.", { swipeTo: s.nudgeFor(1).id });
  await s.tap("force:1");
  await s.customer("And the mini portrait again?", { from: BOLA, name: "Bola Test" });
  const all = s.logs.join("\n");
  for (const secret of ["Ada", "Bola", "Fakeson", "Saturday", "45,000", "mini portrait", "Mini Portrait", "Send anyway", "wamid", OWNER, CUSTOMER, BOLA]) {
    assert.ok(!all.includes(secret), `log contains ${secret}`);
  }
  assert.match(all, /owner_cmd cmd=force_button item=1 result=edited/);
  assert.match(all, /owner_cmd cmd=typed_reply_swipe item=1 result=guard_warning/);
});

test("npm run queue shows the nudge status, a reply waiting for Send anyway, and the owner chat with buttons", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?");
  let out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Nudge: NOT sent: your 24h window was closed/);
  await s.owner("edit 1 It's ₦45,000.");
  out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Waiting for "Send anyway" \(or force 1\): It's ₦45,000\./);
  assert.match(out, /You: edit 1 It's ₦45,000\.\n.* Bot: Heads up: your reply to Ada says ₦45,000 but your price list says ₦60,000\.\n\s+\[Send anyway\] \[Change it\]/);
});

test("retention also deletes old owner chat", async () => {
  const s = await withItem();
  assert.ok(s.store.ownerChat().length > 0);
  s.setNow(new Date(START.getTime() + 31 * 24 * HOUR));
  s.app.cleanup(30);
  assert.equal(s.store.ownerChat().length, 0);
});

test("an old database gets the new owner_queue and owner_chat columns", () => {
  const file = join(tmp, "old.db");
  const old = new Store(file);
  old.db.exec("DROP TABLE owner_queue; DROP TABLE owner_chat");
  old.db.exec(`CREATE TABLE owner_queue (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, decision_id INTEGER, kind TEXT NOT NULL,
    code TEXT NOT NULL, reason TEXT NOT NULL, bucket TEXT, next_step TEXT, draft TEXT, flags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL)`);
  old.db.exec("CREATE TABLE owner_chat (id INTEGER PRIMARY KEY, direction TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, item_id INTEGER)");
  old.close();
  const store = new Store(file);
  const columns = (table: string) => (store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  for (const c of ["nudge_status", "nudged_at", "resolution", "closed_at", "pending_edit"]) assert.ok(columns("owner_queue").includes(c), c);
  for (const c of ["wa_message_id", "buttons"]) assert.ok(columns("owner_chat").includes(c), c);
  store.close();
});
