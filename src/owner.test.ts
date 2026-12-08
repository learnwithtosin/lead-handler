// Owner approvals over WhatsApp (Stages 4 and 4b), with FakeAdapter and a fake model client: no Meta, no Gemini.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DailyUsage, Llm, type ModelClient } from "./llm.js";
import { ALREADY_DONE, formatNudge, IDLE, normalizeNumber, parseButtonId, parseCommand } from "./owner.js";
import { formatQueue } from "./queue.js";
import { Store, type QueueRow } from "./store.js";
import { FakeAdapter, MetaCloudAdapter, metaPayload, parseMetaPayload, type Button, type FakeMessage } from "./transport.js";
import { LeadApp, loadServerConfig, type Timers } from "./webhook.js";

// --- Helpers ---------------------------------------------------------------------

const profile = readFileSync("profiles/example-photographer.md", "utf8");
const template = readFileSync("prompts/classify-v5.md", "utf8");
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

const answer = (draft: string) =>
  JSON.stringify({ bucket: "warm", reason: "Asked the price.", objection: "none", next_step: "Answer the price.", draft_reply: draft });
/** Passes every guard check; with AUTO_SEND off it's queued as a draft to approve. */
const PRICE_ANSWER = answer("Hi Client 1! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.");
const DRAFT = "Hi Ada! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.";
/** An invented price: fails the guard twice, so it's a handoff (guard_failed) with the draft as a suggestion. */
const BAD_ANSWER = answer("Hi Client 1! The Mini Portrait is ₦70,000.");

const START = new Date("2026-12-03T10:00:00Z");
const HOUR = 3_600_000;
const OWNER = "2348031234567";
const CUSTOMER = "15550001111";
const OTHER = "15550002222";
const NAME = "Ada Fakeson";
const SEND_CHANGE_IGNORE = ["Send", "Change it", "Ignore"];

function setup(opts: { answers?: string[]; owner?: string | null } = {}) {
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
  const app = new LeadApp({ store, transport, profile, template, burstWaitMs: 8_000, log, sendMode: "dry-run", autoSend: false, llm, now: () => clock, timers, ownerNumber });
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
  /** The owner types something (from any number format). */
  const owner = async (text: string, from = OWNER) => {
    receive([{ from, name: "Owner", text, at: clock }]);
    await app.idle();
  };
  /** The owner taps a button: "send:1", or a bare "send" for the current item. */
  const tap = async (id: string, title = "") => {
    receive([{ from: OWNER, name: "Owner", button: { id, title }, at: clock }]);
    await app.idle();
  };
  const toOwner = () => transport.sent.filter((s) => s.to === OWNER);
  const toCustomer = () => transport.sent.filter((s) => s.to !== OWNER).map((s) => s.text);
  const last = () => toOwner().at(-1) ?? { text: "", buttons: undefined };
  const titles = (m: { buttons?: Button[] } = last()) => m.buttons?.map((b) => b.title);
  return { logs, store, transport, app, receive, flush, customer, owner, tap, toOwner, toCustomer, last, titles, setNow: (d: Date) => (clock = d) };
}

/** The owner wrote an hour ago (window open), then a customer's burst became item #1 and was sent to the owner. */
async function withItem(answers = [PRICE_ANSWER]) {
  const s = setup({ answers });
  s.setNow(new Date(START.getTime() - HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("How much is the mini portrait?");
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
    for (const from of ["2348031234567", "+2348031234567", "08031234567"]) await s.owner("hi", from);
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

test("transport: button taps are parsed; live buttons use the Cloud API interactive format; limits are enforced", async () => {
  const [tapped] = parseMetaPayload(metaPayload([{ from: OWNER, button: { id: "send:4", title: "Send" } }]));
  assert.deepEqual(tapped.button, { id: "send:4", title: "Send" });
  assert.equal(tapped.kind, "non_text");
  assert.equal(tapped.type, "interactive");

  const calls: RequestInit[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  const live = new MetaCloudAdapter({ appSecret: "s", sendMode: "live", accessToken: "T", phoneNumberId: "1" }, (l) => logs.push(l), fakeFetch);
  await live.sendButtons(OWNER, "Hello", [{ id: "send:4", title: "Send" }, { id: "ignore:4", title: "Ignore" }]);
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
});

// --- Commands from someone else, and no owner -----------------------------------------------

test("commands from a non-owner number are ignored and logged, and handled as a normal customer message", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("ok 1");
  await s.receive([{ from: CUSTOMER, name: NAME, button: { id: "send:2", title: "Send" }, at: START }]);
  await s.flush();
  assert.equal(s.logs.filter((l) => /owner_cmd result=ignored_not_owner/.test(l)).length, 2, "the typed command and the button tap");
  assert.equal(s.toCustomer().length, 0, "nothing was sent to the customer");
  assert.equal(s.store.queueItem(1)!.resolution, "superseded", "closed by the customer's new message, not by the command");
  assert.ok(s.store.messages(1).some((m) => m.role === "customer" && m.text === "ok 1"));
});

test("no OWNER_WA_NUMBER: no nudges, no commands, items marked not_configured", async () => {
  const s = setup({ answers: [PRICE_ANSWER, PRICE_ANSWER], owner: null });
  await s.customer("How much is the mini portrait?");
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "not_configured");
});

// --- Nudges ------------------------------------------------------------------------------------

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
  const closed = formatNudge({ ...row, kind: "needs_template", name: null }, "hello", 2);
  assert.match(closed.body, /^New message from \+15550001111 👋/);
  assert.match(closed.body, /WhatsApp won't let me send a normal reply/);
  assert.match(closed.body, /\(2 more waiting after this one\)$/);
  assert.deepEqual(closed.buttons, [{ id: "done:12", title: "Done" }]);
});

// --- One item at a time -------------------------------------------------------------------------

test("one at a time: the next customer waits, and is sent (oldest first) once the current one is done", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("How much?", { from: OTHER, name: "Bola Test" });
  await s.customer("And for 3 people?", { from: "15550003333", name: "Chidi Test" });
  assert.equal(s.toOwner().filter((m) => m.buttons).length, 1, "only Ada's nudge so far");
  assert.equal(s.store.queueItem(2)!.nudge_status, "waiting");

  await s.tap("send:1", "Send");
  const after = s.toOwner().slice(-2);
  assert.equal(after[0].text, "Test mode: this would have gone to Ada ✅");
  assert.match(after[1].text, /^New message from Bola 👋/);
  assert.match(after[1].text, /\(1 more waiting after this one\)$/);
  assert.equal(after[1].buttons![0].id, "send:2");

  await s.tap("ignore:2", "Ignore");
  assert.equal(s.toOwner().at(-2)!.text, "Okay, ignored. Bola won't get a reply from me.");
  assert.match(s.last().text, /^New message from Chidi 👋/);
  await s.tap("send:3");
  assert.equal(s.last().text, "Test mode: this would have gone to Chidi ✅", "nothing more to send");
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
  assert.equal(s.store.queueItem(1)!.resolution, "sent");
});

test("a late tap on an older open item still acts on that item, by its ID", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("How much?", { from: OTHER, name: "Bola Test" }); // #2 waits
  await s.tap("ignore:2", "Ignore"); // e.g. from a button seen earlier
  assert.equal(s.store.queueItem(2)!.resolution, "skipped");
  assert.equal(s.store.queueItem(1)!.status, "open", "the current item is untouched");
});

test("when the customer writes again, their newest message replaces the old one, and old buttons say already done", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("Also, is the weekend ok?");
  assert.equal(s.store.queueItem(1)!.resolution, "superseded");
  assert.match(s.last().text, /^New message from Ada 👋\n"Also, is the weekend ok\?"/);
  assert.equal(s.last().buttons![0].id, "send:2");
  await s.tap("send:1");
  assert.equal(s.last().text, ALREADY_DONE);
  assert.equal(s.toCustomer().length, 0);
});

// --- Send / Change it / Ignore / Reply ----------------------------------------------------------

test("Send: the draft goes to the customer, is stored, and the item is closed", async () => {
  const s = await withItem();
  await s.tap("send:1", "Send");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
  const item = s.store.queueItem(1)!;
  assert.equal(item.resolution, "sent");
  assert.equal(s.store.messages(1).filter((m) => m.role === "business")[0].text, DRAFT);
  assert.ok(s.store.decisions(1).some((d) => d.action === "sent" && d.code === "owner_sent"));
});

test("Change it: the owner's next text message is the reply", async () => {
  const s = await withItem();
  await s.tap("change:1", "Change it");
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  assert.equal(s.toCustomer().length, 0);
  await s.owner("Hi Ada! The Mini Portrait is ₦60,000 for 1 hour.");
  assert.deepEqual(s.toCustomer(), ["Hi Ada! The Mini Portrait is ₦60,000 for 1 hour."]);
  assert.equal(s.store.queueItem(1)!.resolution, "edited");
  assert.equal(s.last().text, "Test mode: this would have gone to Ada ✅");
});

test("guard warning in plain words; nothing sent until Send anyway; Change it lets the owner try again", async () => {
  const s = await withItem();
  await s.tap("change:1");
  await s.owner("Hi Ada! It's ₦70,000.");
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.last().text, "Heads up: your reply says ₦70,000 but your price list says ₦60,000.");
  assert.deepEqual(s.titles(), ["Send anyway", "Change it"]);
  assert.equal(s.store.queueItem(1)!.status, "open");
  assert.ok(s.logs.some((l) => /owner_cmd cmd=typed_reply_text item=1 result=guard_warning/.test(l)));

  await s.tap("change:1", "Change it");
  await s.owner("Hi Ada, Saturday is free! It's ₦45,000.");
  assert.equal(s.last().text, ["Heads up:", "• your reply says ₦45,000 but your price list says ₦60,000.", `• your reply says "is free". Only send that if you're sure it's true.`].join("\n"));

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
  assert.equal(s.last().text, "Heads up: the suggested reply says ₦70,000 but your price list says ₦60,000.");
  assert.equal(s.toCustomer().length, 0);
  await s.tap("force:1");
  assert.deepEqual(s.toCustomer(), ["Hi Ada! The Mini Portrait is ₦70,000."]);
  assert.equal(s.store.queueItem(1)!.resolution, "sent");
});

test("Ignore closes it without sending", async () => {
  const s = await withItem();
  await s.tap("ignore:1", "Ignore");
  assert.equal(s.last().text, "Okay, ignored. Ada won't get a reply from me.");
  assert.equal(s.store.queueItem(1)!.resolution, "skipped");
  assert.equal(s.toCustomer().length, 0);
});

test("handoff with no draft: Reply, then the typed answer is sent", async () => {
  const s = setup();
  s.setNow(new Date(START.getTime() - HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("", { type: "image" });
  assert.match(s.last().text, /^New message from Ada 👋\n"<image message>"\nI didn't write a reply for this one/);
  await s.tap("reply:1", "Reply");
  assert.equal(s.last().text, "Type the reply you want to send to Ada.");
  await s.owner("Thanks Ada, lovely photo!");
  assert.deepEqual(s.toCustomer(), ["Thanks Ada, lovely photo!"]);
});

test("typed fallbacks 1 / 2 / 3 pick the matching button", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("How much?", { from: OTHER, name: "Bola Test" });
  await s.customer("Price?", { from: "15550003333", name: "Chidi Test" });
  await s.owner("1"); // Send to Ada
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  await s.owner("3"); // Ignore Bola
  assert.equal(s.store.queueItem(2)!.resolution, "skipped");
  await s.owner("2"); // Change it for Chidi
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

test("hi with nothing waiting: friendly idle message; with something waiting: shows it again", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.owner("hi");
  assert.equal(s.last().text, IDLE);
  await s.customer("How much is the mini portrait?");
  await s.owner("hello?");
  assert.match(s.last().text, /^New message from Ada 👋/);
  assert.deepEqual(s.titles(), SEND_CHANGE_IGNORE);
});

test("help: two short lines with the business name, no command syntax", async () => {
  const s = setup();
  await s.owner("Help");
  const lines = s.last().text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^I'm your Example Studio assistant\./);
  assert.doesNotMatch(s.last().text, /\b(ok|edit|skip|force) \d|<|#/);
});

test("hidden shortcuts still work: ok N, edit N <text>, skip N, force N", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("How much?", { from: OTHER, name: "Bola Test" });
  await s.customer("Price?", { from: "15550003333", name: "Chidi Test" });
  await s.owner("OK 1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  await s.owner("edit 2 It's ₦99,000.");
  assert.match(s.last().text, /^Heads up: your reply says ₦99,000/);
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

test("owner window closed: no nudge (needs_owner_template); it's sent as soon as the owner writes", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?"); // the owner has never written
  assert.equal(s.toOwner().length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "needs_owner_template");
  assert.ok(s.logs.some((l) => /nudge item=1 result=needs_owner_template/.test(l)));

  s.setNow(new Date(START.getTime() + HOUR));
  await s.owner("hi");
  assert.equal(s.toOwner().length, 1, "just the nudge, not the idle message");
  assert.match(s.last().text, /^New message from Ada 👋/);
  assert.equal(s.store.queueItem(1)!.nudge_status, "sent");
  await s.tap("send:1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

test("owner window: over 24 hours since the owner wrote counts as closed", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  s.setNow(new Date(START.getTime() - 25 * HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("How much is the mini portrait?");
  assert.equal(s.store.queueItem(1)!.nudge_status, "needs_owner_template");
});

test("customer window closed when the owner taps Send: not sent, explained, Done closes it", async () => {
  const s = await withItem();
  s.setNow(new Date(START.getTime() + 25 * HOUR));
  await s.tap("send:1");
  assert.match(s.last().text, /^Ada's last message is over 24 hours old, so WhatsApp won't let me send a normal reply/);
  assert.deepEqual(s.titles(), ["Done"]);
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.queueItem(1)!.status, "open");
  await s.tap("done:1", "Done");
  assert.equal(s.last().text, "Okay ✅");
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
  assert.equal(s.store.queueItem(1)!.status, "open");
  fail = false;
  await s.tap("force:1", "Try again");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

test("if WhatsApp refuses the buttons, the nudge goes out as text with 1 / 2 / 3, and typing works", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  s.transport.sendButtons = async () => {
    throw new Error("buttons refused");
  };
  s.setNow(new Date(START.getTime() - HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("How much is the mini portrait?");
  assert.match(s.last().text, /Suggested reply:[\s\S]*\n\nReply 1 for Send, 2 for Change it or 3 for Ignore\.$/);
  await s.owner("1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

// --- Logs and the queue printout ---------------------------------------------------------------

test("logs: codes and item numbers only, never text, names or numbers", async () => {
  const s = await withItem();
  await s.tap("change:1");
  await s.owner("Hi Ada, Saturday is free! It's ₦45,000.");
  await s.tap("force:1");
  await s.customer("ok 1");
  const all = s.logs.join("\n");
  for (const secret of ["Ada", "Fakeson", "Saturday", "45,000", "mini portrait", "Send anyway", OWNER, CUSTOMER]) {
    assert.ok(!all.includes(secret), `log contains ${secret}`);
  }
  assert.match(all, /owner_cmd cmd=force_button item=1 result=edited/);
});

test("npm run queue shows the nudge status, a reply waiting for Send anyway, and the owner chat with buttons", async () => {
  const s = setup({ answers: [PRICE_ANSWER, PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?");
  await s.customer("How much?", { from: OTHER, name: "Bola Test" });
  let out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Nudge: NOT sent: your 24h window was closed/);
  assert.match(out, /Nudge: waiting: you'll get it on WhatsApp after the one you're working on/);
  await s.owner("edit 1 It's ₦45,000.");
  out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Waiting for "Send anyway" \(or force 1\): It's ₦45,000\./);
  assert.match(out, /You: edit 1 It's ₦45,000\.\n.* Bot: Heads up: your reply says ₦45,000 but your price list says ₦60,000\.\n\s+\[Send anyway\] \[Change it\]/);
});

test("retention also deletes old owner chat", async () => {
  const s = await withItem();
  assert.ok(s.store.ownerChat().length > 0);
  s.setNow(new Date(START.getTime() + 31 * 24 * HOUR));
  s.app.cleanup(30);
  assert.equal(s.store.ownerChat().length, 0);
});

test("an old database gets the new owner_queue columns", () => {
  const file = join(tmp, "old.db");
  const old = new Store(file);
  old.db.exec("DROP TABLE owner_queue");
  old.db.exec(`CREATE TABLE owner_queue (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, decision_id INTEGER, kind TEXT NOT NULL,
    code TEXT NOT NULL, reason TEXT NOT NULL, bucket TEXT, next_step TEXT, draft TEXT, flags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL)`);
  old.close();
  const store = new Store(file);
  const columns = (store.db.prepare("PRAGMA table_info(owner_queue)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["nudge_status", "nudged_at", "resolution", "closed_at", "pending_edit"]) assert.ok(columns.includes(c), c);
  store.close();
});
