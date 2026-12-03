// SQLite storage (data/lead-handler.db, ignored by git): conversations, messages, decisions, the owner queue
// and seen message IDs. The customer's number is stored once, in conversations.wa_id, because it's needed to reply.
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
}

/** handoff: the owner replies themselves. draft: a checked draft waiting for approval. needs_template: 24h window closed. */
export type QueueKind = "handoff" | "draft" | "needs_template";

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
  name: string | null;
  wa_id: string;
}

export interface DecisionInput {
  action: "sent" | "queued" | "superseded";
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
`;

export class Store {
  readonly db: Database.Database;

  /** path ":memory:" for tests. */
  constructor(path = DEFAULT_DB) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    if (path !== ":memory:") this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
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

  conversation(id: number): ConversationRow | undefined {
    return this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  }

  addMessage(
    conversationId: number,
    m: { role: Role; kind: "text" | "non_text"; type: string; text?: string; at: Date; waMessageId?: string; processed?: boolean; sendMode?: string },
  ): number {
    const result = this.db
      .prepare(
        `INSERT INTO messages (conversation_id, wa_message_id, role, kind, type, text, at, processed, send_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(conversationId, m.waMessageId ?? null, m.role, m.kind, m.type, m.text ?? null, m.at.toISOString(), m.processed ? 1 : 0, m.sendMode ?? null);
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
    return this.db
      .prepare(
        `SELECT q.*, c.name, c.wa_id FROM owner_queue q JOIN conversations c ON c.id = q.conversation_id
         WHERE q.status = 'open' ORDER BY q.id`,
      )
      .all() as QueueRow[];
  }

  /** Deletes conversations with no activity since the cutoff (with their messages, decisions and queue items). */
  deleteOlderThan(cutoff: Date): number {
    const iso = cutoff.toISOString();
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM seen_messages WHERE seen_at < ?").run(iso);
      return this.db.prepare("DELETE FROM conversations WHERE updated_at < ?").run(iso).changes;
    })();
  }

  close(): void {
    this.db.close();
  }
}
