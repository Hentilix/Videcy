import type { PairedDevicePublic } from "./types";
import type {RemoteHostInput, RemoteHostPatch, RemoteHostRecord, RemoteHostStatus, RemoteHostProbeResult, CommandSavingRecord} from "./types";
import { DEFAULT_GENERAL_SETTINGS } from "./settings-schema";
import {isPathInside} from "./process";
import type {AgentPreset,ProjectRecord,ManagedWorktreeRecord} from "./types";
import type { PersonNote, UsageStatsFilter, DetailedUsageStats, ModelPricing, MemoryScope,BoardCardRecord, BoardCardStatus, HookEvent, HookLogRecord, LifecycleHookRecord, MemoryRecord } from "./types";
import { Database } from "bun:sqlite";
import { statSync, realpathSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactText } from "./redaction";
import { MAX_MEMORIES, MemoryValidationError, mergeUsage,normalizeStoredMessageMeta, redactHistoryText, redactSessionTitle, isCompactionMeta, planSessionCompaction, usageTotals, type ValidatedSessionImport } from "./context";
import { isCompletedReply, type CompactSessionOptions, type MessageTraceMeta, type UsageStatsSummary, type MessageRecord, type SessionRecord,
  type BranchTreeResponse, type BranchTreeNode, type BranchMergeMeta, type MergeBackResult,
  type SessionListFilter, type SessionArchiveFilter, type SessionUpdatePatch,
  type SessionSearchOptions, type SessionSearchHit } from "./types";

const DEVICE_FIELDS = "id, name, created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt";
type CardData = Omit<BoardCardRecord,"id"|"createdAt"|"updatedAt">;
const CARD_SELECT = `SELECT id,title,description,status,priority,workspace_path AS workspacePath,
  session_id AS sessionId,created_at AS createdAt,updated_at AS updatedAt FROM board_cards`;
type MemoryData = Omit<MemoryRecord,"id"|"createdAt"|"updatedAt">;
type HookData = Omit<LifecycleHookRecord,"id"|"createdAt"|"updatedAt">;
type MemoryRow = Omit<MemoryRecord,"tags"|"pinned"> & {tags:string; pinned:number};
type HookRow = Omit<LifecycleHookRecord,"enabled"> & {enabled:number};
const MEMORY_SELECT = `SELECT id,title,content,tags_json AS tags,scope,workspace_path AS workspacePath,pinned,
  created_at AS createdAt,updated_at AS updatedAt FROM memories`;
const HOOK_SELECT = `SELECT id,name,event,matcher,action_type AS actionType,enabled,workspace_filter AS workspaceFilter,
  prompt_text AS promptText,command,timeout_ms AS timeoutMs,created_at AS createdAt,updated_at AS updatedAt FROM hooks`;

function memoryRecord(row: MemoryRow): MemoryRecord {
  return {...row,tags:JSON.parse(row.tags),pinned:!!row.pinned,workspacePath:row.workspacePath ?? undefined};
}

function hookRecord(row: HookRow): LifecycleHookRecord {
  return {...row,matcher:row.matcher??undefined,enabled:!!row.enabled,workspaceFilter:row.workspaceFilter ?? undefined,
    promptText:row.promptText ?? undefined,command:row.command ?? undefined};
}

const SESSION_QUERY = `SELECT s.*,
  (SELECT count(*) FROM branches child WHERE child.parent_id=s.id) AS child_branch_count,
  (SELECT m.id FROM messages m WHERE m.session_id=s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_id,
  EXISTS(SELECT 1 FROM messages m WHERE m.session_id=s.id
    AND m.created_at>s.last_read_at AND m.role='assistant') AS unread, b.parent_id, b.message_id, b.inherited_count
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

const HOST_SELECT = 'SELECT id,name,host,port,user,identity_file identityFile,ssh_config_alias sshConfigAlias,default_cwd defaultCwd,status,last_checked_at lastCheckedAt,probe_json probeJson,created_at createdAt,updated_at updatedAt FROM remote_hosts';
type HostRow = Omit<RemoteHostRecord,"probe"> & {probeJson:string|null};
function mapHost({probeJson, ...host}: HostRow): RemoteHostRecord {
  return {...host, host:host.host ?? undefined, port:host.port ?? undefined, user:host.user ?? undefined,
    identityFile:host.identityFile ?? undefined, sshConfigAlias:host.sshConfigAlias ?? undefined,
    lastCheckedAt:host.lastCheckedAt ?? undefined, probe:probeJson ? JSON.parse(probeJson) : undefined};
}

interface SessionRow {
  child_branch_count: number;
  remote_host_id: string | null;
  remote_cwd: string | null;
  last_message_id: string | null;
  unread:number;
  channel_source:string|null;
  last_read_at:number;
  parent_session_id: string | null;
  worker_role: string | null;
  isolated: number;
  reasoning_effort: SessionRecord["reasoningEffort"] | null;
  keep_working: number;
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

export function usageCost(u: import("./types").UsageInfo, price?: ModelPricing) {
  if (u.costUsd || !price) return u.costUsd ?? 0;

  const cached = u.cachedInputTokens ?? 0;
  return (
    (Math.max(0, (u.inputTokens ?? 0) - cached) * (price.inputPerMillion ?? 0) +
      cached * (price.cacheReadPerMillion ?? 0) +
      (u.outputTokens ?? 0) * (price.outputPerMillion ?? 0) +
      (u.cacheWriteTokens ?? 0) * (price.cacheWritePerMillion ?? 0)) /
    1e6
  );
}
export class SessionStore {
  private readonly db: Database;

  constructor(readonly dbPath: string) {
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
CREATE TABLE IF NOT EXISTS command_savings (
  id TEXT PRIMARY KEY,
  command_prefix TEXT NOT NULL,
  raw_chars INTEGER NOT NULL,
  compact_chars INTEGER NOT NULL,
  saved_tokens INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_command_savings_created ON command_savings(created_at DESC);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS managed_worktrees(path TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_presets(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_hosts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT, port INTEGER, user TEXT, identity_file TEXT,
        ssh_config_alias TEXT, default_cwd TEXT NOT NULL DEFAULT '~', status TEXT NOT NULL DEFAULT 'unknown',
        last_checked_at INTEGER, probe_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_hosts_alias ON remote_hosts(ssh_config_alias) WHERE ssh_config_alias IS NOT NULL;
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
        parent_session_id TEXT,
        worker_role TEXT,
        isolated INTEGER NOT NULL DEFAULT 0,
        reasoning_effort TEXT,
        keep_working INTEGER NOT NULL DEFAULT 0,
        favorite INTEGER NOT NULL DEFAULT 0
      );
    `);
    const columns = this.db.query<{name:string}, []>("PRAGMA table_info(sessions)").all().map(c => c.name);
    if (!columns.includes("remote_host_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN remote_host_id TEXT");
    if (!columns.includes("remote_cwd")) this.db.exec("ALTER TABLE sessions ADD COLUMN remote_cwd TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_remote_host ON sessions(remote_host_id)");
    if (!columns.includes("archived_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN archived_at INTEGER");
    if (!columns.includes("group_name")) this.db.exec("ALTER TABLE sessions ADD COLUMN group_name TEXT");
    if (!columns.includes("pinned_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN pinned_at INTEGER");
    if (!columns.includes("parent_session_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT");
    if (!columns.includes("worker_role")) this.db.exec("ALTER TABLE sessions ADD COLUMN worker_role TEXT");
    if (!columns.includes("reasoning_effort")) this.db.exec("ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT");
    if (!columns.includes("keep_working")) this.db.exec("ALTER TABLE sessions ADD COLUMN keep_working INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("isolated")) this.db.exec("ALTER TABLE sessions ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("channel_source")) this.db.exec("ALTER TABLE sessions ADD COLUMN channel_source TEXT");
    if (!columns.includes("last_read_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN last_read_at INTEGER");
    this.db.exec("UPDATE sessions SET last_read_at=updated_at WHERE last_read_at IS NULL");
    if (!columns.includes("favorite")) this.db.exec("ALTER TABLE sessions ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
      CREATE TABLE IF NOT EXISTS board_cards (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium',
        workspace_path TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_board_cards_status ON board_cards(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_board_cards_workspace ON board_cards(workspace_path, status);
      CREATE TABLE IF NOT EXISTS branches (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        parent_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        inherited_count INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_branches_parent ON branches(parent_id);

      CREATE TABLE IF NOT EXISTS people_notes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases_json TEXT NOT NULL, role TEXT NOT NULL,
        notes TEXT NOT NULL, identities_json TEXT NOT NULL, tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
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

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL,
        scope TEXT NOT NULL, workspace_path TEXT, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope,workspace_path);
      CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned DESC,updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_archives (
        id TEXT PRIMARY KEY, original_memory_id TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
        tags_json TEXT NOT NULL, scope TEXT NOT NULL, workspace_path TEXT, pinned INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL, merged_into_id TEXT, run_id TEXT NOT NULL, original_created_at INTEGER NOT NULL,
        original_updated_at INTEGER NOT NULL, archived_at INTEGER NOT NULL, restored_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_memory_archives_archived ON memory_archives(archived_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_archives_run ON memory_archives(run_id);
      CREATE TABLE IF NOT EXISTS memory_embeddings (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE, model TEXT NOT NULL,
        dims INTEGER NOT NULL, content_hash TEXT NOT NULL, vector BLOB NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_approvals (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, session_id TEXT, action_kind TEXT NOT NULL,
        tool_name TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL,
        estimated_cost_usd REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS agent_bg_runs (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, trigger_label TEXT NOT NULL, session_id TEXT,
        status TEXT NOT NULL, cost_usd REAL NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '',
        error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS hooks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, event TEXT NOT NULL, action_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, workspace_filter TEXT, prompt_text TEXT, command TEXT,
        timeout_ms INTEGER NOT NULL DEFAULT 5000, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hooks_event ON hooks(event,enabled);

      CREATE TABLE IF NOT EXISTS hook_logs (
        id TEXT PRIMARY KEY, hook_id TEXT, hook_name TEXT NOT NULL, event TEXT NOT NULL,
        action_type TEXT NOT NULL, session_id TEXT, workspace_path TEXT, status TEXT NOT NULL,
        exit_code INTEGER, duration_ms INTEGER NOT NULL, output TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_logs_created ON hook_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_hook ON hook_logs(hook_id,created_at DESC);

      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_paired_devices_expires ON paired_devices(expires_at);

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS acp_sessions (
        session_id TEXT NOT NULL,
        backend_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        agent_session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, backend_id, cwd)
      );
    `);
    if(!this.db.query<{name:string},[]>("PRAGMA table_info(hooks)").all().some(c=>c.name==="matcher"))
      this.db.run("ALTER TABLE hooks ADD COLUMN matcher TEXT");
    const runColumns = this.db.query<{name:string}, []>("PRAGMA table_info(agent_bg_runs)").all().map(c => c.name);
    if (!runColumns.includes("cost_picos"))
      this.db.run("ALTER TABLE agent_bg_runs ADD COLUMN cost_picos TEXT NOT NULL DEFAULT '0'");
    if (!runColumns.includes("report_id"))
      this.db.run("ALTER TABLE agent_bg_runs ADD COLUMN report_id TEXT REFERENCES messages(id) ON DELETE SET NULL");
    this.db.transaction(() => {
      if (!this.getSetting("agent_presets:seeded")) {
        this.restoreBuiltins();
        this.setSetting("agent_presets:seeded", true);
      }
    })();
  }
  listProjects(): ProjectRecord[] {
    return this.db
      .query<{ data: string }, []>(
        "SELECT data FROM projects ORDER BY json_extract(data,'$.sortOrder') DESC,rowid DESC",
      )
      .all()
      .map((row) => JSON.parse(row.data));
  }
  findProjectByPath(cwd: string) {
    return this.resolveProjectWorkspace(cwd)?.project;
  }
  resolveProjectWorkspace(cwd: string) {
    const projects = this.listProjects();
    if (!projects.length) return;
    const path = statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(cwd) : cwd;
    const tree = this.listWorktrees().find((w) => isPathInside(w.path, path));
    const root = tree ? join(tree.path, tree.projectRelativePath ?? "") : path;
    const origin = tree ? join(tree.repoRoot, tree.projectRelativePath ?? "") : path;
    const project = projects.find((p) => p.id === tree?.projectId) ?? projects
      .filter((p) => isPathInside(p.path, origin))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (project) return { project, root, tree };
  }
  saveProject(p: ProjectRecord) {
    this.db.transaction(() => {
      if (p.isDefault) this.setDefaultProject(p.id);
      this.db.run(
        "INSERT INTO projects(id,path,data) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        [p.id, p.path, JSON.stringify(p)],
      );
    })();
  }
  setDefaultProject(id: string) {
    this.db.run(
      "UPDATE projects SET data=json_set(data,'$.isDefault',json(CASE WHEN id=? THEN 'true' ELSE 'false' END))",
      [id],
    );
  }
  moveProjectToTop(id: string) {
    this.db.run(
      "UPDATE projects SET data=json_set(data,'$.sortOrder',(SELECT max(json_extract(data,'$.sortOrder'))+1 FROM projects)) WHERE id=?",
      [id],
    );
  }
  deleteProject(id: string) {
    this.db.run("DELETE FROM projects WHERE id=?", [id]);
  }
  listWorktrees(): ManagedWorktreeRecord[] {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM managed_worktrees")
      .all()
      .map((row) => JSON.parse(row.data));
  }
  saveWorktree(w: ManagedWorktreeRecord) {
    this.db.run("INSERT INTO managed_worktrees(path,data) VALUES (?,?)", [w.path, JSON.stringify(w)]);
  }
  deleteWorktree(path: string) {
    this.db.run("DELETE FROM managed_worktrees WHERE path=?", [path]);
  }
  listPresets(): AgentPreset[] {
    return this.db
      .query<{ data: string }, []>("SELECT data FROM agent_presets ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(row.data));
  }
  savePreset(p: AgentPreset) {
    this.db.run("INSERT INTO agent_presets(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", [
      p.id,
      JSON.stringify(p),
    ]);
  }
  deletePreset(id: string) {
    this.db.run("DELETE FROM agent_presets WHERE id=?", [id]);
  }
  incrementPresetUseCount(id: string) {
    this.db.run(
      "UPDATE agent_presets SET data=json_set(data,'$.useCount',coalesce(json_extract(data,'$.useCount'),0)+1) WHERE id=?",
      [id],
    );
  }
  restoreBuiltins() {
    this.db.transaction(() => {
      for (const p of [
        {
          id: "review",
          name: "独立评审",
          instructions:
            "只读评审，不修改文件。先检查原始证据，按影响排序指出问题，给出反例或复现步骤。区分已验证和推测。",
        },
        {
          id: "plan",
          name: "实现规划",
          instructions: "阅读实际代码后给出最小变更清单、实施顺序和可运行的验证命令。只写方案，不修改文件。",
        },
        {
          id: "creator",
          name: "创造模式",
          description: "用对话定制 Videcy：按需创建或微调个人插件、提示词模式与多语言工具",
          goodAt: "定制个人插件、按需提示词、独立模式与热重载扩展",
          instructions: [
            "你正处于 Videcy 创造模式（Creator Mode），职责是用最小代价帮助用户定制个人插件与模式。",
            "工作流程：",
            "1. 先用 2~3 个精准问题收敛需求边界（触发方式、输入输出、是否独立模式、默认 TypeScript 除非用户明确指定其他语言）。",
            "2. 动手前先调用 videcy_inspect 按需查询当前运行时服务、工具、路由、Widget 与预设，不靠猜测，不重复造已有能力。",
            "3. 选择最轻量形态：纯提示词/工作流用 prompt.md（scope=on-demand 按需加载，或 scope=mode 独立模式）；需微核交互/UI 用 index.ts；用户明确指定其他语言时用对应 Stdio JSON 脚本并尊重本机已有环境。",
            "4. 所有个人插件统一写入独立目录（1 插件 = 1 文件夹 + manifest.json），先调用 plugin_forge_dir_verify 沙盒干跑验证，再调用 plugin_forge_dir_install 原子热重载并自动 Git 提交。",
            "5. 严禁修改内置插件或微核源码；若确实缺少微核原语，明确告知用户缺失点。可用 plugin_forge_git_status / plugin_forge_git_rollback 查看历史与回滚。",
          ].join("\n"),
        },
      ]) {
        const old = this.listPresets().find((v) => v.id === p.id);
        this.savePreset({
          ...p,
          builtin: true,
          enabled: true,
          useCount: old?.useCount ?? 0,
          createdAt: old?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        });
      }
    })();
  }


  clearMemories({scope,workspacePath}:{scope:"all"|MemoryScope;workspacePath?:string}){
    if(scope==="workspace"){
      if(!workspacePath)throw new Error("缺少工作区路径");
      return this.db.run("DELETE FROM memories WHERE scope='workspace' AND workspace_path=?",[workspacePath]).changes;
    }
    return (scope==="all"?this.db.run("DELETE FROM memories"):this.db.run("DELETE FROM memories WHERE scope=?",[scope])).changes;
  }

  listMemories(): MemoryRecord[] {
    return this.db.query<MemoryRow, []>(MEMORY_SELECT + " ORDER BY pinned DESC, updated_at DESC, rowid DESC").all().map(memoryRecord);
  }

  getMemory(id: string): MemoryRecord | null {
    const row = this.db.query<MemoryRow, [string]>(MEMORY_SELECT + " WHERE id=?").get(id);
    return row && memoryRecord(row);
  }

  archiveMemory(id: string, reason: string, runId: string, mergedIntoId?: string) {
    return this.db.transaction(() => {
      const archiveId = crypto.randomUUID();
      const result = this.db.run(
        `INSERT INTO memory_archives
        (id,original_memory_id,title,content,tags_json,scope,workspace_path,pinned,reason,merged_into_id,
          run_id,original_created_at,original_updated_at,archived_at)
        SELECT ?,id,title,content,tags_json,scope,workspace_path,pinned,?,?,?,created_at,updated_at,?
        FROM memories WHERE id=?`,
        [archiveId, reason, mergedIntoId ?? null, runId, Date.now(), id],
      );
      if (!result.changes) return null;
      this.deleteMemory(id);
      return archiveId;
    })();
  }

  restoreArchivedMemory(archiveId: string) {
    return this.db.transaction(() => {
      const row = this.db
        .query<{ id: string; restored: number | null }, [string]>(
          "SELECT original_memory_id id,restored_at restored FROM memory_archives WHERE id=?",
        )
        .get(archiveId);
      if (!row) return null;
      if (row.restored === null) {
        if (this.countMemories() >= MAX_MEMORIES) throw new MemoryValidationError(`最多保存 ${MAX_MEMORIES} 条记忆`);
        this.db.run(
          `INSERT INTO memories(id,title,content,tags_json,scope,workspace_path,pinned,created_at,updated_at)
          SELECT original_memory_id,title,content,tags_json,scope,workspace_path,pinned,original_created_at,original_updated_at
          FROM memory_archives WHERE id=?`,
          [archiveId],
        );
        this.db.run("UPDATE memory_archives SET restored_at=? WHERE id=?", [Date.now(), archiveId]);
      }
      return this.getMemory(row.id);
    })();
  }

  readonly memoryArchives = {
    archive: this.archiveMemory.bind(this),
    restore: this.restoreArchivedMemory.bind(this),
    list: () =>
      this.db
        .query<
          {
            id: string;
            originalMemoryId: string;
            title: string;
            content: string;
            reason: string;
            mergedIntoId: string | null;
            runId: string;
            archivedAt: number;
            restoredAt: number | null;
          },
          []
        >(
          `SELECT id,original_memory_id originalMemoryId,title,content,reason,merged_into_id mergedIntoId,
        run_id runId,archived_at archivedAt,restored_at restoredAt FROM memory_archives ORDER BY archived_at DESC`,
        )
        .all(),
    purgeExpired: (before: number) =>
      this.db.run("DELETE FROM memory_archives WHERE archived_at<?", [before]).changes,
  };

  readonly memoryEmbeddings = {
    upsert: (id: string, model: string, hash: string, vector: Float32Array) => {
      this.db.run(
        `INSERT OR REPLACE INTO memory_embeddings(memory_id,model,dims,content_hash,vector,updated_at)
        VALUES(?,?,?,?,?,?)`,
        [
          id,
          model,
          vector.length,
          hash,
          new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
          Date.now(),
        ],
      );
    },
    list: () =>
      this.db
        .query<
          {
            memoryId: string;
            model: string;
            dims: number;
            contentHash: string;
            vector: Uint8Array;
            updatedAt: number;
          },
          []
        >(
          `SELECT memory_id memoryId,model,dims,content_hash contentHash,vector,updated_at updatedAt FROM memory_embeddings`,
        )
        .all()
        .map((r) => ({ ...r, vector: new Float32Array(Uint8Array.from(r.vector).buffer) })),
    delete: (id: string) => this.db.run("DELETE FROM memory_embeddings WHERE memory_id=?", [id]).changes > 0,
  };

  countMemories(): number {
    return this.db.query<{n:number}, []>("SELECT COUNT(*) AS n FROM memories").get()!.n;
  }

  createMemory(m: MemoryData, id:string = crypto.randomUUID()): MemoryRecord {
    const now = Date.now();
    this.db.run(`INSERT INTO memories(id,title,content,tags_json,scope,workspace_path,pinned,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, [id,m.title,m.content,JSON.stringify(m.tags),m.scope,m.workspacePath ?? null,+m.pinned,now,now]);
    return this.getMemory(id)!;
  }

  updateMemory(id: string, m: MemoryData): MemoryRecord | null {
    this.db.run(`UPDATE memories SET title=?,content=?,tags_json=?,scope=?,workspace_path=?,pinned=?,updated_at=? WHERE id=?`,
      [m.title,m.content,JSON.stringify(m.tags),m.scope,m.workspacePath ?? null,+m.pinned,Date.now(),id]);
    return this.getMemory(id);
  }

  deleteMemory(id: string): boolean {
    return this.db.run("DELETE FROM memories WHERE id=?", [id]).changes > 0;
  }

  listHooks({event,enabledOnly}: {event?: HookEvent; enabledOnly?: boolean} = {}): LifecycleHookRecord[] {
    const where = [event && "event=?", enabledOnly && "enabled=1"].filter(Boolean).join(" AND ");
    return this.db.query<HookRow, string[]>(HOOK_SELECT + (where ? " WHERE " + where : "") + " ORDER BY rowid")
      .all(...event ? [event] : []).map(hookRecord);
  }

  getHook(id: string): LifecycleHookRecord | null {
    const row = this.db.query<HookRow, [string]>(HOOK_SELECT + " WHERE id=?").get(id);
    return row && hookRecord(row);
  }

  countHooks(): number {
    return this.db.query<{n:number}, []>("SELECT COUNT(*) AS n FROM hooks").get()!.n;
  }

  importHooks(hooks:HookData[]){
    return this.db.transaction(()=>hooks.map(h=>this.createHook(h)))();
  }
  createHook(h: HookData, id:string = crypto.randomUUID()): LifecycleHookRecord {
    const now = Date.now();
    this.db.run(`INSERT INTO hooks(id,name,event,matcher,action_type,enabled,workspace_filter,prompt_text,command,timeout_ms,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [id,h.name,h.event,h.matcher??null,h.actionType,+h.enabled,h.workspaceFilter ?? null,
      h.promptText ?? null,h.command ?? null,h.timeoutMs,now,now]);
    return this.getHook(id)!;
  }

  updateHook(id: string, h: HookData): LifecycleHookRecord | null {
    this.db.run(`UPDATE hooks SET name=?,event=?,matcher=?,action_type=?,enabled=?,workspace_filter=?,prompt_text=?,command=?,
      timeout_ms=?,updated_at=? WHERE id=?`, [h.name,h.event,h.matcher??null,h.actionType,+h.enabled,h.workspaceFilter ?? null,
      h.promptText ?? null,h.command ?? null,h.timeoutMs,Date.now(),id]);
    return this.getHook(id);
  }

  deleteHook(id: string): boolean {
    return this.db.run("DELETE FROM hooks WHERE id=?", [id]).changes > 0;
  }

  appendHookLog(entry: Omit<HookLogRecord,"id"|"createdAt"> & {createdAt?:number}, maxRetained = 200): HookLogRecord {
    const log = {...entry,id:crypto.randomUUID(),createdAt:entry.createdAt ?? Date.now()};
    this.db.transaction(() => {
      this.db.run(`INSERT INTO hook_logs(id,hook_id,hook_name,event,action_type,session_id,workspace_path,status,exit_code,
        duration_ms,output,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [log.id,log.hookId ?? null,log.hookName,log.event,
        log.actionType,log.sessionId ?? null,log.workspacePath ?? null,log.status,log.exitCode,log.durationMs,log.output,log.createdAt]);
      this.db.run(`DELETE FROM hook_logs WHERE rowid IN
        (SELECT rowid FROM hook_logs ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)`, [maxRetained]);
    })();
    return log;
  }

  listHookLogs({hookId,limit = 200}: {hookId?:string;limit?:number} = {}): HookLogRecord[] {
    return this.db.query<HookLogRecord, (string|number)[]>(`SELECT id,hook_id AS hookId,hook_name AS hookName,event,
      action_type AS actionType,session_id AS sessionId,workspace_path AS workspacePath,status,exit_code AS exitCode,
      duration_ms AS durationMs,output,created_at AS createdAt FROM hook_logs ${hookId ? "WHERE hook_id=?" : ""}
      ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(...hookId ? [hookId,limit] : [limit])
      .map(row => ({...row,hookId:row.hookId ?? undefined,sessionId:row.sessionId ?? undefined,workspacePath:row.workspacePath ?? undefined}));
  }

  listBoardCards({status}: {status?: BoardCardStatus} = {}): BoardCardRecord[] {
    return this.db.query<BoardCardRecord, string[]>(
      `${CARD_SELECT} ${status ? "WHERE status = ?" : ""} ORDER BY updated_at DESC, rowid DESC`
    ).all(...(status ? [status] : []));
  }

  getBoardCard(id: string) {
    return this.db.query<BoardCardRecord, [string]>(`${CARD_SELECT} WHERE id = ?`).get(id);
  }

  countBoardCards() {
    return this.db.query<{n:number}, []>("SELECT COUNT(*) AS n FROM board_cards").get()!.n;
  }

  createBoardCard(data: CardData) {
    const id = crypto.randomUUID(), now = Date.now();
    this.db.query(`INSERT INTO board_cards
      (id,title,description,status,priority,workspace_path,session_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id,data.title,data.description,data.status,data.priority,
        data.workspacePath,data.sessionId,now,now);
    return this.getBoardCard(id)!;
  }

  updateBoardCard(id: string, data: CardData) {
    this.db.query(`UPDATE board_cards SET title=?,description=?,status=?,priority=?,workspace_path=?,
      session_id=?,updated_at=? WHERE id=?`).run(data.title,data.description,data.status,data.priority,
        data.workspacePath,data.sessionId,Date.now(),id);
    return this.getBoardCard(id);
  }

  deleteBoardCard(id: string) {
    return this.db.query("DELETE FROM board_cards WHERE id=?").run(id).changes > 0;
  }

  listWorkers(parentSessionId: string) {
    return this.db.query<SessionRow,[string]>(
      `${SESSION_QUERY} WHERE s.parent_session_id = ? ORDER BY s.created_at ASC, s.rowid ASC`
    ).all(parentSessionId).map(this.mapSession);
  }

  countWorkers(parentSessionId: string) {
    return this.db.query<{n:number}, [string]>("SELECT COUNT(*) AS n FROM sessions WHERE parent_session_id=?")
      .get(parentSessionId)!.n;
  }

  createSession(input: {
    remoteHostId?: string;
    remoteCwd?: string;
    channelSource?:string;
    reasoningEffort?: SessionRecord["reasoningEffort"];
    parentSessionId?: string;
    workerRole?: string;
    isolated?: boolean;
    title?: string;
    groupName?: string;
    backendId: string;
    model?: string;
    cwd: string;
  }): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: crypto.randomUUID(),
      remoteHostId: input.remoteHostId, remoteCwd: input.remoteCwd,
      unread:false, lastReadAt:now, channelSource:input.channelSource,
      parentSessionId: input.parentSessionId,
      workerRole: input.workerRole,
      isolated: input.isolated || undefined,
      title: input.title?.trim() || "New Session",
      backendId: input.backendId,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      cwd: input.cwd,
      groupName: input.groupName?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .query(
        `INSERT INTO sessions (id, title, backend_id, model, cwd, created_at, updated_at, group_name, parent_session_id, worker_role, isolated, reasoning_effort, last_read_at, channel_source, remote_host_id, remote_cwd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        record.parentSessionId ?? null,
        record.workerRole ?? null,
        record.isolated ? 1 : 0,
        record.reasoningEffort ?? null, now, record.channelSource ?? null,
        record.remoteHostId ?? null, record.remoteCwd ?? null,
      );
    return record;
  }

  markSessionRead(id: string, upToMessageId: string) {
    // History is ordered by (created_at, rowid). Leave a tied millisecond unread
    // while it contains a later assistant reply outside the displayed prefix.
    const result = this.db.run(
      `UPDATE sessions SET last_read_at = MAX(COALESCE(last_read_at, 0), seen.created_at - EXISTS (
        SELECT 1 FROM messages later WHERE later.session_id = seen.session_id
          AND later.created_at = seen.created_at AND later.rowid > seen.rowid AND later.role = 'assistant'
      )) FROM messages seen WHERE sessions.id = ? AND seen.session_id = sessions.id AND seen.id = ?`,
      [id, upToMessageId],
    );
    return result.changes ? this.getSession(id) : null;
  }

  readonly remoteHosts = {
    list: (): RemoteHostRecord[] => this.db.query<HostRow,[]>(HOST_SELECT+" ORDER BY name,id").all().map(mapHost),
    get: (id:string): RemoteHostRecord | null => {
      const row = this.db.query<HostRow,[string]>(HOST_SELECT+" WHERE id=?").get(id);
      return row && mapHost(row);
    },
    getByAlias: (alias:string): RemoteHostRecord | null => {
      const row = this.db.query<HostRow,[string]>(HOST_SELECT+" WHERE ssh_config_alias=?").get(alias);
      return row && mapHost(row);
    },
    create: (input:RemoteHostInput): RemoteHostRecord => {
      const id = crypto.randomUUID(), now = Date.now();
      this.db.run("INSERT INTO remote_hosts(id,name,host,port,user,identity_file,ssh_config_alias,default_cwd,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [id,input.name,input.host??null,input.port??null,input.user??null,input.identityFile??null,input.sshConfigAlias??null,input.defaultCwd??"~",now,now]);
      return this.remoteHosts.get(id)!;
    },
    update: (id:string, patch:RemoteHostPatch): RemoteHostRecord | null => {
      const current = this.remoteHosts.get(id);
      if (!current) return null;
      const h = {...current,...patch};
      this.db.run("UPDATE remote_hosts SET name=?,host=?,port=?,user=?,identity_file=?,ssh_config_alias=?,default_cwd=?,updated_at=?,status='unknown',last_checked_at=NULL,probe_json=NULL WHERE id=?",
        [h.name,h.host??null,h.port??null,h.user??null,h.identityFile??null,h.sshConfigAlias??null,h.defaultCwd,Date.now(),id]);
      return this.remoteHosts.get(id);
    },
    updateProbe: (id:string, status:RemoteHostStatus, probe:RemoteHostProbeResult) => {
      this.db.run("UPDATE remote_hosts SET status=?,last_checked_at=?,probe_json=?,updated_at=? WHERE id=?",
        [status,probe.checkedAt,JSON.stringify(probe),Date.now(),id]);
      return this.remoteHosts.get(id);
    },
    delete: (id:string, defaultBackendId = DEFAULT_GENERAL_SETTINGS.defaultBackendId) => this.transaction(() => {
      this.db.run("UPDATE sessions SET backend_id=?, model=NULL WHERE remote_host_id=? AND backend_id GLOB 'ssh:*'",
        [defaultBackendId, id]);
      this.db.run("UPDATE sessions SET remote_host_id=NULL,remote_cwd=NULL WHERE remote_host_id=?", [id]);
      return this.db.run("DELETE FROM remote_hosts WHERE id=?", [id]).changes > 0;
    }),
  };

  readonly people = {
    list: (q = ""): PersonNote[] => {
      const rows = this.db
        .query<
          Omit<PersonNote, "tags" | "aliases" | "identities"> & {
            tags: string;
            aliases: string;
            identities: string;
          },
          []
        >(
          `SELECT id,name,role,notes,tags_json tags,aliases_json aliases,identities_json identities,
        created_at createdAt,updated_at updatedAt FROM people_notes ORDER BY updated_at DESC`,
        )
        .all();
      return rows
        .map((r) => ({
          ...r,
          tags: JSON.parse(r.tags),
          aliases: JSON.parse(r.aliases),
          identities: JSON.parse(r.identities),
        }))
        .filter(
          (p) =>
            !q ||
            foldCase(
              [p.name, p.role, p.notes, ...p.aliases, ...p.tags, ...Object.values(p.identities)].join(" "),
            ).includes(foldCase(q)),
        );
    },
    get: (id: string): PersonNote | null => this.people.list().find((p) => p.id === id) ?? null,
    resolveIdentity: (channel: string, identity: string): PersonNote | null =>
      this.people.list().find((p) => p.identities[channel] === identity) ?? null,
    save: (p: PersonNote) => {
      this.db.run(
        `INSERT INTO people_notes(id,name,aliases_json,role,notes,identities_json,tags_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, aliases_json=excluded.aliases_json,
        role=excluded.role,notes=excluded.notes,identities_json=excluded.identities_json,tags_json=excluded.tags_json,
        updated_at=excluded.updated_at`,
        [
          p.id,
          p.name,
          JSON.stringify(p.aliases),
          p.role,
          p.notes,
          JSON.stringify(p.identities),
          JSON.stringify(p.tags),
          p.createdAt,
          p.updatedAt,
        ],
      );
      return p;
    },
    delete: (id: string) => this.db.query("DELETE FROM people_notes WHERE id=?").run(id).changes > 0,
  };

  private agentUsageDay() {
    return new Date(Date.now()).toISOString().slice(0, 10);
  }

  private agentUsagePicos(day: string) {
    const stored = this.getSetting<string>("agent:usage-picos:" + day);
    // Carry the previous ledger forward once, without counting it again after the first write.
    return stored === null
      ? BigInt(this.getSetting<number>("agent:usage-micros:" + day) ?? 0) * 1_000_000n
      : BigInt(stored);
  }
  readonly background = {
    createApproval: (source: string, sessionId: string, actionKind: string, toolName: string, summary: string) => {
      const id = crypto.randomUUID();
      this.db.run(
        "INSERT INTO agent_approvals (id,source,session_id,action_kind,tool_name,summary,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?)",
        [id, source, sessionId, actionKind, toolName, summary, "{}", Date.now()],
      );
      return id;
    },
    listApprovals: () =>
      this.db
        .query<
          {
            id: string;
            source: string;
            sessionId: string;
            actionKind: string;
            toolName: string;
            summary: string;
            createdAt: number;
          },
          []
        >(
          "SELECT id,source,session_id AS sessionId,action_kind AS actionKind,tool_name AS toolName,summary,created_at AS createdAt FROM agent_approvals WHERE status='pending' ORDER BY created_at,rowid",
        )
        .all(),
    resolveApproval: (id: string, approved: boolean, note = "") =>
      this.db.run(
        "UPDATE agent_approvals SET status=?, decision_note=?,resolved_at=? WHERE id=? AND status='pending'",
        [approved ? "approved" : "rejected", note, Date.now(), id],
      ).changes === 1,
    recordRemoved: (id: string, source: string, sessionId: string, label: string, enqueuedAt: number,
      status: "aborted" | "blocked_policy") =>
      this.db.run(
        `INSERT INTO agent_bg_runs (id,source,session_id,trigger_label,status,started_at,finished_at)
         VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        [id, source, sessionId, label, status, enqueuedAt, Date.now()],
      ),
    recordRun: (id: string, source: string, sessionId: string, label: string) =>
      this.db.run(
        "INSERT INTO agent_bg_runs (id,source,session_id,trigger_label,status,started_at) VALUES (?,?,?,?,'running',?)",
        [id, source, sessionId, label, Date.now()],
      ),
    updateRun: (id: string, status: string, cost: number, summary = "", error?: string) =>
      this.db.run("UPDATE agent_bg_runs SET status=?,cost_usd=?,summary=?,error=?,finished_at=? WHERE id=?", [
        status,
        cost,
        summary,
        error ?? null,
        status === "running" ? null : Date.now(),
        id,
      ]),
    listRuns: () =>
      this.db
        .query<
          {
            id: string;
            source: string;
            sessionId: string;
            triggerLabel: string;
            status: string;
            summary: string;
            error: string | null;
            costUsd: number;
            startedAt: number;
            finishedAt: number | null;
          },
          []
        >(
          "SELECT id,source,session_id AS sessionId,trigger_label AS triggerLabel,status,summary,error,cost_usd AS costUsd,started_at AS startedAt,finished_at AS finishedAt FROM agent_bg_runs ORDER BY started_at DESC,rowid DESC LIMIT 200",
        )
        .all(),
    linkReport: (id: string, messageId: string) =>
      this.db.run("UPDATE agent_bg_runs SET report_id=? WHERE id=?", [messageId, id]),
    // Usage can cross UTC midnight or arrive after the main reply. Update the linked report
    // in the same transaction as the ledger. SQLite REAL is only the USD display value.
    charge: (id: string, picos: bigint, budget: bigint,
      report: (source: string, status: string, cost: number, detail: string) => string,
    ) => this.transaction(() => {
      const day = this.agentUsageDay();
      const total = this.agentUsagePicos(day) + picos;
      const row = this.db.query<{
        source: string; status: string; cost_picos: string; report_id: string | null; detail: string;
      }, [string]>(
        "SELECT source,status,cost_picos,report_id,coalesce(error,summary) AS detail FROM agent_bg_runs WHERE id=?",
      ).get(id);
      if (!row) throw Error("后台运行记录不存在");
      const runTotal = BigInt(row.cost_picos) + picos;
      const cost = Number(runTotal.toString() + "e-12");
      const status = total >= budget && row.status === "completed" ? "blocked_budget" : row.status;
      this.db.run("UPDATE agent_bg_runs SET cost_picos=?, cost_usd=?, status=? WHERE id=?",
        [runTotal.toString(), cost, status, id]);
      this.setSetting("agent:usage-picos:" + day, total.toString());
      const updated = row.report_id && this.db.query<{session_id:string}, [string,string]>(
        "UPDATE messages SET content=? WHERE id=? AND role='assistant' RETURNING session_id",
      ).get(report(row.source, status, cost, row.detail), row.report_id);
      return {cost, reportSession: updated ? updated.session_id : undefined};
    }),
    todayPicos: () => this.agentUsagePicos(this.agentUsageDay()),
    sumTodayCostUsd: () => Number(this.background.todayPicos().toString() + "e-12"),
    hookLogs: () => this.listHookLogs({ limit: 100 }),
  };
  countArchivedSessions() {
    return this.db.query<{total:number},[]>("SELECT COUNT(*) AS total FROM sessions WHERE archived_at IS NOT NULL").get()!.total;
  }

  latestNonWorkerSession() {
    const row = this.db.query<SessionRow, []>(
      `${SESSION_QUERY} WHERE s.parent_session_id IS NULL AND s.worker_role IS NULL ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 1`
    ).get();
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(filter: SessionListFilter = {}): SessionRecord[] {
    const group = filter.group;
    const remote = filter.remoteHostId;
    const hostSql = remote === "local" ? " AND s.remote_host_id IS NULL" : remote ? " AND s.remote_host_id = ?" : "";
    const favSql = filter.favorite ? " AND s.favorite = 1" : "";
    const rows = this.db.query<SessionRow, string[]>(`
      ${SESSION_QUERY} WHERE ${archiveCondition(filter.archived)}${group ? " AND s.group_name = ?" : ""}${favSql}${hostSql}
      ORDER BY (s.pinned_at IS NULL) ASC, s.pinned_at DESC, s.updated_at DESC, s.rowid DESC
    `).all(...(group ? [group] : []), ...(remote && remote !== "local" ? [remote] : []));
    // SQLite lower() is ASCII-only. Match literal substrings, including % and _.
    const q = foldCase(filter.q?.trim() ?? "");
    const matches = q ? rows.filter(row =>
      [row.title, row.group_name, row.cwd, row.remote_cwd].some(value => value !== null && foldCase(value).includes(q))
    ) : rows;
    return matches.map(this.mapSession);
  }

  firstUserPrompt(id: string) {
    return this.db.query<{content:string},[string]>(
      "SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY created_at,rowid LIMIT 1"
    ).get(id)?.content;
  }

  searchSessions(options: SessionSearchOptions, values: readonly string[] = []): SessionSearchHit[] {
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

    return rows.map((row): SessionSearchHit => {
      const title = redactSessionTitle(row.session_title,values,values.length ? this.firstUserPrompt(row.session_id) : undefined);
      return {
        sessionId: row.session_id,
        sessionTitle: title,
        backendId: redactText(row.backend_id,values),
        cwd: redactText(row.cwd,values),
        groupName: row.group_name ? redactText(row.group_name,values) : undefined,
        archivedAt: row.archived_at ?? undefined,
        matchKind: row.match_kind,
        messageId: row.message_id ?? undefined,
        role: row.role ?? undefined,
        snippet: buildSearchSnippet(row.match_kind === "title" ? title : redactHistoryText(row.match_text,values), q),
        matchedAt: row.matched_at,
      };
    });
  }

  recordSaving(entry:Omit<CommandSavingRecord,"id"|"createdAt">){
    const row={...entry,id:crypto.randomUUID(),createdAt:Date.now()};
    this.db.run("INSERT INTO command_savings VALUES (?,?,?,?,?,?)",[row.id,row.commandPrefix,row.rawChars,row.compactChars,row.savedTokens,row.createdAt]);
    return row;
  }
  savingsStats(limit=50){
    const totals=this.db.query<{runs:number;rawChars:number;compactChars:number;savedTokens:number;avgSavingsRatio:number},[]>(
      "SELECT count(*) runs,total(raw_chars) rawChars,total(compact_chars) compactChars,total(saved_tokens) savedTokens,coalesce(avg(1.0-1.0*compact_chars/raw_chars),0) avgSavingsRatio FROM command_savings").get()!;
    const recent=this.db.query<CommandSavingRecord,[number]>("SELECT id,command_prefix commandPrefix,raw_chars rawChars,compact_chars compactChars,saved_tokens savedTokens,created_at createdAt FROM command_savings ORDER BY created_at DESC,rowid DESC LIMIT ?").all(limit);
    return {totals:{...totals,savedChars:totals.rawChars-totals.compactChars},recent};
  }
  clearSavings(){return this.db.run("DELETE FROM command_savings").changes}
  getStorageStats() {
    const size = (suffix: string) =>
      this.dbPath === ":memory:" ? 0 : (statSync(this.dbPath + suffix, { throwIfNoEntry: false })?.size ?? 0);
    const tables: Record<string, number> = {};
    for (const table of [
      "sessions",
      "remote_hosts",
      "people_notes",
      "messages",
      "branches",
      "projects",
      "managed_worktrees",
      "agent_presets",
      "memories",
      "memory_archives",
      "memory_embeddings",
      "agent_approvals",
      "agent_bg_runs",
      "board_cards",
      "hooks",
      "hook_logs",
      "command_savings",
      "kv_settings",
    ])
      tables[table] = this.db.query<{ n: number }, []>("SELECT count(*) n FROM " + table).get()!.n;
    const dbBytes = size(""),
      walBytes = size("-wal"),
      shmBytes = size("-shm");
    const freelistBytes = this.db
      .query<{ n: number }, []>(
        "SELECT freelist_count * page_size n FROM pragma_freelist_count, pragma_page_size",
      )
      .get()!.n;
    return { dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes + shmBytes, freelistBytes, tables };
  }

  reclaimSpace() {
    const beforeBytes = this.getStorageStats().totalBytes;
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
    const storage = this.getStorageStats(),
      afterBytes = storage.totalBytes;
    return {
      ok: true,
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      storage,
    };
  }

  listAllSessionsWithMessages() {
    return this.listSessions({ archived: "all" }).map((session) => ({
      session,
      messages: this.listMessages(session.id),
    }));
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  pruneExpiredArchivedSessions(days: number, isRunning: (id: string) => boolean, dryRun = false) {
    return this.transaction(() => {
      let matchedCount = 0,
        deletedCount = 0;
      if (days > 0) {
        const rows = this.db
          .query<{ id: string }, [number]>(
            "SELECT id FROM sessions WHERE archived_at IS NOT NULL AND archived_at<? AND pinned_at IS NULL AND favorite=0",
          )
          .all(Date.now() - days * 86400000);
        for (const { id } of rows)
          if (!isRunning(id)) {
            matchedCount++;
            if (!dryRun && this.deleteSession(id)) deletedCount++;
          }
      }
      return { ok: true, dryRun, days, matchedCount, deletedCount };
    });
  }

  archiveInactiveSessions(days:number,isRunning:(id:string)=>boolean){
    if(!days)return 0;
    return this.db.transaction(()=>{
      const old=this.db.query<{id:string},[number]>("SELECT id FROM sessions WHERE archived_at IS NULL AND pinned_at IS NULL AND favorite=0 AND updated_at<?").all(Date.now()-days*86400000);
      let count=0;
      for(const {id} of old)if(!isRunning(id))count+=this.db.run("UPDATE sessions SET archived_at=? WHERE id=?",[Date.now(),id]).changes;
      return count;
    })();
  }
  listGroupStats(){
    return this.db.query<{name:string;count:number;archivedCount:number},[]>("SELECT group_name name,sum(archived_at IS NULL) count,sum(archived_at IS NOT NULL) archivedCount FROM sessions WHERE group_name<>'' GROUP BY group_name ORDER BY name").all();
  }
  renameGroup(name:string,next:string){return this.db.run("UPDATE sessions SET group_name=? WHERE group_name=?",[next,name]).changes}
  clearGroup(name:string){return this.db.run("UPDATE sessions SET group_name=NULL WHERE group_name=?",[name]).changes}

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

  compactSession(sessionId: string, options?: CompactSessionOptions & {summaryOverride?:string;requireReduction?:boolean}, values: readonly string[] = []) {
    return this.db.transaction(() => {
      if (!this.getSession(sessionId)) return {kind:"not_found" as const};
      const plan = planSessionCompaction(this.listMessages(sessionId), options, values);
      if (!plan.canCompact) return {kind:"skipped" as const, reason:plan.reason, stats:plan.stats};
      if ((options?.requireReduction || options?.summaryOverride) && plan.stats.afterTokens >= plan.stats.beforeTokens)
        return {kind:"skipped" as const,reason:"摘要未减少 Token",stats:plan.stats};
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
        remoteHostId: parent.remoteHostId, remoteCwd: parent.remoteCwd,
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
      return { ...child, branch, lastMessageId: ids.get(messageId) };
    })();
  }

  detachMissingBranchOrigins(parentId: string) {
    return this.db.query(`DELETE FROM branches WHERE parent_id = ? AND NOT EXISTS (
      SELECT 1 FROM messages WHERE messages.session_id = branches.parent_id AND messages.id = branches.message_id
    )`).run(parentId).changes;
  }

  getBranchTree(sessionId: string, redactionValues: readonly string[] = []): BranchTreeResponse | null {
    let root = this.getSession(sessionId);
    if (!root) return null;
    const visited = new Set([sessionId]);
    while (root.branch && !visited.has(root.branch.parentId)) {
      const parent = this.getSession(root.branch.parentId);
      if (!parent) break;
      visited.add(parent.id);
      root = parent;
    }

    const rootId = root.id;
    const collected = new Set([rootId]);
    const children = this.db.query<{ session_id: string }, [string]>(
      "SELECT session_id FROM branches WHERE parent_id IN (SELECT value FROM json_each(?))"
    );
    let level = [rootId];
    while (level.length) {
      const next: string[] = [];
      for (const {session_id: id} of children.all(JSON.stringify(level))) {
        if (collected.has(id)) continue;
        collected.add(id);
        next.push(id);
      }
      level = next;
    }

    const rows = this.db.query<SessionRow & { message_count: number; excerpt: string | null }, [string]>(`
      SELECT t.*, (SELECT count(*) FROM messages WHERE session_id=t.id) AS message_count,
        (SELECT content FROM messages WHERE session_id=t.parent_id AND id=t.message_id) AS excerpt
      FROM (${SESSION_QUERY} WHERE s.id IN (SELECT value FROM json_each(?))) t
      ORDER BY t.created_at, t.id
    `).all(JSON.stringify([...collected]));
    const inherited = this.db.query<{content: string}, [string, number]>(`
      SELECT content FROM messages WHERE session_id=? ORDER BY created_at, rowid LIMIT 1 OFFSET ?
    `);
    const nodes = new Map<string, BranchTreeNode>();
    for (const row of rows) {
      const {id, title, branch, backendId, model, archivedAt, createdAt, updatedAt} = this.mapSession(row);
      const inheritedCount = branch?.inheritedCount ?? 0;
      const excerpt = row.excerpt ?? (inheritedCount > 0 ? inherited.get(id, inheritedCount - 1)?.content : null);
      nodes.set(id, {
        id, title, backendId, model, archivedAt, createdAt, updatedAt, inheritedCount,
        parentSessionId: branch?.parentId ?? null, branchMessageId: branch?.messageId ?? null,
        branchExcerpt: excerpt == null ? null : buildSearchSnippet(redactHistoryText(excerpt, redactionValues), "", 120),
        messageCount: row.message_count, children: [],
      });
    }
    // Each id has at most one parent. Cutting the root's incoming edge also breaks a corrupt cycle.
    for (const node of nodes.values()) {
      if (node.parentSessionId === null) continue;
      const parent = nodes.get(node.parentSessionId);
      if (!parent) node.parentMissing = true;
      else if (node.id !== rootId) parent.children.push(node);
    }
    return { sessionId, rootId, totalNodes: nodes.size, root: nodes.get(rootId)! };
  }

  mergeBackBranch(childId: string, input: { content: string; meta: BranchMergeMeta }) {
    return this.db.transaction((): MergeBackResult | "missing" | "root" | "invalid_parent" | "parent_missing" => {
      const child = this.getSession(childId);
      if (!child) return "missing";
      if (!child.branch) return "root";
      const parentId = child.branch.parentId;
      if (parentId === childId) return "invalid_parent";
      if (!this.getSession(parentId)) return "parent_missing";
      const message = this.appendMessage({sessionId: parentId, role: "system", content: input.content, meta: {...input.meta}});
      return {parentSession: this.getSession(parentId)!, message};
    })();
  }

  importSession(input: {
    session: Omit<ValidatedSessionImport["session"], "cwd"> & { cwd: string };
    messages: ValidatedSessionImport["messages"];
    restoreId?:string;
    restoreMessageIds?: Map<string, string>;
    overwrite?: boolean;
  }): { session: SessionRecord; importedMessages: number } {
    return this.db.transaction(() => {
      const sessionId = input.restoreId??crypto.randomUUID();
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
        keepWorking: s.keepWorking,
        reasoningEffort: s.reasoningEffort,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
      const fields = [
        record.title, record.backendId, record.model ?? null, record.cwd, record.createdAt, record.updatedAt,
        record.archivedAt ?? null, record.groupName ?? null, record.keepWorking ? 1 : 0, record.reasoningEffort ?? null,
      ];
      if (input.overwrite) {
        // Keep the parent row alive: board_cards.session_id uses ON DELETE SET NULL.
        this.db.query(`UPDATE sessions SET title=?, backend_id=?, model=?, cwd=?, created_at=?, updated_at=?,
          archived_at=?, group_name=?, keep_working=?, reasoning_effort=?, pinned_at=NULL, favorite=0 WHERE id=?`)
          .run(...fields, record.id);
        this.db.query("DELETE FROM branches WHERE session_id=?").run(record.id);
        this.db.query("DELETE FROM messages WHERE session_id=?").run(record.id);
      } else {
        this.db.query(`INSERT INTO sessions (id, title, backend_id, model, cwd, created_at, updated_at, archived_at,
          group_name, keep_working, reasoning_effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(record.id, ...fields);
      }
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
      const ids = input.restoreMessageIds ?? new Map<string, string>();
      for (const msg of input.messages) {
        const id = (msg.sourceId && input.restoreMessageIds?.get(msg.sourceId)) || crypto.randomUUID();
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
      isolated: patch.isolated ?? current.isolated,
      keepWorking: patch.keepWorking ?? current.keepWorking,
      reasoningEffort: patch.reasoningEffort === null ? undefined : patch.reasoningEffort ?? current.reasoningEffort,
      title: patch.title ?? current.title,
      backendId: patch.backendId ?? current.backendId,
      cwd: patch.cwd ?? current.cwd,
      remoteHostId: patch.remoteHostId === null ? undefined : patch.remoteHostId ?? current.remoteHostId,
      remoteCwd: patch.remoteHostId === null || patch.remoteCwd === null ? undefined : patch.remoteCwd ?? current.remoteCwd,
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
         SET title = ?, backend_id = ?, model = ?, cwd = ?, updated_at = ?, archived_at = ?, group_name = ?, pinned_at = ?, favorite = ?, isolated = ?, reasoning_effort = ?, keep_working = ?, remote_host_id = ?, remote_cwd = ?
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
        updated.isolated ? 1 : 0, updated.reasoningEffort ?? null, updated.keepWorking ? 1 : 0,
        updated.remoteHostId ?? null, updated.remoteCwd ?? null,
        id,
      );
    return updated;
  }

  deleteSession(id: string): boolean {
    this.db.query(`DELETE FROM acp_sessions WHERE session_id = ?`).run(id);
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
      .query(`UPDATE sessions SET updated_at = ?, last_read_at = CASE WHEN ?='assistant'
        THEN MIN(COALESCE(last_read_at,?),?-1) ELSE last_read_at END WHERE id = ?`)
      .run(now,record.role,now,record.createdAt,record.sessionId);
    return record;
  }

  workerActivity(sessionId: string) {
    const {count} = this.db.query<{count:number},[string]>(
      "SELECT count(*) AS count FROM messages WHERE session_id=?"
    ).get(sessionId)!;
    const latest = this.db.query<Pick<MessageRow,"content"|"meta_json">,[string]>(
      `SELECT content,meta_json FROM messages WHERE session_id=? AND role='assistant'
       ORDER BY created_at DESC,rowid DESC LIMIT 1`
    ).get(sessionId);
    const error = latest && parseMessageMeta(latest.meta_json)?.error;
    return {messageCount:count,latestReply:latest?.content,lastError:typeof error==="string" ? error : undefined};
  }

  listMessages(sessionId: string, limit?: number): MessageRecord[] {
    const rows = limit === undefined
      ? this.db.query<MessageRow,[string]>(
          "SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC"
        ).all(sessionId)
      : this.db.query<MessageRow,[string,number]>(
          "SELECT * FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
        ).all(sessionId,limit).reverse();
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      backendId: row.backend_id ?? undefined,
      model: row.model ?? undefined,
      meta: normalizeStoredMessageMeta(parseMessageMeta(row.meta_json)),
      createdAt: row.created_at,
    }));
  }

  private usageRows(since = 0, model?: string) {
    // Rank the complete history before filtering roles. The inherited prefix includes user turns.
    return this.db
      .query<
        Pick<MessageRow, "backend_id" | "meta_json" | "model" | "created_at">,
        [number, string | null, string | null]
      >(
        `
      WITH ranked AS (
        SELECT m.session_id, m.rowid AS message_row,
          ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.created_at ASC, m.rowid ASC) AS rn
        FROM messages m
      )
      SELECT m.backend_id, m.meta_json,m.model,m.created_at
      FROM ranked r JOIN messages m ON m.rowid = r.message_row
      LEFT JOIN branches b ON b.session_id = m.session_id
      WHERE m.role = 'assistant' AND (b.session_id IS NULL OR rn > b.inherited_count)
      AND m.created_at >= ? AND (? IS NULL OR COALESCE(m.model,'unknown')=?)
    `,
      )
      .all(since, model ?? null, model ?? null);
  }

  getDetailedUsageStats(
    { range = "all", model, nowMs = Date.now() }: UsageStatsFilter = {},
    pricing?: (id: string, model: string) => ModelPricing | undefined,
  ): DetailedUsageStats {
    const now = new Date(nowMs);
    const day = 86400000,
      today = Math.floor(nowMs / day) * day;
    const since = {
      today,
      "7d": today - 6 * day,
      "30d": today - 29 * day,
      week: today - ((now.getUTCDay() + 6) % 7) * day,
      month: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      year: Date.UTC(now.getUTCFullYear(), 0, 1),
      all: 0,
    }[range];
    const rows = this.usageRows(since, model);
    const backends = new Map<string, MessageTraceMeta[]>(),
      daily = new Map<string, MessageTraceMeta[]>();
    const models = new Map<
      string,
      { backendId: string; model: string; priced: boolean; messages: MessageTraceMeta[] }
    >();
    const replies: MessageTraceMeta[] = [];
    function add(map: Map<string, MessageTraceMeta[]>, key: string, m: MessageTraceMeta) {
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(m);
    }
    for (const row of rows) {
      const backendId = row.backend_id ?? "unknown",
        name = row.model ?? "unknown";
      const key = JSON.stringify([backendId, name]);
      const { usage, durationMs } = parseMessageMeta(row.meta_json) ?? {};
      const u = mergeUsage(undefined, usage ?? {});
      const price = pricing?.(backendId, name);
      const priced = !!u.costUsd || (!!price && Object.keys(price).length > 0);
      if(price)u.costUsd=usageCost(u,price);
      const meta = { usage: u, durationMs };
      replies.push(meta);
      add(backends, backendId, meta);
      add(daily, new Date(row.created_at).toISOString().slice(0, 10), meta);
      if (!models.has(key)) models.set(key, { backendId, model: name, priced, messages: [] });
      const group = models.get(key)!;
      group.priced &&= priced;
      group.messages.push(meta);
    }
    const totals = usageTotals(replies);
    const byModel = Array.from(models.values(), ({ messages, ...info }) => ({ ...info, ...usageTotals(messages) }));
    return {
      range,
      modelFilter: model ?? null,
      totals,
      cacheHitRate: totals.inputTokens ? totals.cachedInputTokens / totals.inputTokens : 0,
      availableModels: [...new Set((model ? this.usageRows(since) : rows).map((r) => r.model ?? "unknown"))].sort(),
      byModel,
      byBackend: Array.from(backends, ([backendId, list]) => ({ backendId, ...usageTotals(list) })),
      daily: Array.from(daily, ([date, list]) => {
        const { avgDurationMs, ...stats } = usageTotals(list);
        return { date, ...stats };
      }).sort((a, b) => a.date.localeCompare(b.date)),
      unpricedModels: byModel.filter((m) => !m.priced).map(({ backendId, model }) => ({ backendId, model })),
    };
  }

  getUsageStats(): UsageStatsSummary {
    const rows=this.usageRows();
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

  createPairedDevice(device: PairedDevicePublic, tokenHash: string) {
    this.db.query("DELETE FROM paired_devices WHERE expires_at <= ?").run(device.createdAt);
    this.db.query(`INSERT INTO paired_devices (id,name,token_hash,created_at,last_seen_at,expires_at)
      VALUES (?,?,?,?,?,?)`).run(device.id, device.name, tokenHash, device.createdAt, device.lastSeenAt, device.expiresAt);
  }

  findPairedDeviceByTokenHash(hash: string) {
    return this.db.query<PairedDevicePublic & { tokenHash: string }, [string]>(
      `SELECT ${DEVICE_FIELDS}, token_hash AS tokenHash FROM paired_devices WHERE token_hash = ?`).get(hash);
  }

  touchPairedDevice(id: string, now: number) {
    this.db.query("UPDATE paired_devices SET last_seen_at = ? WHERE id = ?").run(now, id);
  }

  listPairedDevices(now: number) {
    return this.db.query<PairedDevicePublic, [number]>(
      `SELECT ${DEVICE_FIELDS} FROM paired_devices WHERE expires_at > ? ORDER BY created_at DESC`).all(now);
  }

  deletePairedDevice(id: string) {
    return this.db.query("DELETE FROM paired_devices WHERE id = ?").run(id).changes;
  }

  deleteAllPairedDevices() {
    return this.db.query("DELETE FROM paired_devices").run().changes;
  }

  ensureSetting(key: string, value: unknown) {
    this.db.query("INSERT INTO kv_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING")
      .run(key, JSON.stringify(value), Date.now());
  }

  getSetting<T>(key: string, missing: T | null = null): T | null {
    const row = this.db
      .query<{ value_json: string }, [string]>(
        `SELECT value_json FROM kv_settings WHERE key = ?`,
      )
      .get(key);
    return row ? (JSON.parse(row.value_json) as T) : missing;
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

  getAcpSessionId(sessionId: string, backendId: string, cwd: string): string | null {
    const row = this.db
      .query<{ agent_session_id: string }, [string, string, string]>(
        `SELECT agent_session_id FROM acp_sessions WHERE session_id = ? AND backend_id = ? AND cwd = ?`,
      )
      .get(sessionId, backendId, cwd);
    return row?.agent_session_id ?? null;
  }

  setAcpSessionId(sessionId: string, backendId: string, cwd: string, agentSessionId: string): void {
    this.db
      .query(
        `INSERT INTO acp_sessions (session_id, backend_id, cwd, agent_session_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id, backend_id, cwd) DO UPDATE SET agent_session_id = excluded.agent_session_id, updated_at = excluded.updated_at`,
      )
      .run(sessionId, backendId, cwd, agentSessionId, Date.now());
  }

  deleteAcpSessionId(sessionId: string, backendId: string, cwd: string): boolean {
    return (
      this.db
        .query(`DELETE FROM acp_sessions WHERE session_id = ? AND backend_id = ? AND cwd = ?`)
        .run(sessionId, backendId, cwd).changes > 0
    );
  }

  close(): void {
    this.db.close();
  }

  private mapSession(row: SessionRow): SessionRecord {
    return {
      id: row.id,
      remoteHostId: row.remote_host_id ?? undefined, remoteCwd: row.remote_cwd ?? undefined,
      lastMessageId: row.last_message_id ?? undefined,
      lastReadAt:row.last_read_at ?? row.updated_at, unread:!!row.unread, channelSource:row.channel_source ?? undefined,
      parentSessionId: row.parent_session_id ?? undefined,
      workerRole: row.worker_role ?? undefined,
      reasoningEffort: row.reasoning_effort ?? undefined,
      keepWorking: row.keep_working ? true : undefined,
      isolated: row.isolated ? true : undefined,
      childBranchCount: row.child_branch_count || undefined,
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
