import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isCompactionMeta, planSessionCompaction, usageTotals, type ValidatedSessionImport } from "./context";
import { isCompletedReply, type CompactSessionOptions, type MessageTraceMeta, type UsageStatsSummary, type MessageRecord, type SessionRecord,
  type SessionListFilter, type SessionArchiveFilter, type SessionUpdatePatch,
  type SessionSearchOptions, type SessionSearchHit } from "./types";

const SESSION_QUERY = `SELECT s.*, b.parent_id, b.message_id, b.inherited_count
  FROM sessions s LEFT JOIN branches b ON b.session_id = s.id`;

// Lowercase first to unify ß/ẞ. Finish in uppercase so Σ is independent of word position.
function foldCase(value: string) {
  return value.toLowerCase().toUpperCase();
}

function archiveCondition(archived: SessionArchiveFilter = "active") {
  return archived === "all" ? "1" : archived === "archived" ? "s.archived_at IS NOT NULL" : "s.archived_at IS NULL";
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function buildSearchSnippet(text: string, query: string, maxLen = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || maxLen <= 0) return "";
  if (normalized.length <= maxLen) return normalized;
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  const idx = normalizedQuery ? normalized.toLowerCase().indexOf(normalizedQuery.toLowerCase()) : -1;
  if (idx < 0) {
    if (maxLen <= 1) return "…";
    let end = maxLen - 1;
    if (end > 0 && end < normalized.length && isHighSurrogate(normalized.charCodeAt(end - 1)) && isLowSurrogate(normalized.charCodeAt(end))) {
      end--;
    }
    return normalized.slice(0, end).trimEnd() + "…";
  }
  const matchEnd = idx + normalizedQuery.length;
  const windowLen = Math.max(maxLen, normalizedQuery.length + 2);
  const defaultBefore = Math.min(40, Math.floor(windowLen / 3));
  const maxBefore = Math.max(0, windowLen - normalizedQuery.length - 2);
  const before = Math.min(defaultBefore, maxBefore);
  let start = Math.max(0, idx - before);
  if (start > 0 && isLowSurrogate(normalized.charCodeAt(start)) && isHighSurrogate(normalized.charCodeAt(start - 1))) {
    start = start < idx ? start + 1 : start - 1;
  }
  const prefix = start > 0 ? "…" : "";
  const remaining = windowLen - prefix.length;
  const needSuffix = start + remaining < normalized.length;
  const sliceLen = needSuffix ? Math.max(1, remaining - 1) : remaining;
  let end = Math.min(normalized.length, Math.max(start + sliceLen, matchEnd));
  if (end > start && end < normalized.length && isHighSurrogate(normalized.charCodeAt(end - 1)) && isLowSurrogate(normalized.charCodeAt(end))) {
    end = end > matchEnd ? end - 1 : end + 1;
  }
  const hasSuffix = end < normalized.length;
  const slice = normalized.slice(start, end);
  return prefix + (hasSuffix ? slice.trimEnd() + "…" : slice);
}

interface SearchHitRow {
  session_id: string;
  session_title: string;
  backend_id: string;
  cwd: string;
  group_name: string | null;
  archived_at: number | null;
  match_kind: "message" | "title";
  message_id: string | null;
  role: "user" | "assistant" | "system" | null;
  match_text: string;
  matched_at: number;
}

interface SessionRow {
  archived_at: number | null;
  pinned_at: number | null;
  favorite: number | null;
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

function remapCompaction(meta: Record<string, unknown> | undefined, ids: Map<string, string>) {
  const compaction = meta?.compaction;
  if (!isCompactionMeta(compaction)) return meta;
  const remap = (id: string) => ids.get(id) ?? id;
  return {...meta, compaction: {...compaction,
    coveredUntilMessageId: remap(compaction.coveredUntilMessageId),
    excludedMessageIds: compaction.excludedMessageIds?.map(remap),
  }};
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
        group_name TEXT,
        pinned_at INTEGER,
        favorite INTEGER NOT NULL DEFAULT 0
      );
    `);
    const columns = this.db.query<{name:string}, []>("PRAGMA table_info(sessions)").all().map(c => c.name);
    if (!columns.includes("archived_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN archived_at INTEGER");
    if (!columns.includes("group_name")) this.db.exec("ALTER TABLE sessions ADD COLUMN group_name TEXT");
    if (!columns.includes("pinned_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN pinned_at INTEGER");
    if (!columns.includes("favorite")) this.db.exec("ALTER TABLE sessions ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0");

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
    const favSql = filter.favorite ? " AND s.favorite = 1" : "";
    const rows = this.db.query<SessionRow, string[]>(`
      ${SESSION_QUERY} WHERE ${archiveCondition(filter.archived)}${group ? " AND s.group_name = ?" : ""}${favSql}
      ORDER BY (s.pinned_at IS NULL) ASC, s.pinned_at DESC, s.updated_at DESC, s.rowid DESC
    `).all(...(group ? [group] : []));
    // SQLite lower() is ASCII-only. Match literal substrings, including % and _.
    const q = foldCase(filter.q?.trim() ?? "");
    const matches = q ? rows.filter(row =>
      [row.title, row.group_name, row.cwd].some(value => value !== null && foldCase(value).includes(q))
    ) : rows;
    return matches.map(this.mapSession);
  }

  searchSessions(options: SessionSearchOptions): SessionSearchHit[] {
    const q = options.q.trim();
    if (!q) return [];
    const archived = options.archived ?? "all";
    const rawLimit = options.limit ?? 20;
    const limit = Math.min(50, Math.max(1, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 20)));
    const cwd = options.cwd?.trim() || undefined;
    const likePattern = "%" + escapeLikePattern(q) + "%";
    const archiveSql = archiveCondition(archived);
    const cwdSql = cwd ? "AND s.cwd = ?" : "";
    const params: Array<string | number> = [];
    if (cwd) params.push(cwd);
    params.push(likePattern);
    if (cwd) params.push(cwd);
    params.push(likePattern);
    params.push(limit);

    const rows = this.db.query<SearchHitRow, Array<string | number>>(`
      WITH msg_hits AS (
        SELECT
          s.id AS session_id,
          s.title AS session_title,
          s.backend_id,
          s.cwd,
          s.group_name,
          s.archived_at,
          'message' AS match_kind,
          m.id AS message_id,
          m.role AS role,
          m.content AS match_text,
          m.created_at AS matched_at,
          ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.created_at DESC, m.rowid DESC) AS rn
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE ${archiveSql}
          ${cwdSql}
          AND m.content LIKE ? ESCAPE '\\'
      ),
      title_hits AS (
        SELECT
          s.id AS session_id,
          s.title AS session_title,
          s.backend_id,
          s.cwd,
          s.group_name,
          s.archived_at,
          'title' AS match_kind,
          NULL AS message_id,
          NULL AS role,
          s.title AS match_text,
          s.updated_at AS matched_at
        FROM sessions s
        WHERE ${archiveSql}
          ${cwdSql}
          AND s.title LIKE ? ESCAPE '\\'
          AND s.id NOT IN (SELECT session_id FROM msg_hits WHERE rn = 1)
      )
      SELECT session_id, session_title, backend_id, cwd, group_name, archived_at,
             match_kind, message_id, role, match_text, matched_at
      FROM (
        SELECT session_id, session_title, backend_id, cwd, group_name, archived_at,
               match_kind, message_id, role, match_text, matched_at
        FROM msg_hits WHERE rn = 1
        UNION ALL
        SELECT session_id, session_title, backend_id, cwd, group_name, archived_at,
               match_kind, message_id, role, match_text, matched_at
        FROM title_hits
      )
      ORDER BY matched_at DESC, session_id ASC
      LIMIT ?
    `).all(...params);

    return rows.map((row): SessionSearchHit => ({
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      backendId: row.backend_id,
      cwd: row.cwd,
      groupName: row.group_name ?? undefined,
      archivedAt: row.archived_at ?? undefined,
      matchKind: row.match_kind,
      messageId: row.message_id ?? undefined,
      role: row.role ?? undefined,
      snippet: buildSearchSnippet(row.match_text, q),
      matchedAt: row.matched_at,
    }));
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

  compactSession(sessionId: string, options?: CompactSessionOptions) {
    return this.db.transaction(() => {
      if (!this.getSession(sessionId)) return {kind:"not_found" as const};
      const plan = planSessionCompaction(this.listMessages(sessionId), options);
      if (!plan.canCompact) return {kind:"skipped" as const, reason:plan.reason, stats:plan.stats};
      const message = this.appendMessage({sessionId, role:"system", content:plan.summary, meta:{compaction:plan.meta}});
      return {kind:"compacted" as const, message, stats:plan.stats};
    })();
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
        SELECT ?, ?, role, content, backend_id, model, COALESCE(?, meta_json), created_at FROM messages WHERE id = ?`);
      const ids = new Map<string, string>();
      for (const message of history.slice(0, branch.inheritedCount)) {
        const id = crypto.randomUUID();
        ids.set(message.id, id);
        const meta = remapCompaction(message.meta, ids);
        copy.run(id, child.id, meta === message.meta ? null : JSON.stringify(meta), message.id);
      }
      return { ...child, branch };
    })();
  }

  importSession(input: {
    session: Omit<ValidatedSessionImport["session"], "cwd"> & { cwd: string };
    messages: ValidatedSessionImport["messages"];
  }): { session: SessionRecord; importedMessages: number } {
    return this.db.transaction(() => {
      const sessionId = crypto.randomUUID();
      const s = input.session;
      const record: SessionRecord = {
        id: sessionId,
        title: s.title,
        backendId: s.backendId,
        model: s.model,
        cwd: s.cwd,
        groupName: s.groupName,
        archivedAt: s.archivedAt,
        branch: s.branch ? { ...s.branch } : undefined,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
      this.db
        .query(
          `INSERT INTO sessions (id, title, backend_id, model, cwd, created_at, updated_at, archived_at, group_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.title,
          record.backendId,
          record.model ?? null,
          record.cwd,
          record.createdAt,
          record.updatedAt,
          record.archivedAt ?? null,
          record.groupName ?? null,
        );
      if (record.branch) {
        this.db
          .query(
            `INSERT INTO branches (session_id, parent_id, message_id, inherited_count)
             VALUES (?, ?, ?, ?)`,
          )
          .run(record.id, record.branch.parentId, record.branch.messageId, record.branch.inheritedCount);
      }
      const insertMsg = this.db.query(
        `INSERT INTO messages (id, session_id, role, content, backend_id, model, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const ids = new Map<string, string>();
      for (const msg of input.messages) {
        const id = crypto.randomUUID();
        if (msg.sourceId) ids.set(msg.sourceId, id);
        insertMsg.run(
          id,
          record.id,
          msg.role,
          msg.content,
          msg.backendId ?? null,
          msg.model ?? null,
          msg.meta ? JSON.stringify(remapCompaction(msg.meta, ids)) : null,
          msg.createdAt,
        );
      }
      return { session: record, importedMessages: input.messages.length };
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
      pinnedAt: patch.pinned === undefined ? current.pinnedAt
        : patch.pinned ? current.pinnedAt ?? Date.now() : undefined,
      favorite: patch.favorite === undefined ? current.favorite : patch.favorite,
      model: patch.backendId && patch.backendId !== current.backendId
        ? patch.model : ("model" in patch ? patch.model : current.model),
      updatedAt: Date.now(),
    };
    this.db
      .query(
        `UPDATE sessions
         SET title = ?, backend_id = ?, model = ?, cwd = ?, updated_at = ?, archived_at = ?, group_name = ?, pinned_at = ?, favorite = ?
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
        updated.pinnedAt ?? null,
        updated.favorite ? 1 : 0,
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
    // Imported timestamps may lead the clock. Equal timestamps retain insertion order via rowid.
    record.createdAt = this.db
      .query<{created_at: number}, [string,string,string,string,string|null,string|null,string|null,number,string]>(
        `INSERT INTO messages (id, session_id, role, content, backend_id, model, meta_json, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, MAX(?, COALESCE(MAX(created_at), 0))
         FROM messages WHERE session_id = ? RETURNING created_at`,
      )
      .get(
        record.id,
        record.sessionId,
        record.role,
        record.content,
        record.backendId ?? null,
        record.model ?? null,
        record.meta ? JSON.stringify(record.meta) : null,
        now, record.sessionId,
      )!.created_at;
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

  deleteSetting(key: string): boolean {
    return this.db.query("DELETE FROM kv_settings WHERE key = ?").run(key).changes > 0;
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
      pinnedAt: row.pinned_at ?? undefined,
      favorite: row.favorite ? true : undefined,
      groupName: row.group_name ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
