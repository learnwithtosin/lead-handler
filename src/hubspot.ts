// HubSpot sync (Stage 6): every conversation shows up in the business's HubSpot as a contact with its lead bucket,
// hot leads get one deal, and each reply that goes out adds a short note (who sent it and the bucket, never the text).
// Runs after WhatsApp is done and never blocks it: one sync at a time per conversation, one retry, then a log line.
// Only with HUBSPOT_SYNC=on and SEND_MODE=live, so simulator customers never reach the real CRM.
// Logs: hubspot_sync conv=N step=contact|deal|note result=ok|failed code=<http status|timeout|network>. No text or numbers.
// TODO: a persisted outbox, so syncs still pending when the server restarts aren't lost (see SPEC.md).
import { ConfigError, envValue, logLine, type Env, type Logger } from "./llm.js";
import type { Store } from "./store.js";

export const API_BASE = "https://api.hubapi.com";
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = 3_000;

/** Our custom contact properties, created by npm run hubspot:setup. */
export const PROP = { bucket: "lead_bucket", whatsapp: "whatsapp_number" } as const;
export const BUCKETS = ["hot", "warm", "lukewarm", "cold", "not_interested"] as const;
export type Bucket = (typeof BUCKETS)[number];

/** Our bucket -> HubSpot's built-in Lead status (hs_lead_status) internal value. */
export const LEAD_STATUS: Record<Bucket, string> = {
  hot: "OPEN_DEAL",
  warm: "IN_PROGRESS",
  lukewarm: "BAD_TIMING",
  cold: "ATTEMPTED_TO_CONTACT",
  not_interested: "UNQUALIFIED",
};

/** HubSpot-defined association type IDs. */
const ASSOC = { noteToContact: 202, dealToContact: 3 } as const;

// --- Config --------------------------------------------------------------------

export interface HubSpotConfig {
  /** HUBSPOT_SYNC=on. Syncs only if sendMode is also live. */
  enabled: boolean;
  token?: string;
  pipeline: string;
  dealStage: string;
}

/** HUBSPOT_SYNC (off by default), HUBSPOT_TOKEN, HUBSPOT_PIPELINE, HUBSPOT_DEAL_STAGE. Throws ConfigError. */
export function loadHubSpotConfig(env: Env = process.env): HubSpotConfig {
  const raw = (envValue(env, "HUBSPOT_SYNC") ?? "off").toLowerCase();
  if (raw !== "on" && raw !== "off") throw new ConfigError(`HUBSPOT_SYNC in .env must be on or off (got "${raw}").`);
  const token = envValue(env, "HUBSPOT_TOKEN");
  if (raw === "on" && !token) throw new ConfigError("HUBSPOT_SYNC=on needs HUBSPOT_TOKEN in .env (your HubSpot service key).");
  return {
    enabled: raw === "on",
    token,
    pipeline: envValue(env, "HUBSPOT_PIPELINE") ?? "default",
    dealStage: envValue(env, "HUBSPOT_DEAL_STAGE") ?? "qualifiedtobuy",
  };
}

// --- Client ----------------------------------------------------------------------

/** A failed HubSpot call. code: the HTTP status, or "timeout" / "network". */
export class HubSpotError extends Error {
  constructor(readonly code: string) {
    super(`HubSpot request failed (${code})`);
  }
  /** Worth one more try: rate limit, server error, timeout, network. Not: bad token, missing scope, bad request. */
  get retryable(): boolean {
    return this.code === "429" || this.code === "timeout" || this.code === "network" || this.code.startsWith("5");
  }
}

/** What the sync needs from HubSpot. The real one is HubSpotApi; tests use a fake. */
export interface Crm {
  /** Creates or updates the contact whose whatsapp_number is waNumber. Returns its HubSpot ID. */
  upsertContact(waNumber: string, properties: Record<string, string>): Promise<string>;
  /** Creates a deal associated with the contact. Returns its HubSpot ID. */
  createDeal(contactId: string, properties: Record<string, string>): Promise<string>;
  /** Adds a note to the contact. */
  addNote(contactId: string, body: string, at: Date): Promise<void>;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export class HubSpotApi implements Crm {
  constructor(
    private readonly token: string,
    private readonly fetcher: Fetch = fetch as unknown as Fetch,
  ) {}

  async request(method: string, path: string, body?: unknown): Promise<any> {
    let res: Awaited<ReturnType<Fetch>>;
    try {
      res = await this.fetcher(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new HubSpotError((err as Error)?.name === "TimeoutError" ? "timeout" : "network");
    }
    if (!res.ok) throw new HubSpotError(String(res.status));
    return res.status === 204 ? undefined : res.json();
  }

  async upsertContact(waNumber: string, properties: Record<string, string>): Promise<string> {
    const out = await this.request("POST", "/crm/v3/objects/contacts/batch/upsert", {
      inputs: [{ idProperty: PROP.whatsapp, id: waNumber, properties }],
    });
    const id = out?.results?.[0]?.id;
    if (!id) throw new HubSpotError("no_id");
    return String(id);
  }

  async createDeal(contactId: string, properties: Record<string, string>): Promise<string> {
    const out = await this.request("POST", "/crm/v3/objects/deals", {
      properties,
      associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.dealToContact }] }],
    });
    if (!out?.id) throw new HubSpotError("no_id");
    return String(out.id);
  }

  async addNote(contactId: string, body: string, at: Date): Promise<void> {
    await this.request("POST", "/crm/v3/objects/notes", {
      properties: { hs_timestamp: at.toISOString(), hs_note_body: body },
      associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.noteToContact }] }],
    });
  }
}

// --- Packages from the profile -------------------------------------------------------

export interface ProfilePackage {
  name: string;
  /** Naira, whole number. */
  price?: number;
}

/** The "Packages that exist" list: "1. **Mini Portrait (placeholder):** ... ₦60,000" -> Mini Portrait, 60000. */
export function profilePackages(profile: string): ProfilePackage[] {
  const section = /^##\s*Packages[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(profile)?.[1] ?? "";
  const out: ProfilePackage[] = [];
  for (const line of section.split("\n")) {
    const m = /^\s*(?:\d+[.)]|[-*])\s*\*\*([^*:]+?)(?:\s*\([^)]*\))?\s*:?\s*\*\*/.exec(line);
    if (!m) continue;
    const amounts = [...line.matchAll(/₦\s?([\d,]+)/g)].map((a) => Number(a[1].replace(/,/g, "")));
    out.push({ name: m[1].trim(), price: amounts.at(-1) });
  }
  return out;
}

/** The package named most recently in these texts (newest last), if any. */
export function packageMentioned(texts: string[], packages: ProfilePackage[]): ProfilePackage | undefined {
  for (const text of [...texts].reverse()) {
    const lower = text.toLowerCase();
    let best: { pkg: ProfilePackage; at: number } | undefined;
    for (const pkg of packages) {
      const at = lower.lastIndexOf(pkg.name.toLowerCase());
      if (at >= 0 && (!best || at > best.at)) best = { pkg, at };
    }
    if (best) return best.pkg;
  }
  return undefined;
}

// --- Sync ------------------------------------------------------------------------------

/** sent: a reply went out (auto: the bot; owner: the owner, including Yes, free / No, booked). */
export interface SyncEvent {
  bucket?: string;
  sent?: "auto" | "owner";
}

/** What the app calls after each decision. Never throws and never waits for HubSpot. */
export interface CrmSync {
  after(conv: number, event: SyncEvent): void;
  idle(): Promise<void>;
}

export const NO_SYNC: CrmSync = { after: () => {}, idle: async () => {} };

export interface HubSpotSyncDeps {
  crm: Crm;
  store: Store;
  profile: string;
  log: Logger;
  pipeline: string;
  dealStage: string;
  now?: () => Date;
  /** The pause before the one retry. Tests pass one that doesn't wait. */
  sleep?: (ms: number) => Promise<void>;
}

const isBucket = (b: string | undefined): b is Bucket => !!b && (BUCKETS as readonly string[]).includes(b);

/** "Auto-reply sent on WhatsApp · lead: warm". No message text. */
export function noteBody(sent: "auto" | "owner", bucket: string | undefined): string {
  return `${sent === "auto" ? "Auto-reply" : "Owner reply"} sent on WhatsApp${isBucket(bucket) ? ` · lead: ${bucket}` : ""}`;
}

export class HubSpotSync implements CrmSync {
  private readonly chains = new Map<number, Promise<void>>();
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: HubSpotSyncDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  after(conv: number, event: SyncEvent): void {
    const at = this.now(); // the note's time is when it happened, not when HubSpot was reached
    const run = (this.chains.get(conv) ?? Promise.resolve())
      .then(() => this.sync(conv, event, at))
      .catch((err) => logLine(this.deps.log, "hubspot_sync", { conv, step: "error", result: "failed", code: err instanceof HubSpotError ? err.code : "error" }))
      .finally(() => {
        if (this.chains.get(conv) === run) this.chains.delete(conv);
      });
    this.chains.set(conv, run);
  }

  async idle(): Promise<void> {
    while (this.chains.size) await Promise.all(this.chains.values());
  }

  private async sync(conv: number, event: SyncEvent, at: Date): Promise<void> {
    const { store, crm } = this.deps;
    const row = store.conversation(conv);
    if (!row) return;
    const bucket = isBucket(event.bucket) ? event.bucket : undefined;
    let contactId = row.hubspot_contact_id ?? undefined;

    // Owner sends only add a note (the decision before it already set the bucket), unless the contact isn't there yet.
    if (!contactId || event.sent !== "owner") {
      const props: Record<string, string> = { phone: `+${row.wa_id}` };
      if (bucket) {
        props[PROP.bucket] = bucket;
        props.hs_lead_status = LEAD_STATUS[bucket];
      }
      if (!contactId && row.name) {
        // Names only on the first sync, so names edited in HubSpot are never overwritten.
        const [first, ...rest] = row.name.trim().split(/\s+/);
        props.firstname = first;
        if (rest.length) props.lastname = rest.join(" ");
      }
      const id = await this.step(conv, "contact", () => crm.upsertContact(row.wa_id, props));
      if (!id) return; // nothing else can be attached without the contact
      if (id !== contactId) store.setHubSpotIds(conv, { contactId: id });
      contactId = id;
    }

    if (bucket === "hot" && !row.hubspot_deal_id) {
      const pkg = packageMentioned(this.texts(conv), profilePackages(this.deps.profile));
      const who = row.name?.trim() || `WhatsApp +${row.wa_id}`;
      const props: Record<string, string> = {
        dealname: pkg ? `${who} – ${pkg.name}` : who,
        pipeline: this.deps.pipeline,
        dealstage: this.deps.dealStage,
      };
      if (pkg?.price) {
        props.amount = String(pkg.price);
        props.deal_currency_code = "NGN";
      }
      const dealId = await this.step(conv, "deal", () => crm.createDeal(contactId!, props));
      if (dealId) store.setHubSpotIds(conv, { dealId });
    }

    if (event.sent) await this.step(conv, "note", () => crm.addNote(contactId!, noteBody(event.sent!, event.bucket), at));
  }

  /** Customer messages then the latest business reply, oldest first: where a package name is looked for. */
  private texts(conv: number): string[] {
    const messages = this.deps.store.messages(conv);
    const customer = messages.filter((m) => m.role === "customer").map((m) => m.text ?? "");
    const reply = messages.filter((m) => m.role === "business").at(-1)?.text;
    // The customer's own words win; the reply is only a fallback ("Our Mini Portrait is ₦60,000").
    return [...(reply ? [reply] : []), ...customer];
  }

  /** Runs one HubSpot call, retrying once if worth it. Logs the result (codes only). */
  private async step<T>(conv: number, step: string, call: () => Promise<T>): Promise<T | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await call();
        logLine(this.deps.log, "hubspot_sync", { conv, step, result: "ok", attempt: attempt > 1 ? attempt : undefined });
        return out;
      } catch (err) {
        const e = err instanceof HubSpotError ? err : new HubSpotError("error");
        if (attempt === 1 && e.retryable) {
          await this.sleep(RETRY_AFTER_MS);
          continue;
        }
        logLine(this.deps.log, "hubspot_sync", { conv, step, result: "failed", code: e.code });
        return undefined;
      }
    }
  }
}
