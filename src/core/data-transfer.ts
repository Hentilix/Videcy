import type { GuardedFetch } from "./network";
import { statSync, lstatSync, readFileSync, renameSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { formatSessionExportJson, normalizeMemoryInput, validateSessionImportPayload } from "./context";
import { normalizeHookInput } from "./hooks";
import { isPathInside } from "./process";
import { redactText, redactNumber, omitImageData, sensitiveBackendId, secretAtModelSeparator } from "./redaction";
import { presets } from "./theme-registry";
import { SettingsError, SETTINGS_DEFAULTS, isValidGitRef, parseNewChatModelSpec, isFixedSetting, validateChatPatch } from "./settings-schema";
import { publicModelSpec, type SettingsManager } from "./settings";
import type { SessionStore } from "./store";
import type { PluginStatus, ProjectRecord, SettingsNamespace } from "./types";

export async function checkUpdate(
  send: GuardedFetch,
  url: string,
  currentVersion: string,
  skippedVersion: string,
  values: readonly string[],
  signal: AbortSignal,
) {
  const redactions = new Set(values);
  const response = await send(url, { redirect: "error", signal }, { redactions });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SettingsError("更新检查失败 HTTP " + response.status);
  }
  const release = await response.json();
  const latestVersion = String(release?.tag_name).replace(/^v/, "");
  const releaseUrl = release?.html_url;
  if (
    !/^\d+\.\d+\.\d+$/.test(latestVersion) ||
    typeof releaseUrl !== "string" ||
    !/^https:\/\/github\.com\/Hentilix\/Videcy\/releases\/tag\/v?\d+\.\d+\.\d+$/i.test(releaseUrl)
  )
    throw new SettingsError("发布信息无效");
  const skipped = skippedVersion.replace(/^v/, "") === latestVersion;
  return {
    currentVersion,
    latestVersion,
    skipped,
    hasUpdate: !skipped && Bun.semver.order(latestVersion, currentVersion) > 0,
    releaseUrl,
    notes: redactText(String(release.body ?? ""), redactions).slice(0, 4000),
    publishedAt: typeof release.published_at === "string" ? redactText(release.published_at, redactions) : null,
    checkedAt: Date.now(),
  };
}

export const backupLimit = 20 * 1024 * 1024;
const sections = [
  "settings",
  "themes",
  "prompts",
  "providers",
  "sessions",
  "projects",
  "memories",
  "hooks",
  "mcp",
  "secrets",
];
const syncSections = ["settings", "themes", "prompts"];
const themeWarning = "已跳过标识符含密钥的自定义主题，相关选择已恢复为预设";
const providerWarning = "已跳过标识符含密钥的自定义后端及其引用";
const modelWarning = "已跳过含密钥的模型规格";
const omittedBackendWarning = "defaultBackendId 回退值含密钥，已省略相关后端引用，恢复时沿用本机配置";
const omittedThemeWarning = "默认主题标识符含密钥，已省略相关主题选择，恢复时沿用本机配置";
const localOnly = ["personalAgent", "channels", "imageGen", "data", "desktop", "system", "network", "security", "projects", "agents", "voice"];
type Obj = Record<string, unknown>;
type Transfer = {
  store: SessionStore;
  settings: SettingsManager;
  cwd: string;
  hasBackend: (id: string) => boolean;
};
function check(valid: unknown, message = "无效备份数据"): asserts valid {
  if (!valid) throw new SettingsError(message);
}
function object(v: unknown): Obj {
  check(v && typeof v === "object" && !Array.isArray(v));
  return v as Obj;
}
function list(v: unknown) {
  check(Array.isArray(v));
  return v.map(object);
}
function selected(v: unknown) {
  if (v === undefined) return sections;
  check(Array.isArray(v) && v.length && v.every((k) => sections.includes(k)), "无效备份分区");
  return v as string[];
}
function scan(v: unknown, depth = 0) {
  check(depth < 64, "备份嵌套过深");
  if (v && typeof v === "object")
    for (const [k, child] of Object.entries(v)) {
      check(!["__proto__", "prototype", "constructor"].includes(k) && !/(^|[\\/])\.\.([\\/]|$)/.test(k));
      if (typeof child === "string" && /path|dir|cwd|shell|^id$|filter/i.test(k))
        check(!/(^|[\\/])\.\.([\\/]|$)|\x00/.test(child), "非法路径");
      scan(child, depth + 1);
    }
}
// Only user-defined maps can contain credentials in their keys. Schema names are protocol data.
const customMaps = new Set(["env", "customHeaders", "modelMapping", "extraBody", "input", "output", "payload"]);
// Only these containers have typed children. An extension never re-enters the protocol schema.
const metaFields = new Map([
  ["meta", new Set(["attachments", "thinking", "toolCalls", "usage", "durationMs", "compaction", "error", "finishReason", "fallbackFrom"])],
  ["attachments", new Set(["id", "name", "mimeType", "size", "dataUrl"])],
  ["toolCalls", new Set(["id", "name", "input", "output", "isError", "status"])],
  ["usage", new Set(["inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens", "costUsd", "contextTokens", "contextWindow"])],
  ["compaction", new Set(["version", "coveredCount", "totalCoveredMessages", "keptRecentCount", "coveredUntilMessageId",
    "excludedMessageIds", "focus", "beforeTokens", "afterTokens", "summaryTokens", "createdAt"])],
]);
const settingReferences = new Set([
  "defaultBackendId", "codingAgentBackendId", "lightPreset", "darkPreset", "newChatModel", "fallbackModels",
  "memoryToolModel", "skillModel", "autoCompactSummaryModel", "toolModel", "visionFallbackModel",
]);
const sessionLinks = new Set(["session.id", "messages.id", "messages.sessionId", "branch.parentId", "branch.messageId",
  "compaction.coveredUntilMessageId", "compaction.excludedMessageIds"]);
const requiredCounts = new Set(["coveredCount", "totalCoveredMessages", "keptRecentCount", "beforeTokens",
  "afterTokens", "summaryTokens", "createdAt"]);
function scrub(data: unknown, values: readonly string[], diagnostic = false, field = "", section = "", custom = false, parent = ""): unknown {
  const clean = (s: string) =>
    redactText(diagnostic ? omitImageData(s) : s, values).replace(
      /\b(Bearer|Basic)\s+[^\s"'<>]+|\bsk-[\w-]{6,}/gi,
      "[REDACTED]",
    );
  if (custom && typeof data === "number") return redactNumber(data, values);
  if (typeof data === "string") {
    // Decimal counters can match digits inside generated UUIDs. Keep references stable on overwrite.
    if (!custom && section === "sessions" && sessionLinks.has(parent + "." + field) &&
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(data))
      return redactText(data, values.filter(value => !/^\d+$/.test(value)));
    if (custom) return clean(data);
    if (section === "settings" && (isFixedSetting(parent, field, data) || settingReferences.has(field))) return data;
    if ((section === "sessions" && field === "backendId" ||
         section === "providers" && parent.startsWith("acp:") && field === "linkedProviderId") &&
        !sensitiveBackendId(data, values)) return data;
    if (section === "themes" && field === "base") return data;
    if (field === "role" && ["assistant", "system", "user"].includes(data)) return data;
    return clean(data);
  }
  if (Array.isArray(data)) return data.map((v) => scrub(v, values, diagnostic, field, section, custom, parent));
  if (data && typeof data === "object") {
    const declared = !custom && section === "sessions" && metaFields.get(field);
    return Object.fromEntries(Object.entries(data).filter(([k, v]) => {
      // Optional trace counters must remain numbers when present. Extension data keeps its mask.
      const counter = declared && declared.has(k) && (field === "usage" || field === "meta" && k === "durationMs");
      return !counter || typeof v !== "number" || redactNumber(v, values) === v;
    }).map(([k, v]) => {
      if (declared && field === "compaction" && k === "version" && v === 1) return [k, v];
      if (declared && typeof v === "number" &&
          (field === "compaction" && requiredCounts.has(k) || field === "attachments" && k === "size")) {
        if (redactNumber(v, values) === v) return [k, v];
        let replacement = 0;
        while (values.includes(String(replacement))) replacement++;
        return [k, replacement];
      }
      if (!custom && declared && field === "meta" && k === "fallbackFrom" &&
          typeof v === "string" && !sensitiveBackendId(v, values)) return [k, v];
      const userDefined = custom || !!declared && !declared.has(k);
      const link = field === "compaction" && sessionLinks.has(field + "." + k) &&
        (typeof v === "string" || Array.isArray(v) && v.every(id => typeof id === "string"));
      const freeValue = userDefined || customMaps.has(k) || !!declared && !metaFields.has(k) && !link;
      return [
        userDefined || field === "mcp" ? clean(k) : k,
        scrub(v, values, diagnostic, k, section || k, freeValue, field),
      ];
    }));
  }
  return data;
}
function mcpServers(store: SessionStore) {
  const configs = store.getSetting<Record<string, { servers?: Obj }>>("plugins:configs");
  return configs?.["user:mcp-client"]?.servers ?? {};
}
export function exportBackup(ctx: Transfer, body: Obj, sync = false) {
  const { store, settings, hasBackend } = ctx;
  const pick = selected(sync ? syncSections : body.sections);
  check(body.includeSecrets === undefined || typeof body.includeSecrets === "boolean");
  const include = !sync && body.includeSecrets === true;
  check(!include || body.confirmIncludeSecrets === true, "必须再次确认导出明文密钥");
  settings.requireUnlocked();
  const snapshot = settings.getPublicSnapshot(hasBackend);
  const warnings = new Set<string>();
  const protectedValues = settings.collectRedactionValues();
  for (const server of Object.values(mcpServers(store)))
    for (const field of ["env", "headers"]) {
      const fields = object(server)[field];
      if (fields)
        for (const value of Object.values(object(fields)))
          if (typeof value === "string" && value) protectedValues.push(value);
    }
  const sensitive = (id: string) => redactText(id, protectedValues) !== id;
  snapshot.customThemes = snapshot.customThemes.filter(t => !sensitive(t.id));
  if (snapshot.customThemes.length !== settings.getCustomThemes().length) warnings.add(themeWarning);
  const themes: Partial<typeof snapshot.themes> = { ...snapshot.themes };
  const sensitiveTheme = (id: string) => presets.some(p => p.id === id) ? protectedValues.includes(id) : sensitive(id);
  for (const key of ["lightPreset", "darkPreset"] as const) {
    if (!sensitiveTheme(snapshot.themes[key])) continue;
    const fallback = SETTINGS_DEFAULTS.themes[key];
    if (sensitiveTheme(fallback)) {
      delete themes[key];
      warnings.add(omittedThemeWarning);
    } else {
      themes[key] = fallback;
      warnings.add(themeWarning);
    }
  }
  const providers = settings.exportProviderSettings();
  // Decide from the original ID, never by inspecting a redaction placeholder.
  const portable = (id: string) => {
    if (!id || !sensitiveBackendId(id, protectedValues)) return true;
    warnings.add(providerWarning);
    return false;
  };
  const backendFallback = () => {
    const id = SETTINGS_DEFAULTS.general.defaultBackendId;
    if (portable(id)) return id;
    warnings.add(omittedBackendWarning);
    return undefined;
  };
  for (const [id, record] of Object.entries(providers)) {
    if (!portable(id)) delete providers[id];
    else if ("linkedProviderId" in record && record.linkedProviderId && !portable(record.linkedProviderId))
      delete record.linkedProviderId;
  }
  const portableModel = (spec: string) => {
    if (!spec || spec === "auto" || spec === "lastUsed") return true;
    if (!portable(spec.split("::", 1)[0])) return false;
    if (publicModelSpec(spec, protectedValues, hasBackend) === spec) return true;
    warnings.add(modelWarning);
    return false;
  };
  const chat = settings.getChat(), models = settings.getModels();
  if (!portable(settings.getAgents().codingAgentBackendId)) snapshot.agents.codingAgentBackendId = "";
  for (const key of ["newChatModel", "skillModel", "autoCompactSummaryModel"] as const)
    if (!portableModel(chat[key])) snapshot.chat[key] = "";
  if (!portableModel(snapshot.memory.memoryToolModel)) snapshot.memory.memoryToolModel = "";
  snapshot.chat.fallbackModels = chat.fallbackModels.filter(portableModel);
  for (const key of ["toolModel", "visionFallbackModel"] as const)
    if (!portableModel(models[key])) snapshot.models[key] = "";
  const data: Obj = {};
  if (pick.includes("settings")) {
    const prefs: Obj = {};
    for (const ns of Object.keys(SETTINGS_DEFAULTS) as SettingsNamespace[]) {
      if (sync && localOnly.includes(ns)) continue;
      prefs[ns] = snapshot[ns];
    }
    prefs.themes = themes;
    if (!portable(settings.getGeneral().defaultBackendId)) {
      const general: Partial<typeof snapshot.general> = { ...snapshot.general };
      const fallback = backendFallback();
      if (fallback) general.defaultBackendId = fallback;
      else delete general.defaultBackendId;
      prefs.general = general;
    }
    data.settings = prefs;
  }
  if (pick.includes("themes")) data.themes = snapshot.customThemes;
  if (pick.includes("prompts")) data.prompts = snapshot.prompts;
  if (pick.includes("providers")) data.providers = providers;
  if (pick.includes("sessions"))
    data.sessions = store
      .listAllSessionsWithMessages()
      .map(({ session, messages }) => {
        const payload = formatSessionExportJson(session, messages);
        for (const row of [payload.session, ...payload.messages]) {
          if (!row.backendId || portable(row.backendId)) continue;
          const fallback = backendFallback();
          if (fallback) row.backendId = fallback;
          else Reflect.deleteProperty(row, "backendId");
        }
        return payload;
      });
  if (pick.includes("projects")) data.projects = store.listProjects();
  if (pick.includes("hooks")) data.hooks = store.listHooks();
  if (pick.includes("memories")) data.memories = store.listMemories();
  if (pick.includes("mcp"))
    data.mcp = Object.fromEntries(
      Object.entries(mcpServers(store)).map(([name, value]) => {
        const { type, command, url, timeoutMs } = object(value);
        const rest: Obj = {};
        if (typeof type === "string" && ["stdio", "http", "sse", "streamable-http"].includes(type)) rest.type = type;
        if (typeof command === "string") rest.command = command;
        if (typeof url === "string") rest.url = URL.parse(url)?.origin;
        if (typeof timeoutMs === "number") rest.timeoutMs = timeoutMs;
        return [name, rest];
      }),
    );
  const raw = include ? settings.exportRawCredentials() : undefined;
  const safe = object(scrub(data, protectedValues));
  if (raw) {
    if (pick.includes("secrets")) safe.secrets = raw.secrets;
    if (pick.includes("providers")) safe.providers = { ...raw.providers, ...raw.acpProviders };
    if (pick.includes("mcp")) safe.mcp = mcpServers(store);
  }
  return { format: "videcy-backup", schemaVersion: 1, exportedAt: Date.now(), sections: safe, warnings: [...warnings] };
}

export function importBackup(ctx: Transfer, body: Obj, sync = false) {
  const { store, settings, cwd, hasBackend } = ctx;
  const payload = object(body.payload),
    mode = body.mode ?? "merge";
  check(mode === "merge" || mode === "overwrite");
  scan(payload);
  check(payload.format === "videcy-backup" && payload.schemaVersion === 1);
  check(Object.keys(payload).every((k) => ["format", "schemaVersion", "sections", "exportedAt", "warnings"].includes(k)));
  check(payload.warnings === undefined || Array.isArray(payload.warnings) &&
    payload.warnings.every(w => [themeWarning, providerWarning, modelWarning, omittedThemeWarning, omittedBackendWarning].includes(w)));
  const data = object(payload.sections);
  check(Object.keys(data).length && Object.keys(data).every((k) => sections.includes(k)));
  const pick = selected(sync ? syncSections : body.sections);
  const imported: Record<string, number> = {},
    skipped: Record<string, number> = {},
    warnings: string[] = [...(payload.warnings ?? [])];
  function skip(section: string, exists: unknown, unavailable = false) {
    const conflict = unavailable || mode === "merge" && !!exists;
    const counts = conflict ? skipped : imported;
    counts[section] = (counts[section] ?? 0) + 1;
    return conflict;
  }
  const has = (section: string) => pick.includes(section) && Object.hasOwn(data, section);
  const omittedBackend = warnings.includes(omittedBackendWarning);
  const values = settings.collectRedactionValues();
  const localDefault = settings.resolveDefaultBackendId(hasBackend);
  const restoredProviders = new Set<string>();
  const available = (id: string) => hasBackend(id) || restoredProviders.has(id);
  function referenceIssue(ref: unknown, backendOnly = false) {
    if (typeof ref !== "string" || !ref || ref === "auto") return;
    const id = backendOnly ? ref : parseNewChatModelSpec(ref).backendId;
    if (!id) return;
    if (sensitiveBackendId(id, values) || (!backendOnly && publicModelSpec(ref, values, available) !== ref))
      return "含有本机密钥";
    if (!available(id)) return "引用的后端不存在";
  }
  // Only examine values, never protocol keys. Fixed enums and built-in action IDs remain valid.
  function matchesSecret(value: unknown, parent: string, key: string): boolean {
    if (typeof value === "string") return !isFixedSetting(parent, key, value) && redactText(value, values) !== value;
    if (Array.isArray(value)) return value.some(item => matchesSecret(item, parent, key));
    return !!value && typeof value === "object" &&
      Object.entries(value).some(([child, item]) => matchesSecret(item, key, child));
  }
  const skippedThemes = new Set<string>();
  return store.transaction(() => {
    // Creating a theme can initialize its preferences in this same transaction.
    const existingSettings = new Set(Object.keys(SETTINGS_DEFAULTS).filter(ns => store.getSetting("settings:" + ns)));
    if (has("themes"))
      for (const row of list(data.themes)) {
        const { id, updatedAt, ...patch } = row;
        check(typeof id === "string");
        const exists = settings.getCustomThemes().some((t) => t.id === id);
        const sensitive = matchesSecret(row, "", "customThemes");
        if (sensitive) {
          skippedThemes.add(id);
          warnings.push("自定义主题含有本机密钥，已跳过");
        }
        if (!skip("themes", exists, sensitive))
          settings.customTheme(exists ? "PUT" : "POST", exists ? id : undefined, exists ? patch : { id, ...patch });
      }
    if (has("providers")) {
      const existing = settings.exportProviderSettings();
      for (const [id, record] of Object.entries(object(data.providers))) {
        const { custom, updatedAt, ...patch } = object(record);
        check(/^(api|acp):[a-z0-9][a-z0-9_-]{0,47}$/.test(id));
        if (skip("providers", Object.hasOwn(existing, id))) continue;
        // Provider updates merge omitted fields. Clear a removed link on overwrite.
        if (mode === "overwrite" && id.startsWith("acp:") && !Object.hasOwn(patch, "linkedProviderId"))
          patch.linkedProviderId = null;
        if (id.startsWith("acp:") && typeof patch.linkedProviderId === "string" &&
            sensitiveBackendId(patch.linkedProviderId, values)) {
          delete patch.linkedProviderId;
          warnings.push("ACP linkedProviderId 含有本机密钥，已保留本机关联");
        }
        settings.changeProvider(id, patch, custom === true && !Object.hasOwn(existing, id) ? "create" : "update");
        restoredProviders.add(id);
      }
    }
    if (has("settings"))
      for (const [ns, entry] of Object.entries(object(data.settings))) {
        check(Object.hasOwn(SETTINGS_DEFAULTS, ns));
        if (sync && localOnly.includes(ns)) throw new SettingsError("同步分区无效");
        if (skip("settings", existingSettings.has(ns))) continue;
        const patch = { ...object(entry) };
        // Omit conflicting scalar fields so updateNamespace keeps the destination's values.
        for (const [key, value] of Object.entries(patch)) {
          check(Object.hasOwn(SETTINGS_DEFAULTS[ns as SettingsNamespace], key));
          const path = ns + "." + key;
          if (path === "chat.fallbackModels") {
            // Check the original list before any entries are removed, including the five-item limit.
            const { fallbackModels } = validateChatPatch({ fallbackModels: value });
            patch[key] = fallbackModels!.filter((ref, index) => {
              const issue = referenceIssue(ref);
              if (issue) warnings.push(path + "[" + index + "] " + issue + "，已跳过");
              return !issue;
            });
            continue;
          }
          let issue: string | undefined;
          if (ns === "themes" && typeof value === "string") {
            if (values.includes(value) || skippedThemes.has(value) || matchesSecret(value, ns, key))
              issue = "主题或其引用含有本机密钥";
          } else if (settingReferences.has(key)) {
            issue = referenceIssue(value, ns === "general" || ns === "agents");
          } else if (matchesSecret(value, ns, key)) issue = "含有本机密钥";
          if (!issue) continue;
          if (path === "general.defaultBackendId" && !sensitiveBackendId(localDefault, values))
            patch[key] = localDefault;
          else delete patch[key];
          warnings.push(path + " " + issue + "，已保留本机设置");
        }
        if (ns === "projects")
          for (const k of ["defaultCwd", "worktreesDir"]) {
            const path = patch[k];
            if (typeof path === "string" && path && !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
              patch[k] = k === "defaultCwd" ? cwd : "";
              warnings.push("项目目录不存在，已重置");
            }
          }
        settings.updateNamespace(ns, patch, available);
      }
    if (has("prompts"))
      for (const row of list(data.prompts)) {
        const { id, updatedAt, ...patch } = row;
        check(
          typeof patch.name === "string" && typeof patch.content === "string" && typeof patch.title === "string",
        );
        const prev = settings.listPrompts().find((p) => p.name === patch.name || p.id === id);
        if (skip("prompts", prev)) continue;
        if (prev) settings.updatePrompt(prev.id, patch);
        else settings.createPrompt({ ...patch, name: patch.name, title: patch.title, content: patch.content });
      }
    if (has("secrets"))
      for (const [key, entry] of Object.entries(object(data.secrets))) {
        const { value, note } = object(entry);
        check(typeof value === "string");
        if (!skip("secrets", settings.createSecretsService().has(key))) settings.setSecret(key, value, note);
      }
    if (has("sessions")) {
      // Providers and credentials may have changed earlier in this transaction.
      const secrets = settings.collectRedactionValues();
      const sensitive = (id: string) => sensitiveBackendId(id, secrets);
      const usable = (id: string | undefined): id is string => !!id && available(id) && !sensitive(id);
      const fallback = [localDefault, SETTINGS_DEFAULTS.general.defaultBackendId].find(usable);
      let changed = false;
      // Resolve parent maps first because the newest (child) session can appear first.
      const restored = new Map<string, { id: string; messages: Map<string, string> }>();
      const sessions = list(data.sessions).map((row) => {
        const raw = object(row.session),
          id = raw.id;
        check(typeof id === "string" && /^[\w-]{1,128}$/.test(id) && !restored.has(id));
        const existing = store.getSession(id);
        // Only our explicitly redacted backups may omit this required session field.
        const omitted = !Object.hasOwn(raw, "backendId") && omittedBackend;
        const result = validateSessionImportPayload(omitted
          ? { ...row, session: { ...raw, backendId: existing?.backendId ?? settings.resolveDefaultBackendId(available) } }
          : row);
        check(result.ok, "会话格式错误");
        const { session, messages } = result.data;
        const replace = omitted || sensitive(session.backendId);
        const keep = existing && usable(existing.backendId) ? existing : undefined;
        const backend = replace ? keep?.backendId ?? fallback : session.backendId;
        const skipped = skip("sessions", existing, !backend);
        if (!backend) warnings.push("没有安全可用的本机默认后端，已跳过会话");
        if (!skipped && backend) {
          if (replace) {
            session.backendId = backend;
            session.model = keep?.model;
            changed = true;
          }
          for (const record of [session, ...messages]) {
            if (record.backendId && sensitive(record.backendId)) {
              record.backendId = backend;
              delete record.model;
              changed = true;
            }
            if (record.model && (redactText(record.model, secrets) !== record.model ||
                secretAtModelSeparator((record.backendId ?? backend) + "::" + record.model, secrets))) {
              delete record.model;
              changed = true;
            }
            const meta = "meta" in record ? record.meta : undefined;
            if (typeof meta?.fallbackFrom === "string" && sensitive(meta.fallbackFrom)) {
              delete meta.fallbackFrom;
              changed = true;
            }
          }
        }
        const current = existing ? store.listMessages(id) : [];
        const currentIds = new Set(current.map((m) => m.id));
        const sourceIds = new Set(result.data.messages.map((m) => m.sourceId));
        const ids = new Map<string, string>();
        for (const [index, message] of result.data.messages.entries()) {
          if (!message.sourceId) continue;
          check(!ids.has(message.sourceId), "会话消息 ID 重复");
          const prev = current[index];
          if (currentIds.has(message.sourceId)) ids.set(message.sourceId, message.sourceId);
          else if (prev && !sourceIds.has(prev.id) && prev.role === message.role && prev.content === message.content && prev.createdAt === message.createdAt)
            ids.set(message.sourceId, prev.id);
          else if (!skipped) ids.set(message.sourceId, crypto.randomUUID());
        }
        restored.set(id, { id, messages: ids });
        return { id, raw, skipped, existing, ids, ...result.data };
      });
      if (changed) warnings.push("会话已沿用本机后端或移除含密钥的模型和后端引用");
      for (const { id, raw, skipped, existing, ids, session, messages } of sessions) {
        if (skipped) continue;
        if (session.branch) {
          const { parentId, messageId: sourceId } = session.branch;
          const parent = restored.get(parentId);
          const messageId = parent?.messages.get(sourceId);
          if (parent && messageId) session.branch = { ...session.branch, parentId: parent.id, messageId };
          else if (parent || !store.listMessages(parentId).some((m) => m.id === sourceId)) {
            delete session.branch;
            warnings.push("找不到分支来源消息，已恢复为独立会话");
          }
        }
        let path = session.cwd;
        if (!path || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
          path = cwd;
          warnings.push("会话工作目录不存在，已使用当前目录");
        }
        store.importSession({ session: { ...session, cwd: path }, messages, restoreId: id, restoreMessageIds: ids, overwrite: !!existing });
        if (raw.favorite === true || raw.pinnedAt)
          store.updateSession(id, { favorite: raw.favorite === true, pinned: !!raw.pinnedAt });
      }
      for (const { id, existing, skipped } of sessions) {
        if (!existing || skipped) continue;
        const count = store.detachMissingBranchOrigins(id);
        if (count) warnings.push(`备份缺少来源消息，${count} 个已有分支已转为独立会话`);
      }
    }
    for (const section of ["memories", "hooks", "projects"] as const)
      if (has(section))
        for (const row of list(data[section])) {
          const { id, createdAt, updatedAt, ...patch } = row;
          check(typeof id === "string" && /^[\w-]{1,128}$/.test(id));
          if (section === "memories") {
            const input = normalizeMemoryInput(patch, values),
              prev = store.getMemory(id);
            if (!skip(section, prev)) prev ? store.updateMemory(id, input) : store.createMemory(input, id);
          } else if (section === "hooks") {
            const input = normalizeHookInput(patch, values),
              prev = store.getHook(id);
            if (skip(section, prev)) continue;
            if (input.enabled) {
              input.enabled = false;
              warnings.push("导入的钩子已停用，请检查后启用");
            }
            prev ? store.updateHook(id, input) : store.createHook(input, id);
          } else {
            const { name, path, baseBranch, pinnedRefs, sortOrder, visible, isDefault } = patch;
            check(
              typeof name === "string" &&
                name.trim() &&
                typeof path === "string" &&
                isAbsolute(path) &&
                isValidGitRef(baseBranch) &&
                typeof sortOrder === "number" &&
                typeof visible === "boolean" &&
                typeof isDefault === "boolean" &&
                typeof createdAt === "number" &&
                typeof updatedAt === "number",
            );
            for (const ref of list(pinnedRefs))
              check(
                ["instruction", "file", "skill"].includes(String(ref.kind)) &&
                  typeof ref.value === "string" &&
                  !/(^|[\\/])\.\.([\\/]|$)/.test(ref.value),
              );
            const existing = store.listProjects().find((p) => p.path === path || p.id === id);
            if (skip(section, existing)) continue;
            check(!existing || existing.path === path);
            store.saveProject({
              id: existing?.id ?? id,
              createdAt,
              updatedAt,
              name,
              path,
              baseBranch,
              sortOrder,
              visible,
              isDefault,
              trusted: false,
              pinnedRefs: pinnedRefs as ProjectRecord["pinnedRefs"],
            });
          }
        }
    if (has("mcp")) {
      const servers = mcpServers(store);
      for (const [name, entry] of Object.entries(object(data.mcp))) {
        const server = object(entry);
        check(
          /^[\w.-]{1,80}$/.test(name) && (typeof server.command === "string" || typeof server.url === "string"),
        );
        if (skip("mcp", Object.hasOwn(servers, name))) continue;
        servers[name] = { ...server, enabled: false, autoConnect: false };
      }
      if (imported.mcp) {
        const configs = store.getSetting<Obj>("plugins:configs") ?? {};
        store.setSetting("plugins:configs", { ...configs, "user:mcp-client": { servers } });
        warnings.push("MCP 已停用，请重启并检查后启用");
      }
    }
    return { ok: true, mode, imported, skipped, warnings };
  });
}

export function syncBackup(ctx: Transfer, direction: unknown) {
  ctx.settings.requireUnlocked();
  check(direction === "push" || direction === "pull" || direction === "both");
  const { syncDir, syncEnabled } = ctx.settings.getData();
  check(
    syncEnabled && syncDir && statSync(syncDir, { throwIfNoEntry: false })?.isDirectory(),
    "请先启用同步并选择目录",
  );
  const root = realpathSync(syncDir),
    snapshotPath = join(root, "videcy-sync-snapshot.json");
  const file = lstatSync(snapshotPath, { throwIfNoEntry: false });
  check(isPathInside(root, snapshotPath) && (!file || file.isFile()), "同步路径无效");
  let report;
  if (direction !== "push" && (file || direction === "pull")) {
    check(file && file.size <= backupLimit, "快照不存在或超过 20 MiB");
    report = importBackup(ctx, { payload: JSON.parse(readFileSync(snapshotPath, "utf8")) }, true);
  }
  const warnings = new Set(report?.warnings);
  if (direction !== "pull") {
    const tmp = snapshotPath + "." + crypto.randomUUID();
    const snapshot = exportBackup(ctx, {}, true);
    for (const warning of snapshot.warnings) warnings.add(warning);
    const contents = JSON.stringify(snapshot);
    check(Buffer.byteLength(contents) <= backupLimit);
    try {
      writeFileSync(tmp, contents, { flag: "wx", mode: 0o600 });
      renameSync(tmp, snapshotPath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  const syncedAt = Date.now();
  ctx.settings.updateNamespace("data", { lastSyncedAt: syncedAt }, ctx.hasBackend);
  return { ...report, warnings: [...warnings], ok: true, direction, snapshotPath, syncedAt };
}

export function diagnostics(ctx: Transfer, plugins: PluginStatus[], dir: string, version: string) {
  const { settings, store } = ctx;
  const status = settings.getSecretStorageStatus();
  settings.requireUnlocked(status);
  const { backend, ready, encryptedCount, plaintextCount, decryptErrors } = status;
  const network = settings.getNetwork(),
    file = join(dir, "logs/network-requests.log");
  const logs: Obj[] = [];
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
    for (const line of readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).slice(-20)) {
      try {
        const row = JSON.parse(line);
        const summary: Obj = {};
        for (const field of ["ts", "status", "durationMs", "attempt"])
          if (typeof row?.[field] === "number") summary[field] = row[field];
        logs.push(summary);
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        logs.push({ invalid: true });
      }
    }
  }
  return scrub(
    {
      version,
      secretStorage: { backend, ready, encryptedCount, plaintextCount, decryptErrors: decryptErrors.length },
      storage: store.getStorageStats(),
      plugins: plugins.map(({ name, status }) => ({ name, status })),
      settings: {
        proxyType: network.proxy.type,
        proxyEnabled: network.proxy.enabled,
        timeoutMs: network.timeoutMs,
        requestLog: network.requestLog,
        historyRetentionDays: settings.getChat().historyRetentionDays,
      },
      hookLogs: store
        .listHookLogs({ limit: 20 })
        .map(({ event, status, durationMs, exitCode, createdAt }) => ({
          event,
          status,
          durationMs,
          exitCode,
          createdAt,
        })),
      networkLogs: logs,
    },
    settings.collectRedactionValues(),
    true,
  );
}
