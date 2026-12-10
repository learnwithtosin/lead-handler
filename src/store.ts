// SQLite storage (data/lead-handler.db, ignored by git): conversations, messages, decisions, the owner queue,
// seen message IDs, and the owner's WhatsApp chat with the server (Stage 4). The customer's number is stored once, in conversations.wa_id, because it's needed to reply.
// Times are ISO strings (UTC). Old conversations are deleted after RETENTION_DAYS (see deleteOlderThan).
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export const DEFAULT_DB = "data/lead-handler.db";

export type Role = "customer" | "business";

export interface ConversationRow {
  id: number;
  wa_id: string;
  name: string | null;
  created_at: string;
  /** Last activity (any message). Retention is counted from here. */
  updated_at: string;
  /** HubSpot record IDs once synced (Stage 6): one contact, and at most one deal, per conversation. */
  hubspot_contact_id: string | null;
  hubspot_deal_id: string | null;
}

export interface MessageRow {
  id: number;
  conversation_id: number;
  wa_message_id: string | null;
  role: Role;
  kind: "text" | "non_text";
  type: string;
  text: string | null;
  at: string;
  /** Customer messages: 1 once a decision covered them. */
  processed: number;
  /** Business messages: "dry-run" or "live". */
  send_mode: string | null;
  /** Customer photos, voice notes...: Meta's media ID, for forwarding to the owner. */
  media_id: string | null;
}

/** handoff: the owner replies themselves. draft: a checked draft waiting for approval. needs_template: 24h window closed. */
export type QueueKind = "handoff" | "draft" | "needs_template";

/**
 * How an item was closed: sent (the draft, as is), edited (the owner's text), skipped, superseded (a newer item replaced it),
 * yes_free / no_booked (the owner answered an availability question with a button).
 */
export type Resolution = "sent" | "edited" | "skipped" | "superseded" | "yes_free" | "no_booked";
/**
 * Whether the owner was told on WhatsApp.
 * needs_owner_template: the owner's 24h window was closed (sent when they next write).
 */
export type NudgeStatus = "sent" | "needs_owner_template" | "failed" | "not_configured";

export interface QueueRow {
  id: number;
  conversation_id: number;
  kind: QueueKind;
  code: string;
  reason: string;
  bucket: string | null;
  next_step: string | null;
  draft: string | null;
  /** JSON array of guard flags. */
  flags: string;
  status: "open" | "done";
  created_at: string;
  nudge_status: NudgeStatus | null;
  nudged_at: string | null;
  resolution: Resolution | null;
  closed_at: string | null;
  /** The owner's last edit that failed the checks, waiting for "force N". */
  pending_edit: string | null;
  name: string | null;
  wa_id: string;
}

export interface OwnerChatRow {
  id: number;
  direction: "in" | "out";
  text: string;
  at: string;
  item_id: number | null;
  /** Our message's WhatsApp ID (outgoing) or theirs (incoming): how a swipe-reply finds its item. */
  wa_message_id: string | null;
  /** Outgoing button messages: JSON array of button IDs, so a swiped "1/2/3" picks from that message. */
  buttons: string | null;
}

export interface DecisionInput {
  action: "sent" | "queued" | "superseded" | "no_reply_needed";
  kind?: QueueKind;
  code?: string;
  bucket?: string;
  objection?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  wa_id TEXT NOT NULL UNIQUE,
  name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  wa_message_id TEXT,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  at TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  send_mode TEXT
);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, at, id);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  action TEXT NOT NULL,
  kind TEXT,
  code TEXT,
  bucket TEXT,
  objection TEXT
);
CREATE TABLE IF NOT EXISTS owner_queue (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  decision_id INTEGER REFERENCES decisions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  bucket TEXT,
  next_step TEXT,
  draft TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_messages (
  wa_message_id TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_chat (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  item_id INTEGER
);
`;

/** Columns added after a table was first created; existing databases get them on startup. */
const ADDED_COLUMNS: Record<string, string[]> = {
  conversations: ["hubspot_contact_id TEXT", "hubspot_deal_id TEXT"],
  messages: ["media_id TEXT"],
  owner_queue: ["nudge_status TEXT", "nudged_at TEXT", "resolution TEXT", "closed_at TEXT", "pending_edit TEXT"],
  owner_chat: ["wa_message_id TEXT", "buttons TEXT"],
};

const QUEUE_SELECT = "SELECT q.*, c.name, c.wa_id FROM owner_queue q JOIN conversations c ON c.id = q.conversation_id";

export class Store {
  readonly db: Database.Database;

  /** path ":memory:" for tests. */
  constructor(path = DEFAULT_DB) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    if (path !== ":memory:") this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
      const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      for (const column of columns) {
        if (!have.has(column.split(" ")[0])) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS owner_chat_by_wa_id ON owner_chat (wa_message_id)");
  }

  /** Records a WhatsApp message ID. Returns false if it was already seen (a duplicate delivery). */
  markSeen(waMessageId: string, now: Date): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO seen_messages (wa_message_id, seen_at) VALUES (?, ?)").run(waMessageId, now.toISOString());
    return result.changes === 1;
  }

  /** The conversation for this number (created if new); updates the name and last activity. Returns its id. */
  upsertConversation(waId: string, name: string | undefined, now: Date): number {
    const iso = now.toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO conversations (wa_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(wa_id) DO UPDATE SET name = COALESCE(excluded.name, name), updated_at = excluded.updated_at
         RETURNING id`,
      )
      .get(waId, name ?? null, iso, iso) as { id: number };
    return row.id;
  }

  /** Remembers the HubSpot contact / deal for a conversation, so neither is created twice. */
  setHubSpotIds(id: number, ids: { contactId?: string; dealId?: string }): void {
    if (ids.contactId) this.db.prepare("UPDATE conversations SET hubspot_contact_id = ? WHERE id = ?").run(ids.contactId, id);
    if (ids.dealId) this.db.prepare("UPDATE conversations SET hubspot_deal_id = ? WHERE id = ?").run(ids.dealId, id);
  }

  conversation(id: number): ConversationRow | undefined {
    return this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  }

  addMessage(
    conversationId: number,
    m: { role: Role; kind: "text" | "non_text"; type: string; text?: string; at: Date; waMessageId?: string; processed?: boolean; sendMode?: string; mediaId?: string },
  ): number {
    const result = this.db
      .prepare(
        `INSERT INTO messages (conversation_id, wa_message_id, role, kind, type, text, at, processed, send_mode, media_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(conversationId, m.waMessageId ?? null, m.role, m.kind, m.type, m.text ?? null, m.at.toISOString(), m.processed ? 1 : 0, m.sendMode ?? null, m.mediaId ?? null);
    this.db.prepare("UPDATE conversations SET updated_at = MAX(updated_at, ?) WHERE id = ?").run(m.at.toISOString(), conversationId);
    return Number(result.lastInsertRowid);
  }

  /** The conversation's messages, oldest first. */
  messages(conversationId: number): MessageRow[] {
    return this.db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY at, id").all(conversationId) as MessageRow[];
  }

  /** True if a customer message newer than upToId hasn't been processed yet. */
  hasUnprocessedAfter(conversationId: number, upToId: number): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'customer' AND processed = 0 AND id > ? LIMIT 1")
      .get(conversationId, upToId);
  }

  markProcessed(conversationId: number, upToId: number): void {
    this.db.prepare("UPDATE messages SET processed = 1 WHERE conversation_id = ? AND role = 'customer' AND id <= ?").run(conversationId, upToId);
  }

  /** Conversations with customer messages still waiting for a decision (e.g. after a restart). */
  pendingConversations(): number[] {
    const rows = this.db.prepare("SELECT DISTINCT conversation_id AS id FROM messages WHERE role = 'customer' AND processed = 0").all() as { id: number }[];
    return rows.map((r) => r.id);
  }

  addDecision(conversationId: number, d: DecisionInput, now: Date): number {
    const result = this.db
      .prepare("INSERT INTO decisions (conversation_id, created_at, action, kind, code, bucket, objection) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(conversationId, now.toISOString(), d.action, d.kind ?? null, d.code ?? null, d.bucket ?? null, d.objection ?? null);
    return Number(result.lastInsertRowid);
  }

  decisions(conversationId: number): (DecisionInput & { id: number })[] {
    return this.db.prepare("SELECT * FROM decisions WHERE conversation_id = ? ORDER BY id").all(conversationId) as (DecisionInput & { id: number })[];
  }

  addQueueItem(
    conversationId: number,
    decisionId: number,
    item: { kind: QueueKind; code: string; reason: string; bucket?: string; nextStep?: string; draft?: string; flags: string[] },
    now: Date,
  ): number {
    const result = this.db
      .prepare(
        `INSERT INTO owner_queue (conversation_id, decision_id, kind, code, reason, bucket, next_step, draft, flags, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(conversationId, decisionId, item.kind, item.code, item.reason, item.bucket ?? null, item.nextStep ?? null, item.draft ?? null, JSON.stringify(item.flags), now.toISOString());
    return Number(result.lastInsertRowid);
  }

  /** Open queue items, oldest first, with the customer's name and number (for the owner only). */
  openQueue(): QueueRow[] {
    return this.db.prepare(`${QUEUE_SELECT} WHERE q.status = 'open' ORDER BY q.id`).all() as QueueRow[];
  }

  queueItem(id: number): QueueRow | undefined {
    return this.db.prepare(`${QUEUE_SELECT} WHERE q.id = ?`).get(id) as QueueRow | undefined;
  }

  /** Closes an open item. Returns false if it was already closed. */
  closeQueueItem(id: number, resolution: Resolution, now: Date): boolean {
    const result = this.db
      .prepare("UPDATE owner_queue SET status = 'done', resolution = ?, closed_at = ?, pending_edit = NULL WHERE id = ? AND status = 'open'")
      .run(resolution, now.toISOString(), id);
    return result.changes === 1;
  }

  /** Closes the conversation's open items as superseded (a newer result replaces them). Returns their ids. */
  supersedeOpen(conversationId: number, now: Date): number[] {
    const rows = this.db
      .prepare(
        "UPDATE owner_queue SET status = 'done', resolution = 'superseded', closed_at = ?, pending_edit = NULL WHERE conversation_id = ? AND status = 'open' RETURNING id",
      )
      .all(now.toISOString(), conversationId) as { id: number }[];
    return rows.map((r) => r.id);
  }

  /** The newest open item, if any (a bare button ID from the simulator means this one). */
  newestOpen(): QueueRow | undefined {
    return this.db.prepare(`${QUEUE_SELECT} WHERE q.status = 'open' ORDER BY q.id DESC LIMIT 1`).get() as QueueRow | undefined;
  }

  openCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM owner_queue WHERE status = 'open'").get() as { n: number }).n;
  }

  setNudgeStatus(id: number, status: NudgeStatus, now: Date): void {
    this.db.prepare("UPDATE owner_queue SET nudge_status = ?, nudged_at = ? WHERE id = ?").run(status, status === "sent" ? now.toISOString() : null, id);
  }

  setPendingEdit(id: number, text: string | null): void {
    this.db.prepare("UPDATE owner_queue SET pending_edit = ? WHERE id = ?").run(text, id);
  }

  /** Open items the owner hasn't been told about yet (their window was closed, or the nudge failed), oldest first. */
  waitingNudges(): QueueRow[] {
    return this.db
      .prepare(`${QUEUE_SELECT} WHERE q.status = 'open' AND q.nudge_status IN ('needs_owner_template', 'failed') ORDER BY q.id`)
      .all() as QueueRow[];
  }

  /** Small owner settings kept across restarts (the current item, what the owner is typing, the last buttons). */
  ownerState(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM owner_state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setOwnerState(key: string, value: string | undefined): void {
    if (value === undefined) this.db.prepare("DELETE FROM owner_state WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO owner_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** When the owner last wrote to the business number (their own 24-hour window). */
  ownerLastAt(): Date | undefined {
    const value = this.ownerState("last_owner_message_at");
    return value ? new Date(value) : undefined;
  }

  setOwnerLastAt(at: Date): void {
    const previous = this.ownerLastAt();
    if (previous && previous >= at) return;
    this.setOwnerState("last_owner_message_at", at.toISOString());
  }

  addOwnerChat(direction: "in" | "out", text: string, at: Date, itemId?: number, extra: { waMessageId?: string; buttons?: string[] } = {}): void {
    this.db
      .prepare("INSERT INTO owner_chat (direction, text, at, item_id, wa_message_id, buttons) VALUES (?, ?, ?, ?, ?, ?)")
      .run(direction, text, at.toISOString(), itemId ?? null, extra.waMessageId ?? null, extra.buttons ? JSON.stringify(extra.buttons) : null);
  }

  /** Our message to the owner with this WhatsApp ID (what a swipe-reply points at). */
  ownerChatByWaId(waMessageId: string): OwnerChatRow | undefined {
    return this.db.prepare("SELECT * FROM owner_chat WHERE wa_message_id = ? AND direction = 'out'").get(waMessageId) as OwnerChatRow | undefined;
  }

  /** The latest owner chat lines, oldest first. */
  ownerChat(limit = 10): OwnerChatRow[] {
    return (this.db.prepare("SELECT * FROM owner_chat ORDER BY id DESC LIMIT ?").all(limit) as OwnerChatRow[]).reverse();
  }

  /** Deletes conversations with no activity since the cutoff (with their messages, decisions and queue items), and older owner chat. */
  deleteOlderThan(cutoff: Date): number {
    const iso = cutoff.toISOString();
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM seen_messages WHERE seen_at < ?").run(iso);
      this.db.prepare("DELETE FROM owner_chat WHERE at < ?").run(iso);
      return this.db.prepare("DELETE FROM conversations WHERE updated_at < ?").run(iso).changes;
    })();
  }

  close(): void {
    this.db.close();
  }
}
