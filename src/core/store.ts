import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { usageTotals } from "./context";
import { isCompletedReply, type MessageTraceMeta, type UsageStatsSummary, type MessageRecord, type SessionRecord,
  type SessionListFilter, type SessionArchiveFilter, type SessionUpdatePatch } from "./types";

const SESSION_QUERY = `SELECT s.*, b.parent_id, b.message_id, b.inherited_count
  FROM sessions s LEFT JOIN branches b ON b.session_id = s.id`;

// Lowercase first to unify ß/ẞ. Finish in uppercase so Σ is independent of word position.
function foldCase(value: string) {
  return value.toLowerCase().toUpperCase();
}

function archiveCondition(archived: SessionArchiveFilter = "active") {
  return archived === "all" ? "1" : archived === "archived" ? "s.archived_at IS NOT NULL" : "s.archived_at IS NULL";
}

interface SessionRow {
  archived_at: number | null;
  group_name: string | null;
  parent_id: string | null;
  message_id: string;
  inherited_count: number;
  id: string;
  title: string;
  backend_id: string;
  model: string | null;
  cwd: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  backend_id: string | null;
  model: string | null;
  meta_json: string | null;
  created_at: number;
}

function parseMessageMeta(raw: string | null): MessageRecord["meta"] {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export class SessionStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        backend_id TEXT NOT NULL,
        model TEXT,
        cwd TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        group_name TEXT
      );
    `);
    const columns = this.db.query<{name:string}, []>("PRAGMA table_info(sessions)").all().map(c => c.name);
    if (!columns.includes("archived_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN archived_at INTEGER");
    if (!columns.includes("group_name")) this.db.exec("ALTER TABLE sessions ADD COLUMN group_name TEXT");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS branches (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        parent_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        inherited_count INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        backend_id TEXT,
        model TEXT,
        meta_json TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_created
        ON messages(session_id, created_at);

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  createSession(input: {
    title?: string;
    groupName?: string;
    backendId: string;
    model?: string;
    cwd: string;
  }): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: crypto.randomUUID(),
      title: input.title?.trim() || "New Session",
      backendId: input.backendId,
      model: input.model,
      cwd: input.cwd,
      groupName: input.groupName?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .query(
        `INSERT INTO sessions (id, title, backend_id, model, cwd, created_at, updated_at, group_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.title,
        record.backendId,
        record.model ?? null,
        record.cwd,
        record.createdAt,
        record.updatedAt,
        record.groupName ?? null,
      );
    return record;
  }

  listSessions(filter: SessionListFilter = {}): SessionRecord[] {
    const group = filter.group;
    const rows = this.db.query<SessionRow, string[]>(`
      ${SESSION_QUERY} WHERE ${archiveCondition(filter.archived)}${group ? " AND s.group_name = ?" : ""}
      ORDER BY s.updated_at DESC, s.rowid DESC
    `).all(...(group ? [group] : []));
    // SQLite lower() is ASCII-only. Match literal substrings, including % and _.
    const q = foldCase(filter.q?.trim() ?? "");
    const matches = q ? rows.filter(row =>
      [row.title, row.group_name, row.cwd].some(value => value !== null && foldCase(value).includes(q))
    ) : rows;
    return matches.map(this.mapSession);
  }

  listGroups(archived: SessionArchiveFilter = "active"): string[] {
    return this.db.query<{group_name:string}, []>(`
      SELECT DISTINCT s.group_name FROM sessions s
      WHERE ${archiveCondition(archived)} AND s.group_name <> '' ORDER BY s.group_name
    `).all().map(row => row.group_name);
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db
      .query<SessionRow, [string]>(`${SESSION_QUERY} WHERE s.id = ?`)
      .get(id);
    return row ? this.mapSession(row) : null;
  }

  branchSession(parentId: string, messageId: string, backendId: string): SessionRecord | "missing" | "invalid" {
    return this.db.transaction((): SessionRecord | "missing" | "invalid" => {
      const parent = this.getSession(parentId);
      if (!parent) return "missing";
      const history = this.listMessages(parentId);
      const index = history.findIndex(m => m.id === messageId);
      if (index < 0) return "missing";
      if (!isCompletedReply(history[index]!)) return "invalid";

      const child = this.createSession({
        title: "分支 · " + parent.title,
        cwd: parent.cwd,
        groupName: parent.groupName,
        backendId,
        model: backendId === parent.backendId ? parent.model : undefined,
      });
      const branch = { parentId, messageId, inheritedCount: index + 1 };
      this.db.query(`INSERT INTO branches (session_id, parent_id, message_id, inherited_count)
        VALUES (?, ?, ?, ?)`).run(child.id, parentId, messageId, branch.inheritedCount);
      const copy = this.db.query(`INSERT INTO messages
        (id, session_id, role, content, backend_id, model, meta_json, created_at)
        SELECT ?, ?, role, content, backend_id, model, meta_json, created_at FROM messages WHERE id = ?`);
      for (const message of history.slice(0, branch.inheritedCount)) {
        copy.run(crypto.randomUUID(), child.id, message.id);
      }
      return { ...child, branch };
    })();
  }

  updateSession(
    id: string,
    patch: SessionUpdatePatch,
  ): SessionRecord | null {
    const current = this.getSession(id);
    if (!current) return null;
    const updated: SessionRecord = {
      ...current,
      title: patch.title ?? current.title,
      backendId: patch.backendId ?? current.backendId,
      cwd: patch.cwd ?? current.cwd,
      groupName: "groupName" in patch ? patch.groupName?.trim() || undefined : current.groupName,
      archivedAt: patch.archived === undefined ? current.archivedAt
        : patch.archived ? current.archivedAt ?? Date.now() : undefined,
      model: patch.backendId && patch.backendId !== current.backendId
        ? patch.model : ("model" in patch ? patch.model : current.model),
      updatedAt: Date.now(),
    };
    this.db
      .query(
        `UPDATE sessions
         SET title = ?, backend_id = ?, model = ?, cwd = ?, updated_at = ?, archived_at = ?, group_name = ?
         WHERE id = ?`,
      )
      .run(
        updated.title,
        updated.backendId,
        updated.model ?? null,
        updated.cwd,
        updated.updatedAt,
        updated.archivedAt ?? null,
        updated.groupName ?? null,
        id,
      );
    return updated;
  }

  deleteSession(id: string): boolean {
    const res = this.db.query(`DELETE FROM sessions WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  appendMessage(input: {
    sessionId: string;
    role: "user" | "assistant" | "system";
    content: string;
    backendId?: string;
    model?: string;
    meta?: Record<string, unknown>;
  }): MessageRecord {
    const now = Date.now();
    const record: MessageRecord = {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      backendId: input.backendId,
      model: input.model,
      meta: input.meta,
      createdAt: now,
    };
    this.db
      .query(
        `INSERT INTO messages (id, session_id, role, content, backend_id, model, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.sessionId,
        record.role,
        record.content,
        record.backendId ?? null,
        record.model ?? null,
        record.meta ? JSON.stringify(record.meta) : null,
        record.createdAt,
      );
    this.db
      .query(`UPDATE sessions SET updated_at = ? WHERE id = ?`)
      .run(now, record.sessionId);
    return record;
  }

  listMessages(sessionId: string): MessageRecord[] {
    const rows = this.db
      .query<MessageRow, [string]>(
        `SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId);
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      backendId: row.backend_id ?? undefined,
      model: row.model ?? undefined,
      meta: parseMessageMeta(row.meta_json),
      createdAt: row.created_at,
    }));
  }

  getUsageStats(): UsageStatsSummary {
    // Rank the complete history before filtering roles. The inherited prefix includes user turns.
    const rows = this.db.query<Pick<MessageRow, "backend_id" | "meta_json">, []>(`
      WITH ranked AS (
        SELECT m.session_id, m.rowid AS message_row,
          ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.created_at ASC, m.rowid ASC) AS rn
        FROM messages m
      )
      SELECT m.backend_id, m.meta_json
      FROM ranked r JOIN messages m ON m.rowid = r.message_row
      LEFT JOIN branches b ON b.session_id = m.session_id
      WHERE m.role = 'assistant' AND (b.session_id IS NULL OR rn > b.inherited_count)
    `).all();
    const groups = new Map<string, MessageTraceMeta[]>();
    const replies = rows.map(row => {
      const backendId = row.backend_id ?? "unknown";
      const {usage, durationMs} = parseMessageMeta(row.meta_json) ?? {};
      const meta = {usage, durationMs};
      const group = groups.get(backendId);
      if (group) group.push(meta);
      else groups.set(backendId, [meta]);
      return meta;
    });
    return {
      totals: usageTotals(replies),
      byBackend: Array.from(groups, ([backendId, group]) => ({backendId, ...usageTotals(group)})),
    };
  }

  getSetting<T>(key: string): T | null {
    const row = this.db
      .query<{ value_json: string }, [string]>(
        `SELECT value_json FROM kv_settings WHERE key = ?`,
      )
      .get(key);
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  setSettings(settings: Record<string, unknown>): void {
    this.db.transaction(() => {
      for (const [key, value] of Object.entries(settings)) this.setSetting(key, value);
    })();
  }

  setSetting<T>(key: string, value: T): void {
    this.db
      .query(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  close(): void {
    this.db.close();
  }

  private mapSession(row: SessionRow): SessionRecord {
    return {
      id: row.id,
      branch: row.parent_id ? {
        parentId: row.parent_id, messageId: row.message_id, inheritedCount: row.inherited_count,
      } : undefined,
      title: row.title,
      backendId: row.backend_id,
      model: row.model ?? undefined,
      cwd: row.cwd,
      archivedAt: row.archived_at ?? undefined,
      groupName: row.group_name ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
