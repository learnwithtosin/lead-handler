// HubSpot sync (Stage 6) with a fake HubSpot, FakeAdapter and a fake model client: no HubSpot, no Meta, no Gemini.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Classification } from "./classify.js";
import { runSetup } from "./hubspot-setup.js";
import {
  HubSpotApi,
  HubSpotError,
  HubSpotSync,
  LEAD_STATUS,
  loadHubSpotConfig,
  noteBody,
  packageMentioned,
  profilePackages,
  type Crm,
  type Fetch,
} from "./hubspot.js";
import { DailyUsage, Llm, type ModelClient } from "./llm.js";
import { Store } from "./store.js";
import { FakeAdapter, metaPayload, parseMetaPayload, type FakeMessage } from "./transport.js";
import { LeadApp, type Timers } from "./webhook.js";

const profile = readFileSync("profiles/example-photographer.md", "utf8");
const template = readFileSync("prompts/classify-v6b.md", "utf8");
const tmp = mkdtempSync(join(tmpdir(), "lead-handler-hubspot-"));
let fileNo = 0;

const START = new Date("2026-12-03T10:00:00Z");
const OWNER = "2348031234567";
const CUSTOMER = "2348090001111";
const NAME = "Ada Fakeson";

const answer = (bucket: string, draft: string, extra: Partial<Classification> = {}) =>
  JSON.stringify({ bucket, reason: "r", objection: "none", next_step: "n", draft_reply: draft, ...extra });
const SIMPLE: Partial<Classification> = { question_type: "price", simple: true, confidence: "high", topic: "the Mini Portrait price" };
const PRICE = "Hi Client 1! The Mini Portrait is ₦60,000: 1 hour, 1 location, 15 edited photos.";
/** Warm, auto-replied. */
const AUTO_WARM = answer("warm", PRICE, SIMPLE);
/** Hot, goes to the owner (not marked simple). */
const HOT = answer("hot", PRICE);
const HOT_NO_PACKAGE = answer("hot", "Hi Client 1! Great, let me check that for you.");
const COLD = answer("cold", "Hi Client 1! No problem, here whenever you're ready.");

/** In-memory HubSpot. fail: errors to throw, per method, one per call, before succeeding. */
class FakeCrm implements Crm {
  contacts = new Map<string, { id: string; props: Record<string, string> }>();
  deals: { id: string; contactId: string; props: Record<string, string> }[] = [];
  notes: { contactId: string; body: string; at: Date }[] = [];
  calls: string[] = [];
  fail: Partial<Record<"contact" | "deal" | "note", HubSpotError[]>> = {};
  private next = 100;

  private maybeFail(kind: "contact" | "deal" | "note") {
    this.calls.push(kind);
    const err = this.fail[kind]?.shift();
    if (err) throw err;
  }
  async upsertContact(waNumber: string, props: Record<string, string>) {
    this.maybeFail("contact");
    const existing = this.contacts.get(waNumber);
    if (existing) {
      Object.assign(existing.props, props);
      return existing.id;
    }
    const id = String(++this.next);
    this.contacts.set(waNumber, { id, props: { ...props } });
    return id;
  }
  async createDeal(contactId: string, props: Record<string, string>) {
    this.maybeFail("deal");
    const id = String(++this.next);
    this.deals.push({ id, contactId, props });
    return id;
  }
  async addNote(contactId: string, body: string, at: Date) {
    this.maybeFail("note");
    this.notes.push({ contactId, body, at });
  }
}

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

function setup(answers: string[], o: { sync?: boolean } = {}) {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const queue = [...answers];
  const client: ModelClient = {
    async generate() {
      const step = queue.shift();
      if (step === undefined) throw new Error("fake script ran out");
      return step;
    },
  };
  const usageFile = join(tmp, `usage-${++fileNo}.json`);
  const config = { model: "m", fallback: undefined, timeoutMs: 1_000, maxCallsPerMessage: 4, dailyLimit: 1_000, usageFile };
  const llm = new Llm({ client, config, usage: new DailyUsage(usageFile, 1_000), log, sleep: async () => {} });
  const store = new Store(":memory:");
  const transport = new FakeAdapter();
  const timers = new ManualTimers();
  const fake = new FakeCrm();
  const sleeps: number[] = [];
  let clock = START;
  const crm =
    o.sync === false
      ? undefined
      : new HubSpotSync({ crm: fake, store, profile, log, pipeline: "default", dealStage: "qualifiedtobuy", now: () => clock, sleep: async (ms) => void sleeps.push(ms) });
  const app = new LeadApp({ store, transport, profile, template, burstWaitMs: 8_000, log, sendMode: "live", llm, now: () => clock, timers, ownerNumber: OWNER, crm });
  const receive = (messages: FakeMessage[]) => app.receive(parseMetaPayload(metaPayload(messages)));
  const customer = async (text: string, extra: Partial<FakeMessage> = {}) => {
    receive([{ from: CUSTOMER, name: NAME, text, at: clock, ...extra }]);
    timers.fireAll();
    await app.idle();
  };
  const owner = async (text: string) => {
    receive([{ from: OWNER, name: "Owner", text, at: clock }]);
    await app.idle();
  };
  const tap = async (id: string) => {
    receive([{ from: OWNER, name: "Owner", button: { id, title: "" }, at: clock }]);
    await app.idle();
  };
  const ownerWindowOpen = async () => {
    clock = new Date(START.getTime() - 3_600_000);
    await owner("hi");
    clock = START;
  };
  const hubspotLogs = () => logs.filter((l) => / hubspot_sync /.test(l));
  return { logs, hubspotLogs, store, transport, fake, sleeps, customer, owner, tap, ownerWindowOpen, setNow: (d: Date) => (clock = d) };
}

// --- Contacts and Lead status ------------------------------------------------------------

test("auto-reply: contact created by WhatsApp number with name, bucket and Lead status, plus an 'auto' note", async () => {
  const s = setup([AUTO_WARM]);
  await s.customer("How much is the mini portrait?");
  assert.equal(s.transport.sent.filter((m) => m.to === CUSTOMER).length, 1, "the customer got the reply");
  const contact = s.fake.contacts.get(CUSTOMER)!;
  assert.deepEqual(contact.props, {
    phone: `+${CUSTOMER}`,
    lead_bucket: "warm",
    hs_lead_status: "IN_PROGRESS",
    firstname: "Ada",
    lastname: "Fakeson",
  });
  assert.deepEqual(s.fake.notes.map((n) => [n.contactId, n.body]), [[contact.id, "Auto-reply sent on WhatsApp · lead: warm"]]);
  assert.equal(s.fake.deals.length, 0, "warm: no deal");
  assert.equal(s.store.conversation(1)!.hubspot_contact_id, contact.id);
});

test("every bucket maps to its Lead status", () => {
  assert.deepEqual(LEAD_STATUS, { hot: "OPEN_DEAL", warm: "IN_PROGRESS", lukewarm: "BAD_TIMING", cold: "ATTEMPTED_TO_CONTACT", not_interested: "UNQUALIFIED" });
});

test("the same customer again: same contact updated (no duplicate), bucket moves, name not re-sent", async () => {
  const s = setup([AUTO_WARM, COLD]);
  await s.customer("How much is the mini portrait?");
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("Hmm, I'll think about it next year");
  assert.equal(s.fake.contacts.size, 1);
  const props = s.fake.contacts.get(CUSTOMER)!.props;
  assert.equal(props.lead_bucket, "cold");
  assert.equal(props.hs_lead_status, "ATTEMPTED_TO_CONTACT");
  assert.deepEqual(s.fake.calls, ["contact", "note", "contact"], "queued for the owner: contact only, no note");
});

test("no bucket (photo handoff) updates the contact only; 'ok thanks' syncs nothing", async () => {
  const s = setup([AUTO_WARM]);
  await s.customer("How much is the mini portrait?");
  const before = s.fake.calls.length;
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("ok thanks 🙏");
  assert.equal(s.fake.calls.length, before, "no_reply_needed: no HubSpot call");

  const photo = setup([]);
  await photo.customer("", { type: "image" });
  const props = photo.fake.contacts.get(CUSTOMER)!.props;
  assert.equal(props.lead_bucket, undefined);
  assert.equal(props.hs_lead_status, undefined);
  assert.deepEqual(photo.fake.calls, ["contact"]);
});

// --- Deals ------------------------------------------------------------------------------

test("hot lead: one deal named after the customer and package, with the profile price in NGN; never twice", async () => {
  const s = setup([HOT, HOT]);
  await s.ownerWindowOpen();
  await s.customer("I want to book the Mini Portrait this week, how do I pay?");
  assert.equal(s.fake.deals.length, 1);
  const deal = s.fake.deals[0];
  assert.deepEqual(deal.props, { dealname: "Ada Fakeson – Mini Portrait", pipeline: "default", dealstage: "qualifiedtobuy", amount: "60000", deal_currency_code: "NGN" });
  assert.equal(deal.contactId, s.fake.contacts.get(CUSTOMER)!.id);
  assert.equal(s.fake.contacts.get(CUSTOMER)!.props.hs_lead_status, "OPEN_DEAL");
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("Actually make it the Half-Day Event");
  assert.equal(s.fake.deals.length, 1, "still one deal");
  assert.equal(s.store.conversation(1)!.hubspot_deal_id, deal.id);
});

test("hot lead with no package named: deal with just the name and no amount", async () => {
  const s = setup([HOT_NO_PACKAGE]);
  await s.customer("I'm ready to pay the deposit today");
  assert.deepEqual(s.fake.deals[0].props, { dealname: "Ada Fakeson", pipeline: "default", dealstage: "qualifiedtobuy" });
});

test("package detection: the customer's latest mention wins, then the business reply; prices from the profile", () => {
  const packages = profilePackages(profile);
  assert.deepEqual(packages, [
    { name: "Mini Portrait", price: 60_000 },
    { name: "Half-Day Event", price: 180_000 },
    { name: "Full-Day Wedding", price: 450_000 },
  ]);
  assert.equal(packageMentioned(["Our Mini Portrait is ₦60,000", "the half-day event please"], packages)?.name, "Half-Day Event");
  assert.equal(packageMentioned(["Our Mini Portrait is ₦60,000", "how do I pay?"], packages)?.name, "Mini Portrait");
  assert.equal(packageMentioned(["mini portrait or full-day wedding? full-day wedding"], packages)?.name, "Full-Day Wedding");
  assert.equal(packageMentioned(["how much?"], packages), undefined);
  assert.deepEqual(profilePackages("# No packages here"), []);
});

// --- Notes --------------------------------------------------------------------------------

test("owner sends (Send, Yes free): an 'owner' note with the bucket, no text; the contact isn't re-sent", async () => {
  const s = setup([HOT]);
  await s.ownerWindowOpen();
  await s.customer("I want to book the Mini Portrait, how much?");
  await s.tap("send:1");
  assert.deepEqual(s.fake.notes.map((n) => n.body), ["Owner reply sent on WhatsApp · lead: hot"]);
  assert.deepEqual(s.fake.calls, ["contact", "deal", "note"]);
  for (const n of s.fake.notes) assert.doesNotMatch(n.body, /60,000|Mini|Ada|2348/);

  const free = setup([answer("warm", "Hi Client 1! Let me check Saturday 19th.")]);
  await free.ownerWindowOpen();
  await free.customer("Are you free on Saturday 19th?");
  await free.tap("free:1");
  assert.deepEqual(free.fake.notes.map((n) => n.body), ["Owner reply sent on WhatsApp · lead: warm"]);
});

test("noteBody: no bucket, no 'lead:' part", () => {
  assert.equal(noteBody("owner", undefined), "Owner reply sent on WhatsApp");
  assert.equal(noteBody("auto", "made_up"), "Auto-reply sent on WhatsApp");
});

// --- Failures never block WhatsApp ---------------------------------------------------------

test("HubSpot down: the WhatsApp reply still goes out; one retry, then hubspot_sync failed with codes only", async () => {
  const s = setup([AUTO_WARM]);
  s.fake.fail.contact = [new HubSpotError("503"), new HubSpotError("503")];
  await s.customer("How much is the mini portrait?");
  assert.equal(s.transport.sent.filter((m) => m.to === CUSTOMER).length, 1);
  assert.deepEqual(s.fake.calls, ["contact", "contact"], "tried twice, then gave up; no deal or note without a contact");
  assert.deepEqual(s.sleeps, [3_000]);
  assert.deepEqual(
    s.hubspotLogs().map((l) => l.replace(/^\S+ /, "")),
    ["hubspot_sync conv=1 step=contact result=failed code=503"],
  );
  for (const line of s.logs) assert.match(line, /^\S+Z [a-z_]+( [a-z_]+=[\w.:-]+)*$/, line);
});

test("a retryable failure that recovers logs ok on attempt 2", async () => {
  const s = setup([AUTO_WARM]);
  s.fake.fail.note = [new HubSpotError("429")];
  await s.customer("How much is the mini portrait?");
  assert.equal(s.fake.notes.length, 1);
  assert.ok(s.hubspotLogs().some((l) => / step=note result=ok attempt=2$/.test(l)));
});

test("bad token or missing scope (401/403) isn't retried", async () => {
  const s = setup([AUTO_WARM]);
  s.fake.fail.contact = [new HubSpotError("401")];
  await s.customer("How much is the mini portrait?");
  assert.deepEqual(s.fake.calls, ["contact"]);
  assert.deepEqual(s.sleeps, []);
  assert.ok(s.hubspotLogs().some((l) => / step=contact result=failed code=401$/.test(l)));
});

test("a failed deal is tried again on the next hot decision, still only one deal", async () => {
  const s = setup([HOT, HOT]);
  s.fake.fail.deal = [new HubSpotError("400")];
  await s.customer("Book me the Mini Portrait");
  assert.equal(s.fake.deals.length, 0);
  s.setNow(new Date(START.getTime() + 60_000));
  await s.customer("Hello? Book me the Mini Portrait please");
  assert.equal(s.fake.deals.length, 1);
});

test("the sync doesn't hold up WhatsApp: the reply is sent before HubSpot is called", async () => {
  const s = setup([AUTO_WARM]);
  let sentBeforeCrm = false;
  const upsert = s.fake.upsertContact.bind(s.fake);
  s.fake.upsertContact = async (n, p) => {
    sentBeforeCrm = s.transport.sent.some((m) => m.to === CUSTOMER);
    return upsert(n, p);
  };
  await s.customer("How much is the mini portrait?");
  assert.ok(sentBeforeCrm);
});

test("no sync configured: no calls", async () => {
  const s = setup([AUTO_WARM], { sync: false });
  await s.customer("How much is the mini portrait?");
  assert.equal(s.fake.calls.length, 0);
  assert.equal(s.hubspotLogs().length, 0);
});

// --- Config ---------------------------------------------------------------------------------

test("config: off by default; on needs a token; stage and pipeline defaults", () => {
  assert.deepEqual(loadHubSpotConfig({}), { enabled: false, token: undefined, pipeline: "default", dealStage: "qualifiedtobuy" });
  assert.throws(() => loadHubSpotConfig({ HUBSPOT_SYNC: "on" }), /HUBSPOT_TOKEN/);
  assert.throws(() => loadHubSpotConfig({ HUBSPOT_SYNC: "yes" }), /on or off/);
  assert.equal(loadHubSpotConfig({ HUBSPOT_SYNC: "ON", HUBSPOT_TOKEN: "pat-x" }).enabled, true);
  assert.throws(() => loadHubSpotConfig({ HUBSPOT_SYNC: "on", HUBSPOT_TOKEN: "your-hubspot-service-key" }), /HUBSPOT_TOKEN/, "the .env.example placeholder doesn't count");
  assert.equal(loadHubSpotConfig({ HUBSPOT_DEAL_STAGE: "appointmentscheduled" }).dealStage, "appointmentscheduled");
});

// --- The HTTP client and setup, with a fake fetch ----------------------------------------------

function fakeFetch(responses: { status: number; body?: unknown }[]) {
  const calls: { url: string; method: string; auth: string; body?: any }[] = [];
  const fetcher: Fetch = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : undefined });
    const r = responses.shift() ?? { status: 500 };
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  };
  return { fetcher, calls };
}

test("HubSpotApi: upsert by whatsapp_number, deal and note associated to the contact, Bearer token", async () => {
  const f = fakeFetch([{ status: 200, body: { results: [{ id: "7" }] } }, { status: 201, body: { id: "8" } }, { status: 201, body: { id: "9" } }]);
  const api = new HubSpotApi("pat-test", f.fetcher);
  assert.equal(await api.upsertContact(CUSTOMER, { phone: "+1" }), "7");
  assert.equal(await api.createDeal("7", { dealname: "x" }), "8");
  await api.addNote("7", "Owner reply sent on WhatsApp", START);
  assert.deepEqual(
    f.calls.map((c) => `${c.method} ${c.url}`),
    [
      "POST https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert",
      "POST https://api.hubapi.com/crm/v3/objects/deals",
      "POST https://api.hubapi.com/crm/v3/objects/notes",
    ],
  );
  assert.ok(f.calls.every((c) => c.auth === "Bearer pat-test"));
  assert.deepEqual(f.calls[0].body, { inputs: [{ idProperty: "whatsapp_number", id: CUSTOMER, properties: { phone: "+1" } }] });
  assert.deepEqual(f.calls[1].body.associations, [{ to: { id: "7" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 3 }] }]);
  assert.deepEqual(f.calls[2].body, {
    properties: { hs_timestamp: START.toISOString(), hs_note_body: "Owner reply sent on WhatsApp" },
    associations: [{ to: { id: "7" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] }],
  });
  const bad = new HubSpotApi("pat-test", fakeFetch([{ status: 403 }]).fetcher);
  await assert.rejects(bad.addNote("7", "x", START), (e: unknown) => e instanceof HubSpotError && e.code === "403" && !e.retryable);
});

test("hubspot:setup creates both properties (or finds them) and checks Lead status and the deal stage", async () => {
  const leadStatus = { options: Object.values(LEAD_STATUS).map((value) => ({ value })) };
  const pipelines = { results: [{ id: "default", label: "Sales Pipeline", stages: [{ id: "qualifiedtobuy", label: "Qualified to buy" }] }] };
  const ok = fakeFetch([{ status: 201 }, { status: 409 }, { status: 200, body: leadStatus }, { status: 200, body: pipelines }]);
  const lines: string[] = [];
  assert.equal(await runSetup(new HubSpotApi("t", ok.fetcher), { pipeline: "default", dealStage: "qualifiedtobuy" }, (l) => lines.push(l)), true);
  assert.equal(ok.calls[0].body.name, "lead_bucket");
  assert.deepEqual(ok.calls[0].body.options.map((o: { value: string }) => o.value), ["hot", "warm", "lukewarm", "cold", "not_interested"]);
  assert.equal(ok.calls[1].body.hasUniqueValue, true);
  assert.match(lines.join("\n"), /already exists[\s\S]*Sales Pipeline" at stage "Qualified to buy"[\s\S]*All set/);

  const missing = fakeFetch([{ status: 201 }, { status: 201 }, { status: 200, body: { options: [{ value: "OPEN_DEAL" }] } }, { status: 200, body: pipelines }]);
  const out: string[] = [];
  assert.equal(await runSetup(new HubSpotApi("t", missing.fetcher), { pipeline: "default", dealStage: "closedwon" }, (l) => out.push(l)), false);
  assert.match(out.join("\n"), /missing IN_PROGRESS \(for warm\)/);
  assert.match(out.join("\n"), /no stage "closedwon"\. Set HUBSPOT_DEAL_STAGE to one of: qualifiedtobuy \(Qualified to buy\)/);
});
