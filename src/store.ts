import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type {
  AntigravityHandoff,
  ChatType,
  DigestItem,
  HandoffStatus,
  IncomingMessage,
  StoredMessage,
  Urgency,
} from "./types.js";

export interface FollowUpEntry {
  chatId: string;
  altChatId?: string;
  chatName: string;
  expiresAt: number;
  createdAt: number;
}

interface FollowUpRow {
  chat_id: string;
  alt_chat_id: string | null;
  chat_name: string;
  expires_at: number;
  created_at: number;
}

interface MessageRow {
  id: string;
  chat_id: string;
  sender_name: string;
  from_me: number;
  timestamp: number;
  text: string;
}

interface DigestRow {
  id: number;
  chat_id: string;
  chat_name: string;
  sender_name: string;
  urgency: Exclude<Urgency, "ignore">;
  chat_type: ChatType | null;
  needs_reply: number;
  summary: string;
  image_note: string | null;
  suggested_action: string | null;
  reply_draft: string | null;
  needs_manual_check: number;
  message_timestamp: number;
  created_at: number;
}

interface HandoffRow {
  id: number;
  chat_id: string;
  chat_name: string;
  sender_name: string;
  summary: string;
  suggested_action: string | null;
  check_focus: string | null;
  prompt_text: string;
  status: HandoffStatus;
  created_at: number;
  picked_at: number | null;
}

export class Store {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        from_me INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
        ON messages (chat_id, timestamp DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS digest_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        chat_name TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        urgency TEXT NOT NULL,
        chat_type TEXT,
        needs_reply INTEGER NOT NULL,
        summary TEXT NOT NULL,
        image_note TEXT,
        suggested_action TEXT,
        reply_draft TEXT,
        needs_manual_check INTEGER NOT NULL DEFAULT 0,
        message_timestamp INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_digest_pending
        ON digest_queue (sent_at, created_at);

      CREATE TABLE IF NOT EXISTS followups (
        chat_id TEXT PRIMARY KEY,
        alt_chat_id TEXT,
        chat_name TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_followups_expires
        ON followups (expires_at);

      CREATE TABLE IF NOT EXISTS antigravity_handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        chat_name TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        suggested_action TEXT,
        check_focus TEXT,
        prompt_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'saved',
        created_at INTEGER NOT NULL,
        picked_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_handoffs_status_created
        ON antigravity_handoffs (status, created_at);
    `);

    // Safe additive migration for pre-existing watcher.db files.
    const cols = this.db.prepare(`PRAGMA table_info(digest_queue)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "chat_type")) {
      this.db.exec(`ALTER TABLE digest_queue ADD COLUMN chat_type TEXT`);
    }
  }

  /**
   * Stores only plain text metadata. Any RAM `image` buffer on IncomingMessage is strictly ignored.
   */
  saveIncomingMessage(msg: IncomingMessage, canonicalChatId: string = msg.chatId): void {
    const safeText = typeof msg.text === "string" ? msg.text : "";
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO messages (id, chat_id, sender_name, from_me, timestamp, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      msg.id,
      canonicalChatId,
      msg.fromMe ? "Saya" : msg.senderName,
      msg.fromMe ? 1 : 0,
      msg.timestamp,
      safeText,
      Date.now(),
    );
  }

  updateMessageText(id: string, chatId: string, text: string): void {
    const stmt = this.db.prepare(`
      UPDATE messages SET text = ? WHERE id = ? AND chat_id = ?
    `);
    stmt.run(typeof text === "string" ? text : "", id, chatId);
  }

  /**
   * Returns up to `limit` most recent messages in chronological order (oldest -> newest).
   */
  getRecentMessages(chatId: string, limit: number): StoredMessage[] {
    if (limit <= 0) return [];
    const stmt = this.db.prepare(`
      SELECT id, chat_id, sender_name, from_me, timestamp, text
      FROM messages
      WHERE chat_id = ?
      ORDER BY timestamp DESC, created_at DESC
      LIMIT ?
    `);
    const rows = stmt.all(chatId, limit) as MessageRow[];
    return rows.reverse().map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      senderName: row.sender_name,
      fromMe: row.from_me === 1,
      timestamp: row.timestamp,
      text: row.text,
    }));
  }

  getLatestMessage(chatId: string): StoredMessage | null {
    const [latest] = this.getRecentMessages(chatId, 1);
    return latest ?? null;
  }

  enqueueDigest(item: Omit<DigestItem, "id" | "createdAt">): number {
    const stmt = this.db.prepare(`
      INSERT INTO digest_queue (
        chat_id, chat_name, sender_name, urgency, chat_type, needs_reply, summary,
        image_note, suggested_action, reply_draft, needs_manual_check,
        message_timestamp, created_at, sent_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    const result = stmt.run(
      item.chatId,
      item.chatName,
      item.senderName,
      item.urgency,
      item.chatType ?? "client",
      item.needsReply ? 1 : 0,
      item.summary,
      item.imageNote ?? null,
      item.suggestedAction ?? null,
      item.replyDraft ?? null,
      item.needsManualCheck ? 1 : 0,
      item.messageTimestamp,
      Date.now(),
    );
    return Number(result.lastInsertRowid);
  }

  getPendingDigest(): DigestItem[] {
    const stmt = this.db.prepare(`
      SELECT
        id, chat_id, chat_name, sender_name, urgency, chat_type, needs_reply, summary,
        image_note, suggested_action, reply_draft, needs_manual_check,
        message_timestamp, created_at
      FROM digest_queue
      WHERE sent_at IS NULL
      ORDER BY created_at ASC, id ASC
    `);
    const rows = stmt.all() as DigestRow[];
    return rows.map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      chatName: row.chat_name,
      senderName: row.sender_name,
      urgency: row.urgency,
      chatType: row.chat_type ?? undefined,
      needsReply: row.needs_reply === 1,
      summary: row.summary,
      imageNote: row.image_note ?? undefined,
      suggestedAction: row.suggested_action ?? undefined,
      replyDraft: row.reply_draft ?? undefined,
      needsManualCheck: row.needs_manual_check === 1,
      messageTimestamp: row.message_timestamp,
      createdAt: row.created_at,
    }));
  }

  markDigestSent(ids: number[], sentAt: number = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(`UPDATE digest_queue SET sent_at = ? WHERE id = ?`);
    const tx = this.db.transaction((targetIds: number[]) => {
      for (const id of targetIds) {
        stmt.run(sentAt, id);
      }
    });
    tx(ids);
  }

  /**
   * Removes unsent digest items for a chat when the user has already replied (`fromMe: true`).
   */
  clearPendingDigestForChat(chatId: string): number {
    const stmt = this.db.prepare(`
      DELETE FROM digest_queue WHERE chat_id = ? AND sent_at IS NULL
    `);
    return stmt.run(chatId).changes;
  }

  upsertFollowUp(
    input: { chatId: string; altChatId?: string; chatName: string; expiresAt: number },
    nowMs: number = Date.now(),
  ): void {
    const stmt = this.db.prepare(`
      INSERT INTO followups (chat_id, alt_chat_id, chat_name, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        alt_chat_id = COALESCE(excluded.alt_chat_id, followups.alt_chat_id),
        chat_name = excluded.chat_name,
        expires_at = excluded.expires_at
    `);
    stmt.run(input.chatId, input.altChatId ?? null, input.chatName, input.expiresAt, nowMs);
  }

  getActiveFollowUp(
    chatId: string,
    altChatId?: string,
    nowMs: number = Date.now(),
  ): FollowUpEntry | null {
    const stmt = altChatId
      ? this.db.prepare(`
          SELECT chat_id, alt_chat_id, chat_name, expires_at, created_at
          FROM followups
          WHERE (chat_id = ? OR alt_chat_id = ? OR chat_id = ? OR alt_chat_id = ?)
            AND expires_at > ?
          ORDER BY expires_at DESC
          LIMIT 1
        `)
      : this.db.prepare(`
          SELECT chat_id, alt_chat_id, chat_name, expires_at, created_at
          FROM followups
          WHERE (chat_id = ? OR alt_chat_id = ?)
            AND expires_at > ?
          ORDER BY expires_at DESC
          LIMIT 1
        `);

    const row = (
      altChatId
        ? stmt.get(chatId, chatId, altChatId, altChatId, nowMs)
        : stmt.get(chatId, chatId, nowMs)
    ) as FollowUpRow | undefined;

    if (!row) return null;
    return {
      chatId: row.chat_id,
      altChatId: row.alt_chat_id ?? undefined,
      chatName: row.chat_name,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  deleteFollowUp(chatId: string, altChatId?: string): number {
    if (altChatId) {
      return this.db
        .prepare(`DELETE FROM followups WHERE chat_id = ? OR alt_chat_id = ? OR chat_id = ? OR alt_chat_id = ?`)
        .run(chatId, chatId, altChatId, altChatId).changes;
    }
    return this.db
      .prepare(`DELETE FROM followups WHERE chat_id = ? OR alt_chat_id = ?`)
      .run(chatId, chatId).changes;
  }

  createHandoff(
    input: Omit<AntigravityHandoff, "id" | "status" | "createdAt" | "pickedAt">,
    nowMs: number = Date.now(),
  ): number {
    const stmt = this.db.prepare(`
      INSERT INTO antigravity_handoffs (
        chat_id, chat_name, sender_name, summary, suggested_action,
        check_focus, prompt_text, status, created_at, picked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'saved', ?, NULL)
    `);
    const result = stmt.run(
      input.chatId,
      input.chatName,
      input.senderName,
      input.summary,
      input.suggestedAction ?? null,
      input.checkFocus ?? null,
      input.promptText,
      nowMs,
    );
    return Number(result.lastInsertRowid);
  }

  getHandoff(id: number): AntigravityHandoff | null {
    const row = this.db
      .prepare(`
        SELECT
          id, chat_id, chat_name, sender_name, summary, suggested_action,
          check_focus, prompt_text, status, created_at, picked_at
        FROM antigravity_handoffs
        WHERE id = ?
      `)
      .get(id) as HandoffRow | undefined;

    if (!row) return null;
    return {
      id: row.id,
      chatId: row.chat_id,
      chatName: row.chat_name,
      senderName: row.sender_name,
      summary: row.summary,
      suggestedAction: row.suggested_action ?? undefined,
      checkFocus: row.check_focus ?? undefined,
      promptText: row.prompt_text,
      status: row.status,
      createdAt: row.created_at,
      pickedAt: row.picked_at ?? undefined,
    };
  }

  prune(maxPerChat: number, retentionDays: number, nowMs: number = Date.now()): void {
    const cutoff = nowMs - retentionDays * 24 * 60 * 60 * 1000;

    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM messages WHERE timestamp < ?`).run(cutoff);

      const chats = this.db.prepare(`SELECT DISTINCT chat_id FROM messages`).all() as Array<{
        chat_id: string;
      }>;
      const deleteOverflow = this.db.prepare(`
        DELETE FROM messages
        WHERE chat_id = ?
          AND id NOT IN (
            SELECT id FROM messages
            WHERE chat_id = ?
            ORDER BY timestamp DESC, created_at DESC
            LIMIT ?
          )
      `);
      for (const { chat_id } of chats) {
        deleteOverflow.run(chat_id, chat_id, maxPerChat);
      }

      this.db.prepare(`DELETE FROM digest_queue WHERE sent_at IS NOT NULL AND sent_at < ?`).run(cutoff);
      this.db.prepare(`DELETE FROM followups WHERE expires_at < ?`).run(nowMs);
      this.db.prepare(`DELETE FROM antigravity_handoffs WHERE created_at < ?`).run(cutoff);
    });

    tx();
  }

  close(): void {
    this.db.close();
  }
}
