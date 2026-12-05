// Owner approvals over WhatsApp (Stage 4), with FakeAdapter and a fake model client: no Meta, no Gemini.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DailyUsage, Llm, type ModelClient } from "./llm.js";
import { formatNudge, normalizeNumber, parseCommand } from "./owner.js";
import { formatQueue } from "./queue.js";
import { Store } from "./store.js";
import { FakeAdapter, metaPayload, parseMetaPayload, type FakeMessage } from "./transport.js";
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

const START = new Date("2026-12-03T10:00:00Z");
const HOUR = 3_600_000;
const OWNER = "2348031234567";
const CUSTOMER = "15550001111";
const NAME = "Ada Fakeson";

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
  /** The customer writes and the burst is processed (one queue item). */
  const customer = async (text: string, o: Partial<FakeMessage> = {}) => {
    receive([{ from: CUSTOMER, name: NAME, text, at: clock, ...o }]);
    await flush();
  };
  /** The owner writes (from any number format) and the command is handled. */
  const owner = async (text: string, from = OWNER) => {
    receive([{ from, name: "Owner", text, at: clock }]);
    await app.idle();
  };
  const toOwner = () => transport.sent.filter((s) => s.to === OWNER).map((s) => s.text);
  const toCustomer = () => transport.sent.filter((s) => s.to === CUSTOMER).map((s) => s.text);
  const lastToOwner = () => toOwner().at(-1) ?? "";
  return { logs, store, transport, app, receive, flush, customer, owner, toOwner, toCustomer, lastToOwner, setNow: (d: Date) => (clock = d) };
}

/** Owner wrote an hour ago (window open), then a customer's burst became queue item #1. */
async function withItem(answers = [PRICE_ANSWER]) {
  const s = setup({ answers });
  s.setNow(new Date(START.getTime() - HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("How much is the mini portrait?");
  return s;
}

// --- Numbers and parsing -------------------------------------------------------------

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
  assert.equal(loadServerConfig(base).ownerNumber, undefined);
  assert.throws(() => loadServerConfig({ ...base, OWNER_WA_NUMBER: "12345" }), /OWNER_WA_NUMBER/);
});

test("the owner is recognised whatever format OWNER_WA_NUMBER and the sender use", async () => {
  for (const configured of ["+234 803 123 4567", "2348031234567", "08031234567"]) {
    const s = setup({ owner: configured });
    for (const from of ["2348031234567", "+2348031234567", "08031234567"]) await s.owner("help", from);
    assert.equal(s.transport.sent.length, 3, configured);
    assert.ok(s.transport.sent.every((m) => m.to === OWNER && /^Commands:/.test(m.text)));
    assert.equal(s.store.pendingConversations().length, 0, "the owner never becomes a customer conversation");
  }
});

test("parseCommand: case-insensitive, #N works, edit keeps its text", () => {
  assert.deepEqual(parseCommand("OK 12"), { cmd: "ok", item: 12 });
  assert.deepEqual(parseCommand(" skip #3 "), { cmd: "skip", item: 3 });
  assert.deepEqual(parseCommand("Force 4"), { cmd: "force", item: 4 });
  assert.deepEqual(parseCommand("Help"), { cmd: "help" });
  assert.deepEqual(parseCommand("edit 7 Hi Ada,\nsee you Saturday!"), { cmd: "edit", item: 7, text: "Hi Ada,\nsee you Saturday!" });
  assert.deepEqual(parseCommand("edit 7"), { cmd: "edit", item: 7, text: "" });
  for (const no of ["ok", "ok thanks", "ok 2 people please", "skip it", "editing 3 things", "helpful"]) assert.equal(parseCommand(no), undefined, no);
});

// --- Commands from someone else ----------------------------------------------------

test("commands from a non-owner number are ignored and logged, and handled as a normal customer message", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  const sentBefore = s.transport.sent.length;
  await s.customer("ok 1");
  assert.ok(s.logs.some((l) => /owner_cmd result=ignored_not_owner/.test(l)));
  assert.equal(s.toCustomer().length, 0, "item 1 was not sent to the customer");
  const item1 = s.store.queueItem(1)!;
  assert.equal(item1.resolution, "superseded", "closed by the customer's new message, not by the command");
  assert.ok(s.store.messages(1).some((m) => m.role === "customer" && m.text === "ok 1"), "stored as a customer message");
  assert.equal(s.store.openQueue().length, 1);
  assert.equal(s.transport.sent.length, sentBefore + 1, "only the nudge for the new item");
});

test("no OWNER_WA_NUMBER: no nudges, no commands, items marked not_configured", async () => {
  const s = setup({ answers: [PRICE_ANSWER, PRICE_ANSWER], owner: null });
  await s.customer("How much is the mini portrait?");
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "not_configured");
  await s.customer("ok 1", { from: OWNER, name: "Owner" });
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.store.queueItem(1)!.status, "open");
});

// --- Nudges ----------------------------------------------------------------------------

test("nudge: first name, bucket, last message, draft and the item number", async () => {
  const s = await withItem();
  const nudge = s.lastToOwner();
  assert.equal(
    nudge,
    [`#1 Ada · warm · draft to approve (auto_send_off)`, `Ada: "How much is the mini portrait?"`, `Draft: "${DRAFT}"`, "Reply: ok 1 / edit 1 <new text> / skip 1"].join("\n"),
  );
  assert.equal(s.store.queueItem(1)!.nudge_status, "sent");
  assert.ok(s.logs.some((l) => /nudge item=1 result=sent/.test(l)));
});

test("nudge: long messages are trimmed; no draft and closed-window wording", () => {
  const row = {
    id: 12, conversation_id: 1, kind: "handoff", code: "non_text", reason: "", bucket: null, next_step: null, draft: null, flags: "[]",
    status: "open", created_at: "", nudge_status: null, nudged_at: null, resolution: null, closed_at: null, pending_edit: null, name: "Ada Fakeson", wa_id: CUSTOMER,
  } as const;
  const handoff = formatNudge({ ...row }, "a".repeat(400));
  assert.match(handoff, /^#12 Ada · reply yourself \(non_text\)$/m);
  assert.match(handoff, /Ada: "a{149}…"/);
  assert.match(handoff, /No draft: reply to Ada yourself, or edit 12 <text> to send through here\./);
  const template = formatNudge({ ...row, kind: "needs_template", code: "ready", name: null }, "hello");
  assert.match(template, /^#12 \+15550001111 · 24h window closed \(ready\)/);
  assert.match(template, /24h window is closed: use a template in WhatsApp Manager, then skip 12\.\nReply: skip 12$/);
});

test("a new item for the same customer closes the older open one as superseded", async () => {
  const s = await withItem([PRICE_ANSWER, PRICE_ANSWER]);
  await s.customer("Also, how long does it take?");
  assert.equal(s.store.queueItem(1)!.resolution, "superseded");
  assert.deepEqual(s.store.openQueue().map((r) => r.id), [2]);
  await s.owner("ok 1");
  assert.equal(s.lastToOwner(), "#1 is already closed (superseded).");
  assert.equal(s.toCustomer().length, 0);
});

// --- ok / edit / force / skip / help ----------------------------------------------------

test("ok N: sends the draft to the customer, stores it, closes the item", async () => {
  const s = await withItem();
  await s.owner("OK 1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
  assert.equal(s.lastToOwner(), "Dry run: would send to Ada (#1). Nothing was sent (SEND_MODE=dry-run).");
  const item = s.store.queueItem(1)!;
  assert.equal(item.status, "done");
  assert.equal(item.resolution, "sent");
  const business = s.store.messages(1).filter((m) => m.role === "business");
  assert.equal(business.length, 1);
  assert.equal(business[0].text, DRAFT);
  assert.equal(business[0].send_mode, "dry-run");
  assert.ok(s.store.decisions(1).some((d) => d.action === "sent" && d.code === "owner_sent"));
  await s.owner("ok 1");
  assert.equal(s.lastToOwner(), "#1 is already closed (sent).");
  assert.equal(s.toCustomer().length, 1, "never sent twice");
});

test("edit N <text>: checked text is sent instead of the draft, item marked edited", async () => {
  const s = await withItem();
  await s.owner("edit 1 Hi Ada! The Mini Portrait is ₦60,000 for 1 hour.");
  assert.deepEqual(s.toCustomer(), ["Hi Ada! The Mini Portrait is ₦60,000 for 1 hour."]);
  assert.equal(s.store.queueItem(1)!.resolution, "edited");
  assert.match(s.lastToOwner(), /^Dry run: would send to Ada \(#1\)/);
});

test("edit N that fails the checks: owner hears what failed, nothing is sent; force N sends it anyway", async () => {
  const s = await withItem();
  await s.owner("edit 1 Hi Ada, Saturday is free! It's ₦45,000.");
  assert.equal(s.toCustomer().length, 0);
  const reply = s.lastToOwner();
  assert.match(reply, /^Not sent: your text for #1 failed the checks:/);
  assert.match(reply, /₦45,000/);
  assert.match(reply, /is free/);
  assert.match(reply, /Send anyway: force 1/);
  const item = s.store.queueItem(1)!;
  assert.equal(item.status, "open");
  assert.equal(item.pending_edit, "Hi Ada, Saturday is free! It's ₦45,000.");
  assert.ok(s.logs.some((l) => /owner_cmd cmd=edit item=1 result=guard_failed/.test(l)));

  await s.owner("force 1");
  assert.deepEqual(s.toCustomer(), ["Hi Ada, Saturday is free! It's ₦45,000."]);
  const done = s.store.queueItem(1)!;
  assert.equal(done.resolution, "edited");
  assert.equal(done.pending_edit, null);
});

test("force N with no failed edit waiting does nothing", async () => {
  const s = await withItem();
  await s.owner("force 1");
  assert.equal(s.lastToOwner(), "Nothing to force for #1. Send edit 1 <text> first.");
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.queueItem(1)!.status, "open");
});

test("edit N with no text asks for it", async () => {
  const s = await withItem();
  await s.owner("edit 1");
  assert.equal(s.lastToOwner(), "Add your text: edit 1 <text>");
  assert.equal(s.toCustomer().length, 0);
});

test("skip N: closes without sending; help lists the commands; other text gets a hint", async () => {
  const s = await withItem();
  await s.owner("skip 1");
  assert.equal(s.lastToOwner(), "Skipped #1 (Ada). Nothing was sent.");
  assert.equal(s.store.queueItem(1)!.resolution, "skipped");
  assert.equal(s.toCustomer().length, 0);
  await s.owner("skip 1");
  assert.equal(s.lastToOwner(), "#1 is already closed (skipped).");

  await s.owner("help");
  for (const c of ["ok 12", "edit 12 <text>", "force 12", "skip 12", "help"]) assert.ok(s.lastToOwner().includes(c), c);
  await s.owner("what's new?");
  assert.equal(s.lastToOwner(), 'Not a command. Send "help" for the list.');
});

test("unknown item number", async () => {
  const s = await withItem();
  for (const cmd of ["ok 99", "edit 99 Hello", "skip 99", "force 99"]) {
    await s.owner(cmd);
    assert.equal(s.lastToOwner(), "No open item #99.", cmd);
  }
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.queueItem(1)!.status, "open");
});

test("ok N on a handoff with no draft asks for edit; edit sends the owner's own reply", async () => {
  const s = setup();
  s.setNow(new Date(START.getTime() - HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("", { type: "image" });
  assert.match(s.lastToOwner(), /^#1 Ada · reply yourself \(non_text\)\nAda: "<image message>"\nNo draft:/);
  await s.owner("ok 1");
  assert.equal(s.lastToOwner(), "#1 has no draft. Send edit 1 <text>, or skip 1.");
  await s.owner("edit 1 Thanks Ada, lovely photo!");
  assert.deepEqual(s.toCustomer(), ["Thanks Ada, lovely photo!"]);
});

test("ok N when the customer's 24h window has closed: not sent, item stays open", async () => {
  const s = await withItem();
  s.setNow(new Date(START.getTime() + 25 * HOUR));
  await s.owner("ok 1");
  assert.match(s.lastToOwner(), /^Not sent: Ada's 24h window is closed, so WhatsApp only allows a template/);
  assert.equal(s.toCustomer().length, 0);
  assert.equal(s.store.queueItem(1)!.status, "open");
});

test("a failed send to the customer keeps the item open", async () => {
  const s = await withItem();
  const realSend = s.transport.sendText.bind(s.transport);
  s.transport.sendText = async (to, text) => {
    if (to === CUSTOMER) throw new Error("boom");
    return realSend(to, text);
  };
  await s.owner("ok 1");
  assert.equal(s.lastToOwner(), "Sending to Ada failed. #1 is still open: try again, or reply yourself.");
  assert.equal(s.store.queueItem(1)!.status, "open");
});

// --- The owner's own 24-hour window --------------------------------------------------------

test("owner window closed: no nudge, item marked needs_owner_template; sent when the owner next writes", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?"); // the owner has never written
  assert.equal(s.toOwner().length, 0);
  assert.equal(s.store.queueItem(1)!.nudge_status, "needs_owner_template");
  assert.ok(s.logs.some((l) => /nudge item=1 result=needs_owner_template/.test(l)));

  s.setNow(new Date(START.getTime() + HOUR));
  await s.owner("hi");
  assert.equal(s.toOwner().length, 2);
  assert.equal(s.toOwner()[0], 'Not a command. Send "help" for the list.');
  assert.match(s.toOwner()[1], /^#1 Ada · warm · draft to approve/);
  assert.equal(s.store.queueItem(1)!.nudge_status, "sent");
  await s.owner("ok 1");
  assert.deepEqual(s.toCustomer(), [DRAFT]);
});

test("owner window: over 24 hours since the owner wrote counts as closed", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  s.setNow(new Date(START.getTime() - 25 * HOUR));
  await s.owner("hi");
  s.setNow(START);
  await s.customer("How much is the mini portrait?");
  assert.equal(s.store.queueItem(1)!.nudge_status, "needs_owner_template");
  assert.equal(s.toOwner().length, 1, "only the reply to 'hi' a day earlier");
});

test("catch-up sends at most 5 waiting nudges, then says how many more", async () => {
  const s = setup({ answers: Array(7).fill(PRICE_ANSWER) });
  for (let i = 0; i < 7; i++) await s.customer("How much is the mini portrait?", { from: `1555000200${i}`, name: `Client${i} Test` });
  assert.equal(s.toOwner().length, 0);
  await s.owner("help");
  const out = s.toOwner();
  assert.equal(out.length, 1 + 5 + 1);
  assert.match(out[6], /^…and 2 more waiting/);
  assert.equal(s.store.waitingNudges().length, 2);
  await s.owner("hi");
  assert.equal(s.store.waitingNudges().length, 0);
});

// --- Logs and the queue printout ---------------------------------------------------------------

test("logs: codes and item numbers only, never text, names or numbers", async () => {
  const s = await withItem();
  await s.owner("edit 1 Hi Ada, Saturday is free! It's ₦45,000.");
  await s.owner("force 1");
  await s.customer("ok 1");
  const all = s.logs.join("\n");
  for (const secret of ["Ada", "Fakeson", "Saturday", "45,000", "mini portrait", OWNER, CUSTOMER, "08031234567"]) {
    assert.ok(!all.includes(secret), `log contains ${secret}`);
  }
  assert.match(all, /owner_cmd cmd=force item=1 result=edited/);
});

test("npm run queue shows the nudge status, a failed edit and the recent owner chat", async () => {
  const s = setup({ answers: [PRICE_ANSWER] });
  await s.customer("How much is the mini portrait?");
  let out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Nudge: NOT sent: your 24h window was closed/);
  await s.owner("edit 1 It's ₦45,000.");
  out = formatQueue(s.store.openQueue(), s.store.ownerChat());
  assert.match(out, /Your edit \(failed the checks; force 1 sends it\): It's ₦45,000\./);
  assert.match(out, /Nudge: sent to you on WhatsApp/);
  assert.match(out, /Recent owner chat:\n.* You: edit 1 It's ₦45,000\.\n.* Bot: Not sent: your text for #1 failed the checks:/);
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
