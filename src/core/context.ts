import type {
  BranchOrigin,
  MessageRecord,
  MessageTraceMeta,
  SessionContextSnapshot,
  SessionExportPayload,
  SessionRecord,
  ToolCallTrace,
  UnifiedEvent,
  UsageInfo,
} from "./types";

// Keep preview and the two built-in CLI adapters on the same boundary.
export function contextHistory(backendId: string, messages: MessageRecord[]): MessageRecord[] {
  return backendId === "cli:codex" || backendId === "cli:agy" ? messages.slice(-10) : messages;
}

export function withQuote(draft: string, title: string, message: MessageRecord): string {
  const source = [title, message.backendId, message.model].filter(Boolean).join(" · ");
  return draft + (draft ? "\n\n" : "") + `来自「${source}」\n` +
    message.content.split("\n").map(line => "> " + line).join("\n") + "\n";
}

export function estimateTokens(text: string): number {
  let cjk = 0, other = 0;
  for (const char of text) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.5 + other / 4);
}

function valid(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function mergeUsage(acc: UsageInfo | undefined, next: UsageInfo): UsageInfo {
  const usage = { ...acc };
  for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "costUsd"] as const) {
    const value = next[key];
    if (valid(value)) usage[key] = (usage[key] ?? 0) + value;
  }
  for (const key of ["contextTokens", "contextWindow"] as const) {
    if (valid(next[key])) usage[key] = next[key];
  }
  return usage;
}

export function applyToolEvent(list: ToolCallTrace[], ev: Extract<UnifiedEvent, {type:"tool_call" | "tool_result"}>): ToolCallTrace[] {
  const index = list.findIndex(tool => tool.id === ev.id);
  const tool: ToolCallTrace = ev.type === "tool_call"
    ? { id: ev.id, name: ev.name, input: ev.input, status: "running" }
    : { id: ev.id, name: ev.name, input: index < 0 ? null : list[index]!.input,
        output: ev.output, isError: !!ev.isError, status: ev.isError ? "error" : "ok" };
  const updated = list.slice();
  updated[index < 0 ? list.length : index] = tool;
  return updated;
}

export function usageTotals(replies: MessageTraceMeta[]) {
  let usage: UsageInfo = {};
  let duration = 0, samples = 0;
  for (const reply of replies) {
    if (reply.usage) usage = mergeUsage(usage, reply.usage);
    if (valid(reply.durationMs)) {
      duration += reply.durationMs;
      samples++;
    }
  }
  return {
    replies: replies.length, inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0,
    cachedInputTokens: usage.cachedInputTokens ?? 0, costUsd: usage.costUsd ?? 0,
    avgDurationMs: samples ? duration / samples : 0,
  };
}

export function buildSessionContext(input: {
  sessionId: string; backendId: string; messages: MessageRecord[]; inheritedCount?: number;
  systemPrompt: string; hasBeforeRunHooks: boolean;
}): SessionContextSnapshot {
  const { sessionId, backendId, messages, systemPrompt, hasBeforeRunHooks } = input;
  const start = messages.length - contextHistory(backendId, messages).length;
  const items = messages.map((m, index) => ({
    id: m.id, role: m.role, backendId: m.backendId, preview: m.content.slice(0, 80),
    chars: m.content.length, estimatedTokens: estimateTokens(m.content), included: index >= start,
  }));
  const systemPromptEstimatedTokens = estimateTokens(systemPrompt);
  let lastContextAnchor: SessionContextSnapshot["lastContextAnchor"] = null;
  let delta = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.meta?.usage) {
      const {contextTokens, inputTokens, contextWindow} = mergeUsage({}, m.meta.usage);
      const tokens = contextTokens ?? inputTokens;
      if (tokens !== undefined) {
        lastContextAnchor = {
          messageId: m.id, backendId: m.backendId, contextTokens: tokens, contextWindow,
          isFallbackInputTokens: contextTokens === undefined, deltaEstimatedTokensSinceAnchor: delta,
          projectedContextTokens: tokens + delta,
        };
        break;
      }
    }
    delta += items[i]!.estimatedTokens;
  }
  return {
    sessionId, backendId, systemPromptChars: systemPrompt.length, systemPromptEstimatedTokens,
    hasBeforeRunHooks, messages: items, lastContextAnchor,
    estimatedTokens: items.slice(start).reduce((n, item) => n + item.estimatedTokens, systemPromptEstimatedTokens),
    sessionTotals: usageTotals(messages.slice(input.inheritedCount ?? 0).filter(m => m.role === "assistant").map(m => m.meta ?? {})),
  };
}

export interface SessionMarkdownOptions {
  includeTrace?: boolean;
  parentTitle?: string;
}

function isoTime(ms: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "unknown";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

// A throwing trace accessor invalidates only its own field.
function safeRead<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

function toolInput(tool: ToolCallTrace): string {
  try {
    const input = tool.input;
    if (typeof input === "string") return input;
    const path: object[] = [];
    return JSON.stringify(input, function (_, value) {
      if (typeof value === "bigint") return String(value);
      if (value && typeof value === "object") {
        while (path.length && path.at(-1) !== this) path.pop();
        if (path.includes(value)) return "[Circular]";
        path.push(value);
      }
      return value;
    }, 2) ?? "null";
  } catch {
    // A custom toJSON or getter can throw. Keep the rest of the trace exportable.
    return "[Unserializable input]";
  }
}

function traceBlock(summary: string, ...parts: string[]): string {
  const blocks = parts.map(text => {
    let length = 3;
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = "`".repeat(length);
    return [fence, text, fence].join("\n");
  });
  const label = singleLine(summary).replace(/[<>]/g, "");
  return [`<details>\n<summary>${label}</summary>`, ...blocks, "</details>"].join("\n\n");
}

export function formatSessionMarkdown(
  session: SessionRecord, messages: MessageRecord[], options: SessionMarkdownOptions = {},
): string {
  const header = [
    "# " + singleLine(session.title), "", "- Session ID: " + singleLine(session.id), "- Backend: " + singleLine(session.backendId),
  ];
  if (session.model) header.push("- Model: " + singleLine(session.model));
  header.push("- Workspace: " + singleLine(session.cwd));
  if (session.groupName) header.push("- Group: " + singleLine(session.groupName));
  if (session.branch) {
    const {parentId, inheritedCount} = session.branch;
    const parent = options.parentTitle && singleLine(options.parentTitle);
    header.push("- Branch: " + [parent, singleLine(parentId), "继承 " + inheritedCount + " 条消息"].filter(Boolean).join(" · "));
  }
  header.push("- Created: " + isoTime(session.createdAt), "- Updated: " + isoTime(session.updatedAt));
  const sections = [header.join("\n")];
  const roles = {user:"User", assistant:"Assistant", system:"System"};
  messages.forEach((m, index) => {
    sections.push("## " + (index + 1) + ". " + roles[m.role] + " · " + isoTime(m.createdAt));
    const meta = safeRead(() => m.meta) ?? {};
    const summary = [m.backendId, m.model].filter((s): s is string => !!s).map(singleLine);
    const finishReason = safeRead(() => meta.finishReason);
    const duration = safeRead(() => meta.durationMs);
    const usage = safeRead(() => meta.usage);
    if (finishReason === "aborted") summary.push("已中断");
    if (safeRead(() => meta.error) || finishReason === "error") summary.push("错误");
    if (valid(duration)) summary.push(duration + " ms");
    if (usage) {
      const u = mergeUsage(undefined, {
        inputTokens: safeRead(() => usage.inputTokens),
        outputTokens: safeRead(() => usage.outputTokens),
        cachedInputTokens: safeRead(() => usage.cachedInputTokens),
        costUsd: safeRead(() => usage.costUsd),
        contextTokens: safeRead(() => usage.contextTokens),
        contextWindow: safeRead(() => usage.contextWindow),
      });
      if (u.inputTokens !== undefined) summary.push("输入 " + u.inputTokens + " Token");
      if (u.outputTokens !== undefined) summary.push("输出 " + u.outputTokens + " Token");
      if (u.cachedInputTokens !== undefined) summary.push("缓存 " + u.cachedInputTokens);
      if (u.costUsd !== undefined) summary.push("$" + u.costUsd);
      if (u.contextTokens !== undefined || u.contextWindow !== undefined) {
        summary.push("上下文 " + (u.contextTokens ?? "—") + (u.contextWindow === undefined ? "" : " / " + u.contextWindow));
      }
    }
    if (summary.length) sections.push(summary.join(" · "));
    if (options.includeTrace !== false) {
      const thinking = safeRead(() => meta.thinking);
      const tools = safeRead(() => meta.toolCalls);
      if (typeof thinking === "string" && thinking) sections.push(traceBlock("思考", thinking));
      if (Array.isArray(tools)) for (let i = 0; i < tools.length; i++) {
        const tool = safeRead(() => tools[i]);
        if (!tool || typeof tool !== "object" || typeof safeRead(() => tool.id) !== "string") continue;
        const name = safeRead(() => tool.name);
        const status = safeRead(() => tool.status);
        const output = safeRead(() => tool.output);
        if (typeof name !== "string" || !status || !["running", "ok", "error"].includes(status) ||
            (output !== undefined && typeof output !== "string")) continue;
        const parts = [toolInput(tool)];
        if (output !== undefined) parts.push(output);
        sections.push(traceBlock(name + " · " + status, ...parts));
      }
    }
    if (m.content) sections.push(m.content);
  });
  return sections.join("\n\n");
}

export function buildExportDisposition(session: Pick<SessionRecord, "id" | "title">, ext: "md" | "json" = "md"): string {
  const shortId = session.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "session";
  const ascii = "videcy-session-" + shortId + "." + ext;
  const title = session.title.replace(/[\x00-\x1f\x7f/\\"';<>:?*|\uD800-\uDFFF]/gu, "")
    .replace(/\.{2,}/g, "").replace(/\s+/g, " ").trim();
  const safeTitle = Array.from(title).slice(0, 60).join("");
  const filename = safeTitle ? safeTitle + "-" + shortId + "." + ext : ascii;
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function formatSessionExportJson(
  session: SessionRecord,
  messages: MessageRecord[],
  options: { includeTrace?: boolean } = {},
): SessionExportPayload {
  const includeTrace = options.includeTrace !== false;
  return {
    schemaVersion: 1,
    exportedAt: Date.now(),
    session: {
      ...session,
      ...(session.branch ? { branch: { ...session.branch } } : {}),
    },
    messages: messages.map((m) => {
      let meta = m.meta;
      if (meta && !includeTrace) {
        const copy = { ...meta };
        delete copy.thinking;
        delete copy.toolCalls;
        meta = Object.keys(copy).length > 0 ? copy : undefined;
      }
      const record: MessageRecord = {
        id: m.id,
        sessionId: m.sessionId,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      };
      if (m.backendId !== undefined) record.backendId = m.backendId;
      if (m.model !== undefined) record.model = m.model;
      if (meta !== undefined) record.meta = meta;
      return record;
    }),
  };
}

export interface ValidatedSessionImport {
  session: {
    title: string;
    backendId: string;
    model?: string;
    cwd?: string;
    groupName?: string;
    archivedAt?: number;
    branch?: BranchOrigin;
    createdAt: number;
    updatedAt: number;
  };
  messages: Array<{
    role: MessageRecord["role"];
    content: string;
    backendId?: string;
    model?: string;
    meta?: Record<string, unknown>;
    createdAt: number;
  }>;
}

const MAX_IMPORT_MESSAGES = 10_000;
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;
const MAX_CWD_LENGTH = 4096;
const MAX_MESSAGE_CONTENT_LENGTH = 2 * 1024 * 1024;
const MAX_META_DEPTH = 16;
const MAX_META_BYTES = 512 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_ROLES = new Set<MessageRecord["role"]>(["user", "assistant", "system"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function findForbiddenOwnKey(obj: Record<string, unknown>): string | null {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return key;
  }
  return null;
}

function validateSafeJsonTree(
  value: unknown,
  maxDepth: number,
  depth = 0,
): { ok: true } | { ok: false; error: string } {
  if (depth > maxDepth) {
    return { ok: false, error: `meta nesting exceeds max depth (${maxDepth})` };
  }
  if (value === null || typeof value !== "object") return { ok: true };
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const check = validateSafeJsonTree(value[i], maxDepth, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  if (!isPlainRecord(value)) {
    return { ok: false, error: "Invalid non-plain object in meta" };
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return { ok: false, error: `Forbidden property "${key}" in payload` };
    }
    const check = validateSafeJsonTree(value[key], maxDepth, depth + 1);
    if (!check.ok) return check;
  }
  return { ok: true };
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidTimestamp(value: unknown): value is number {
  return isNonNegativeSafeInt(value) && value <= MAX_TIMESTAMP_MS;
}

function parseOptionalTrimmedString(
  value: unknown,
  fieldName: string,
  maxLength: number,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string") return { ok: false, error: `Invalid ${fieldName}` };
  const trimmed = value.trim();
  if (trimmed.length > maxLength) return { ok: false, error: `${fieldName} exceeds max length (${maxLength})` };
  return { ok: true, value: trimmed || undefined };
}

export function validateSessionImportPayload(
  raw: unknown,
): { ok: true; data: ValidatedSessionImport } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Invalid JSON payload" };
  }
  const rootForbidden = findForbiddenOwnKey(raw);
  if (rootForbidden) {
    return { ok: false, error: `Forbidden property "${rootForbidden}" in payload` };
  }
  if (raw.schemaVersion !== 1) {
    return { ok: false, error: "Unsupported schemaVersion (expected 1)" };
  }
  if (!isPlainRecord(raw.session)) {
    return { ok: false, error: "Invalid session object" };
  }
  const s = raw.session;
  const sessionForbidden = findForbiddenOwnKey(s);
  if (sessionForbidden) {
    return { ok: false, error: `Forbidden property "${sessionForbidden}" in session` };
  }
  if (typeof s.title !== "string" || !s.title.trim() || s.title.trim().length > 200) {
    return { ok: false, error: "Invalid session.title (must be 1..200 chars)" };
  }
  if (typeof s.backendId !== "string" || !s.backendId.trim() || s.backendId.trim().length > 120) {
    return { ok: false, error: "Invalid session.backendId (must be 1..120 chars)" };
  }
  const model = parseOptionalTrimmedString(s.model, "session.model", 120);
  if (!model.ok) return model;
  if (s.cwd !== undefined && (typeof s.cwd !== "string" || s.cwd.length > MAX_CWD_LENGTH)) {
    return { ok: false, error: `Invalid session.cwd (must be string <= ${MAX_CWD_LENGTH} chars)` };
  }
  const groupName = parseOptionalTrimmedString(s.groupName, "session.groupName", 80);
  if (!groupName.ok) return groupName;
  if (s.archivedAt !== undefined && s.archivedAt !== null && !isValidTimestamp(s.archivedAt)) {
    return { ok: false, error: "Invalid session.archivedAt" };
  }
  const now = Date.now();
  if (s.createdAt !== undefined && !isValidTimestamp(s.createdAt)) {
    return { ok: false, error: "Invalid session.createdAt" };
  }
  if (s.updatedAt !== undefined && !isValidTimestamp(s.updatedAt)) {
    return { ok: false, error: "Invalid session.updatedAt" };
  }
  const createdAt = s.createdAt ?? now;
  const updatedAt = s.updatedAt ?? createdAt;

  if (!Array.isArray(raw.messages)) {
    return { ok: false, error: "Invalid messages array" };
  }
  if (raw.messages.length > MAX_IMPORT_MESSAGES) {
    return { ok: false, error: `Too many messages (max ${MAX_IMPORT_MESSAGES})` };
  }

  let branch: BranchOrigin | undefined;
  if (s.branch !== undefined && s.branch !== null) {
    if (!isPlainRecord(s.branch)) {
      return { ok: false, error: "Invalid session.branch" };
    }
    const branchForbidden = findForbiddenOwnKey(s.branch);
    if (branchForbidden) {
      return { ok: false, error: `Forbidden property "${branchForbidden}" in session.branch` };
    }
    if (typeof s.branch.parentId !== "string" || !s.branch.parentId.trim() || s.branch.parentId.trim().length > 120) {
      return { ok: false, error: "Invalid session.branch.parentId" };
    }
    if (typeof s.branch.messageId !== "string" || !s.branch.messageId.trim() || s.branch.messageId.trim().length > 120) {
      return { ok: false, error: "Invalid session.branch.messageId" };
    }
    if (!isNonNegativeSafeInt(s.branch.inheritedCount) || s.branch.inheritedCount > raw.messages.length) {
      return { ok: false, error: "Invalid session.branch.inheritedCount" };
    }
    branch = {
      parentId: s.branch.parentId.trim(),
      messageId: s.branch.messageId.trim(),
      inheritedCount: s.branch.inheritedCount,
    };
  }

  const messages: ValidatedSessionImport["messages"] = [];
  for (let i = 0; i < raw.messages.length; i++) {
    const item = raw.messages[i];
    if (!isPlainRecord(item)) {
      return { ok: false, error: `Invalid message at index ${i}` };
    }
    const msgForbidden = findForbiddenOwnKey(item);
    if (msgForbidden) {
      return { ok: false, error: `Forbidden property "${msgForbidden}" in messages[${i}]` };
    }
    if (typeof item.role !== "string" || !VALID_ROLES.has(item.role as MessageRecord["role"])) {
      return { ok: false, error: `Invalid messages[${i}].role` };
    }
    if (typeof item.content !== "string" || item.content.length > MAX_MESSAGE_CONTENT_LENGTH) {
      return { ok: false, error: `Invalid messages[${i}].content` };
    }
    const msgBackend = parseOptionalTrimmedString(item.backendId, `messages[${i}].backendId`, 120);
    if (!msgBackend.ok) return msgBackend;
    const msgModel = parseOptionalTrimmedString(item.model, `messages[${i}].model`, 120);
    if (!msgModel.ok) return msgModel;
    if (item.createdAt !== undefined && !isValidTimestamp(item.createdAt)) {
      return { ok: false, error: `Invalid messages[${i}].createdAt` };
    }
    if (item.meta !== undefined && item.meta !== null) {
      if (!isPlainRecord(item.meta)) {
        return { ok: false, error: `Invalid messages[${i}].meta` };
      }
      const metaTreeCheck = validateSafeJsonTree(item.meta, MAX_META_DEPTH);
      if (!metaTreeCheck.ok) {
        return { ok: false, error: `Invalid messages[${i}].meta: ${metaTreeCheck.error}` };
      }
      if (JSON.stringify(item.meta).length > MAX_META_BYTES) {
        return { ok: false, error: `messages[${i}].meta exceeds max size` };
      }
      if (item.meta.thinking !== undefined && typeof item.meta.thinking !== "string") {
        return { ok: false, error: `Invalid messages[${i}].meta.thinking` };
      }
      if (item.meta.durationMs !== undefined && !valid(item.meta.durationMs)) {
        return { ok: false, error: `Invalid messages[${i}].meta.durationMs` };
      }
      if (item.meta.toolCalls !== undefined && !Array.isArray(item.meta.toolCalls)) {
        return { ok: false, error: `Invalid messages[${i}].meta.toolCalls` };
      }
      if (item.meta.usage !== undefined && !isPlainRecord(item.meta.usage)) {
        return { ok: false, error: `Invalid messages[${i}].meta.usage` };
      }
    }
    messages.push({
      role: item.role as MessageRecord["role"],
      content: item.content,
      backendId: msgBackend.value,
      model: msgModel.value,
      meta: item.meta ?? undefined,
      createdAt: item.createdAt ?? createdAt + i,
    });
  }

  return {
    ok: true,
    data: {
      session: {
        title: s.title.trim(),
        backendId: s.backendId.trim(),
        model: model.value,
        cwd: s.cwd,
        groupName: groupName.value,
        archivedAt: s.archivedAt ?? undefined,
        branch,
        createdAt,
        updatedAt,
      },
      messages,
    },
  };
}
