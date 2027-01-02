import { PairingGate, authFetch, requirePairing } from "./PairingGate";
import {display, KeybindingRegistry, matchBinding} from "./keybindings";
import {applyColors,presets as themePresets,isSafeCssColor,isSafeFontFamily} from "./themes";
import {resolveUiLanguage,t,selectionPrompt} from "./i18n";
import {playSound} from "./sound";
import { SETTINGS_DEFAULTS, type SettingsTab } from "../core/settings-schema";
import {Composer} from "./Composer";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { collectRecentDirectories, Sidebar } from "./Sidebar";
import { TopBar, type RightPanel } from "./TopBar";
import { OutlinePanel } from "./OutlinePanel";
import { Icon } from "./icons";
import type { ArtifactTreeEntry } from "./ArtifactPanel";
import type { CommandInfo, PluginFile, PresetWithOwner, RouteSummary, StudioDraft } from "./PluginStudio";
import { createLazy, LazyPanelBoundary } from "./LazyPanel";
import { SettingsModal } from "./SettingsModal";
import { CommandPalette, type CommandPaletteItem } from "./CommandPalette";
import { InspectorPanel, WidgetActions, widgetPayload } from "./InspectorPanel";
import type { SideChatTurn } from "./SideChatPanel";
import { getSpeechRecognitionCtor, getSpeechSynthesisApi, readImageFiles, stripMarkdownForSpeech, type SpeechRecognitionCtor } from "./media";
import { Markdown } from "./Markdown";
import { DEFAULT_GENERAL_SETTINGS, isThemeMode } from "../core/settings-schema";
import { MessageMetrics, MessageTrace } from "./MessageTrace";
import { applyToolEvent, contextHistory, isBranchMergeMessage, isCompactionMessage, parseCompactArgs, mergeUsage, withQuote } from "../core/context";
import {
  isCompletedReply,
  type LeadService,
  type CompactSessionOptions,
  type PublicSettingsSnapshot,
  type GeneralSettings,
  type SettingsNamespace,
  type SettingsResetRequest,
  type KernelEventMap,
  type ThemeMode,
  type UiDensity,
  type UiFontSize,
  type ImageAttachment,
  type MessageRecord,
  type PluginStatus,
  type PluginHookSummary,
  type PluginWidget,
  type PluginWidgetSummary,
  type SessionImportResult,
  type WidgetAction,
  type WidgetPayload,
  type SessionRecord,
  type RemoteHostRecord,
  type SessionSearchHit,
  type SessionUpdatePatch,
  type RunStreamEvent,
  type ToolCallTrace,
  type ToolMetadata,
  type UsageInfo,
  type UsageStatsSummary,
  type SessionContextSnapshot,
  type SessionRunSnapshot as SessionRunState,
} from "../core/types";

const LazyArtifactPanel = createLazy(async () => ({ default: (await import("./ArtifactPanel")).ArtifactPanel }));
const LazySideChatPanel = createLazy(async () => ({ default: (await import("./SideChatPanel")).SideChatPanel }));
const LazyPluginStudio = createLazy(async () => ({ default: (await import("./PluginStudio")).PluginStudio }));
const LazyBranchTreeModal = createLazy(async () => ({ default: (await import("./BranchTreeModal")).BranchTreeModal }));
const LazyBoardModal = createLazy(async () => ({ default: (await import("./BoardModal")).BoardModal }));

const DRAFTS_STORAGE_KEY = "videcy:drafts";
const PENDING_QUEUE_KEY = "videcy:pending-queue";
const stashKey = (id: string) => `videcy:stash:${id}`;
type DraftSelection = { workspaceKey: string; paths: Set<string> };
type DraftSnapshot = { text: string; selection?: DraftSelection };

// Keep plain-text stashes compatible and swap text and selections in one storage write.
const stashPrefix = "\0videcy:stash:1\0";
function encodeStash(text: string, selection?: DraftSelection) {
  if (!selection && !text.startsWith(stashPrefix)) return text;
  return stashPrefix + JSON.stringify({ text, workspaceKey: selection?.workspaceKey, paths: selection ? [...selection.paths] : [] });
}

function readStash(key: string): DraftSnapshot {
  const raw = localStorage.getItem(key) ?? "";
  if (!raw.startsWith(stashPrefix)) return { text: raw };
  const { text, workspaceKey, paths } = JSON.parse(raw.slice(stashPrefix.length));
  if (typeof text !== "string" || !Array.isArray(paths) || !paths.every(path => typeof path === "string") ||
      (paths.length && typeof workspaceKey !== "string")) throw new Error("暂存草稿格式无效");
  return { text, selection: paths.length ? { workspaceKey, paths: new Set(paths) } : undefined };
}

const THEME_STORAGE_KEY = "videcy:theme";

function loadTheme(): ThemeMode {
  try {
    const theme = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(theme) ? theme : DEFAULT_GENERAL_SETTINGS.theme;
  } catch {
    return DEFAULT_GENERAL_SETTINGS.theme;
  }
}

function loadDrafts(key = DRAFTS_STORAGE_KEY): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (data && typeof data === "object" && !Array.isArray(data) &&
        Object.values(data).every(value => typeof value === "string")) return data;
    console.warn("Invalid session drafts");
  } catch (error) {
    console.warn("Cannot restore session drafts", error);
  }
  return {};
}

function saveDrafts(drafts: Record<string, string>, key = DRAFTS_STORAGE_KEY, onError?: (error: unknown) => void): boolean {
  try {
    if (Object.keys(drafts).length) sessionStorage.setItem(key, JSON.stringify(drafts));
    else sessionStorage.removeItem(key);
    return true;
  } catch (error) {
    if (onError) onError(error);
    else console.warn("Cannot persist session drafts", error);
    return false;
  }
}

async function readApiError(res: Response, fallback: string): Promise<string> {
  let detail = fallback;
  try {
    const data = await res.json();
    detail = data.error ?? data.status?.error ?? fallback;
    if (data.rolledBack) detail = "[Rolled back] " + detail;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return `${detail} (${res.status})`;
}

async function api(path: string, init?: RequestInit) {
  const res = await authFetch(path, init);
  if (!res.ok) throw new Error(await readApiError(res, `${init?.method ?? "GET"} ${path}`));
  return res;
}

async function remoteTerminalRunning(key: string, signal: AbortSignal) {
  const res = await api("/api/ext/remote-hosts/runs?" + key, {signal});
  const {runs}: {runs: {status:string}[]} = await res.json();
  return runs.some(run => run.status === "running");
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

interface BackendInfo {
  models?:string[];
  id: string;
  name: string;
  kind: "cli" | "api" | "local" | "acp";
  description: string;
  defaultModel?: string;
  available: boolean;
}

interface RenderedWidget {
  id: string;
  title: string;
  slot: PluginWidget["slot"];
  payload: WidgetPayload;
}

function upsertMessage(messages: MessageRecord[], message: MessageRecord) {
  return messages.some(m => m.id === message.id) ? messages : [...messages, message];
}

function flattenTreeFiles(entries: ArtifactTreeEntry[], acc: string[] = []): string[] {
  for (const entry of entries) {
    if (entry.kind === "file") acc.push(entry.path);
    else if (entry.children) flattenTreeFiles(entry.children, acc);
  }
  return acc;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const WORKSPACE_FILES_CACHE_TTL_MS = 30_000;
const MAX_MENTION_FILES = 5;
const MAX_SPECULATIVE_READS = 10;
const MAX_SINGLE_MENTION_BYTES = 32_768;
const MAX_TOTAL_MENTION_BYTES = 65_536;

const mentionPunctuation = /[,.;:!?)\]]+$/;
function fileMention(path: string) {
  return "@" + (/[\s@"]/.test(path) || mentionPunctuation.test(path) ? JSON.stringify(path) : path) + " ";
}

const defaultFilters = {searchQuery:"", archivedFilter:"active" as "active" | "archived", groupFilter:"", favoriteOnly:false};
function workspace(session:SessionRecord,host:RemoteHostRecord | undefined) {
  const {id:sessionId,remoteHostId}=session;
  const cwd=session.remoteCwd ?? session.cwd;
  const query:Record<string,string>={sessionId,cwd};
  if(remoteHostId) query.hostId=remoteHostId;
  return {
    // A probe changes updatedAt without changing the SSH destination.
    key: JSON.stringify([remoteHostId,cwd,host?.host,host?.port,host?.user,host?.sshConfigAlias,host?.identityFile]),
    base:remoteHostId?"/api/ext/remote-hosts/":"/api/ext/workspace-artifacts/",
    query,
  };
}
const compareSessions = (a: SessionRecord, b: SessionRecord) =>
  (b.pinnedAt ?? -1) - (a.pinnedAt ?? -1) || b.updatedAt - a.updatedAt;

type SettingsResource = "memories" | "hooks";
type SettingsSection = "custom-themes" | "prompts" | "secrets" | "providers";
type SettingsWrite = keyof GeneralSettings | SettingsSection | SettingsResource | Exclude<SettingsNamespace,"general"> | "reset";

function WorkersBar({session, backends, runs, revision, onSelect, onCreated}: {
  backends: BackendInfo[];
  revision: number;
  session: SessionRecord;
  runs: Record<string,SessionRunState>;
  onSelect(id:string): void;
  onCreated(): void;
}) {
  const [summary,setSummary] = useState<ReturnType<LeadService["listWorkers"]>>();
  const [expanded,setExpanded] = useState(false);
  const [prompt,setPrompt] = useState("");
  const [role,setRole] = useState("");
  const [backendId,setBackendId] = useState("");
  const [isolated,setIsolated] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const path = "/api/sessions/"+encodeURIComponent(session.id)+"/workers";
  useEffect(()=>{
    if (session.parentSessionId) return;
    const controller = new AbortController();
    const {signal} = controller;
    async function load() {
      const res = await authFetch(path,{signal});
      if (res.status === 404) return;
      if (!res.ok) throw new Error(await readApiError(res,"读取 Worker 失败"));
      const data = await res.json();
      if (!signal.aborted) setSummary(data);
    }
    load().catch(error=>{if (!signal.aborted) console.warn("Workers",error);});
    return ()=>controller.abort();
  },[session.parentSessionId,path,runs,revision]);

  async function spawn() {
    setBusy(true);
    setError("");
    try {
      await api(path,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({prompt,role:role.trim() || undefined,isolated,backendId:backendId || undefined})});
      setExpanded(false);
      setPrompt("");
      setRole("");
      setBackendId("");
      setIsolated(false);
      onCreated();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  if (session.parentSessionId) return <div className="worker-origin">
    <strong>Worker · {session.workerRole || session.title}</strong>
    {session.isolated && <span className="session-worker-tag">隔离盲审</span>}
    <button className="btn" data-action="open-lead-session" onClick={()=>onSelect(session.parentSessionId!)}>返回 Lead</button>
  </div>;

  return <div className="workers-bar">
    <strong>Workers ({summary?.workers.length ?? 0}/{summary?.maxWorkers ?? 8})</strong>
    {summary?.workers.map(w=>{
      const live = runs[w.session.id];
      const status = live?.running ? "running" : w.status;
      const queued = live?.queue.length ?? w.queueLength;
      return <div key={w.session.id} data-worker-id={w.session.id} data-status={status}>
        <button className="btn" data-action="open-worker" title={w.lastError || w.lastAssistantPreview || w.session.title}
          onClick={()=>onSelect(w.session.id)}>
          {status==="running" && <span className="session-run-dot"/>}
          {w.session.workerRole || w.session.title} · {status}{queued>0 && " +"+queued}{w.session.isolated && " · 盲审"}
        </button>
      </div>;
    })}
    <button className="btn" data-action="new-worker" aria-expanded={expanded} disabled={!expanded && !summary?.canSpawn}
      onClick={()=>setExpanded(!expanded)}>{expanded ? "收起表单" : "+ 新建 Worker"}</button>
    {expanded && <div className="worker-form">
      <input autoFocus name="prompt" aria-label="Worker 任务" maxLength={32000} placeholder="派发任务" value={prompt}
        onChange={e=>setPrompt(e.target.value)} />
      <input name="role" aria-label="Worker 角色" maxLength={64} placeholder="角色（可选）" value={role}
        onChange={e=>setRole(e.target.value)} />
      <select name="backendId" aria-label="Worker 后端" value={backendId} onChange={e=>setBackendId(e.target.value)}>
        <option value="">默认后端</option>
        {backends.map(b=><option key={b.id} value={b.id} disabled={!b.available}>{b.name}</option>)}
      </select>
      <label><input type="checkbox" name="isolated" checked={isolated} onChange={e=>setIsolated(e.target.checked)} /> 隔离盲审</label>
      <button className="btn btn-primary" data-action="spawn-worker" disabled={busy || !prompt.trim() || !summary?.canSpawn}
        onClick={()=>void spawn()}>创建 Worker</button>
      {error && <span role="alert">{error}</span>}
    </div>}
  </div>;
}

export function App() {
  const [authRequired, setAuthRequired] = useState(false);
  const [code, setCode] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("pair") ?? "");
  useLayoutEffect(() => {
    if (window.location.hash.startsWith("#pair="))
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    const lock = () => setAuthRequired(true);
    window.addEventListener("videcy:auth-required", lock);
    return () => window.removeEventListener("videcy:auth-required", lock);
  }, []);
  if (authRequired) return <PairingGate initialCode={code} onPaired={() => {
    setCode("");
    setAuthRequired(false);
  }} />;
  return <Workbench />;
}

const DRAWER_BREAKPOINT = 1024;
function isCompactViewport() {
  return window.innerWidth > 0 && window.innerWidth <= DRAWER_BREAKPOINT;
}

function Workbench() {
  const [tab, setTab] = useState<"chat" | "plugins">("chat");
  const [theme, setTheme] = useState<ThemeMode>(loadTheme);
  const [dialog, setDialog] = useState<"settings" | SettingsTab | ImageAttachment | null>(null);
  const settingsOpen = typeof dialog === "string";
  const lightboxImage = settingsOpen ? null : dialog;
  const lightboxCloseRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!lightboxImage) return;
    const previous = document.activeElement as HTMLElement | null;
    lightboxCloseRef.current?.focus();
    return () => previous?.focus();
  }, [lightboxImage]);
  const [settingsLoadError, setSettingsLoadError] = useState("");
  const settingsRequest = useRef<AbortController | null>(null);
  const [settings, setSettings] = useState<PublicSettingsSnapshot | null>(null);
  const initialTab = settingsOpen && dialog !== "settings" ? dialog : undefined;
  const ui = settings?.ui ?? SETTINGS_DEFAULTS.ui;
  const features = ui.visibleFeatures;
  const lang = resolveUiLanguage(settings?.general.language);
  const latest = useRef(settings);
  latest.current = settings;
  const [selection, setSelection] = useState("");
  const suggestionRequest = useRef(0);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [fontSize, setFontSize] = useState<UiFontSize>("md");
  const [density, setDensity] = useState<UiDensity>("comfortable");
  const [savingProviders, setSavingProviders] = useState<string[]>([]);
  const confirmedGeneral = useRef<Partial<GeneralSettings>>({});
  const initialTheme = useRef(theme);
  const [resourceVersions, setResourceVersions] = useState({memories:0, hooks:0});
  const settingsWrites = useRef(new Map<SettingsWrite, Promise<void>>());
  const settingsEscapeRef = useRef<(() => boolean) | null>(null);
  const refreshPending = useRef(false);
  const [approvals,setApprovals] = useState<KernelEventMap["tool:approval_requested"][]>([]);
  const generalVersions = useRef({recapAwayMinutes:0,recapOnReturn:0,language:0,translateTargetLanguage:0,autoResumeRateLimit:0,confirmSessionDelete: 0, theme: 0, fontSize: 0, density: 0, defaultBackendId: 0});
  const [isDrawerViewport, setDrawerViewport] = useState(isCompactViewport);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(isCompactViewport);
  const [rightPanel, setRightPanel] = useState<RightPanel>("none");
  useLayoutEffect(() => {
    const media = window.innerWidth > 0 && window.matchMedia?.(`(max-width: ${DRAWER_BREAKPOINT}px)`);
    const resize = () => setDrawerViewport(isCompactViewport());
    if (media) media.addEventListener?.("change", resize);
    window.addEventListener("resize", resize);
    return () => {
      if (media) media.removeEventListener?.("change", resize);
      window.removeEventListener("resize", resize);
    };
  }, []);
  useLayoutEffect(() => {
    if (isDrawerViewport && rightPanel !== "none") setSidebarCollapsed(true);
  }, [isDrawerViewport, rightPanel]);
  useLayoutEffect(() => setSidebarCollapsed(isDrawerViewport), [isDrawerViewport]);
  function closeDrawers() {
    setEdit(null);
    setRightPanel("none");
    if (isDrawerViewport) setSidebarCollapsed(true);
  }
  const [hostname,setHostname]=useState("");
  const [archivedCount,setArchivedCount]=useState(0);
  const navigation=useRef({ids:[] as string[],index:-1});
  const [historyIndex,setHistoryIndex]=useState(-1);
  const [backends, setBackends] = useState<BackendInfo[] | null>(null);
  const [remoteHosts,setRemoteHosts] = useState<RemoteHostRecord[]>([]);
  const [remoteSelection,setRemoteSelection] = useState<{id:string; cwd?:string}>();
  const selectedRemoteHostId = remoteSelection?.id;
  const selectedHost = remoteHosts.find(h=>h.id===selectedRemoteHostId);
  const remoteCwdDraft = remoteSelection?.cwd ?? selectedHost?.defaultCwd ?? "";
  const [hostsRevision,reloadHosts] = useState(0);
  const [hostVersions,setHostVersions] = useState<Record<string,number>>({});
  const hostListRequest = useRef<AbortController | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [filters, setFilters] = useState(defaultFilters);
  const {searchQuery, archivedFilter, groupFilter, favoriteOnly} = filters;
  const [sessionGroups, setSessionGroups] = useState<string[]>([]);
  const sessionPath = useRef("/api/sessions");
  const [edit, setEdit] = useState<{id: string; field: "title" | "groupName"; value: string} | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  let lastUser:MessageRecord|undefined;
  for(let i=messages.length-1;i>=0;i--){
    if(messages[i].role==="user"){lastUser=messages[i];break}
  }
  const [presets, setPresets] = useState<PresetWithOwner[]>([]);
  const [presetsBySession, setPresetsBySession] = useState<Record<string, string>>({});
  const selectedPresetId = activeSessionId ? presetsBySession[activeSessionId] : undefined;
  const updatePreset = useCallback((sessionId: string, presetId: string) => {
    setPresetsBySession(previous => {
      const next = { ...previous };
      if (presetId) next[sessionId] = presetId;
      else delete next[sessionId];
      return next;
    });
  }, []);
  const [plugins, setPlugins] = useState<PluginStatus[]>([]);
  const studioDraftRef = useRef<StudioDraft | null>(null);
  const [pluginHooks, setPluginHooks] = useState<PluginHookSummary[]>([]);
  const [pluginAppVersion, setPluginAppVersion] = useState("");
  const [pluginFiles, setPluginFiles] = useState<PluginFile[]>([]);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [pluginRoutes, setPluginRoutes] = useState<RouteSummary[]>([]);
  const [pluginTools, setPluginTools] = useState<ToolMetadata[]>([]);
  const [pluginWidgets, setPluginWidgets] = useState<PluginWidgetSummary[]>([]);
  const [runningAction, setRunningAction] = useState<string | null>(null);
  const [commandOutput, setCommandOutput] = useState<string | null>(null);
  const [widgets, setWidgets] = useState<RenderedWidget[]>([]);
  const [kernelLive, setKernelLive] = useState(false);

  // Chat state
  const [sideChatsBySession, setSideChats] = useState<Record<string, SideChatTurn[]>>({});
  const [compactingId, setCompactingId] = useState<string | null>(null);
  const [compactNotice, setCompactNotice] = useState<{id: string; text: string}>();
  const [drafts, setDrafts] = useState(loadDrafts);
  const [stashedPrompt, setStashedPrompt] = useState("");
  const prompt = activeSessionId ? (drafts[activeSessionId] ?? "") : "";
  const draftsRef = useRef(drafts);
  useLayoutEffect(() => { draftsRef.current = drafts; saveDrafts(drafts); }, [drafts]);
  const [systemDark,setSystemDark] = useState(false);
  useLayoutEffect(()=>{
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const change = () => setSystemDark(media.matches);
    change();
    media.addEventListener("change",change);
    return ()=>media.removeEventListener("change",change);
  },[theme]);
  const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const isDark = resolvedTheme === "dark" || resolvedTheme === "soft-dark";
  const scheme = isDark ? settings?.themes?.darkPreset : settings?.themes?.lightPreset;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.lang = lang;
    root.setAttribute("data-reply-style", ui.replyStyle);
    const style = root.style;
    applyColors(style, [...themePresets, ...(settings?.customThemes ?? [])].find((t) => t.id === scheme)?.colors ?? {});
    style.setProperty("--sidebar-width", ui.sidebarWidth + "px");
    style.setProperty("--terminal-font-size", ui.terminalFontSize + "px");
    for (const [key, font] of [
      ["--font-sans", ui.fontFamily],
      ["--font-mono", ui.codeFontFamily],
      ["--terminal-font-family", ui.terminalFontFamily],
    ]) {
      if (font && isSafeFontFamily(font)) style.setProperty(key, font);
      else style.removeProperty(key);
    }
    if (ui.strongColor === "accent") style.setProperty("--strong-color", "var(--accent)");
    else if (isSafeCssColor(ui.strongColor)) style.setProperty("--strong-color", ui.strongColor);
    else style.removeProperty("--strong-color");
  }, [ui, lang, scheme, settings?.customThemes]);
  useEffect(() => {
    ++suggestionRequest.current;
    setSelection("");
    setSuggestions([]);
    if (!settings?.chat.selectionActions?.length) return;
    const select = () => {
      const range = window.getSelection?.(),
        node = range?.anchorNode;
      const body = (node?.nodeType === 1 ? (node as Element) : node?.parentElement)?.closest(".msg-body");
      setSelection(body && body.contains(range!.focusNode) ? range!.toString().trim() : "");
    };
    document.addEventListener("selectionchange", select);
    document.addEventListener("mouseup", select);
    return () => {
      document.removeEventListener("selectionchange", select);
      document.removeEventListener("mouseup", select);
    };
  }, [activeSessionId, settings?.chat.quickReplySuggestions, settings?.chat.selectionActions?.length]);
  const chatWidth = settings?.ui.chatWidth ?? "narrow";
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", resolvedTheme);
    root.setAttribute("data-theme-pref", theme);
    root.setAttribute("data-chat-width", chatWidth);
    root.setAttribute("data-font-size", fontSize);
    root.setAttribute("data-density", density);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch { /* ignore in restricted environments */ }
  }, [theme, resolvedTheme, fontSize, density, chatWidth]);

  const applySettings = useCallback((next: PublicSettingsSnapshot) => {
    confirmedGeneral.current = next.general;
    setSettings(next);
    setTheme(next.general.theme);
    setFontSize(next.general.fontSize);
    setDensity(next.general.density);
  }, []);

  const loadSettings = useCallback(async function loadSettings() {
    if (settingsRequest.current) return;
    const controller = new AbortController();
    settingsRequest.current = controller;
    setSettingsLoadError("");
    try {
      const res = await api("/api/settings", {signal: controller.signal});
      const next: PublicSettingsSnapshot = await res.json();
      if (controller.signal.aborted) return;
      if (settingsWrites.current.size || refreshPending.current) {
        refreshPending.current = true;
        return;
      }
      applySettings(next);
    } catch (error) {
      if (!controller.signal.aborted) setSettingsLoadError(errorText(error));
    } finally {
      if (settingsRequest.current === controller) {
        settingsRequest.current = null;
        if (refreshPending.current && !settingsWrites.current.size) {
          refreshPending.current = false;
          void loadSettings();
        }
      }
    }
  }, [applySettings]);

  const refreshSettings = useCallback(()=>{
    if (settingsWrites.current.size || settingsRequest.current) refreshPending.current = true;
    else {
      refreshPending.current = false;
      void loadSettings();
    }
  },[loadSettings]);

  useEffect(() => {
    void loadSettings();
    return () => {
      settingsRequest.current?.abort();
      settingsRequest.current = null;
    };
  }, [loadSettings]);

  useEffect(() => {
    if (settingsOpen && !settings) void loadSettings();
  }, [settingsOpen, settings, loadSettings]);

  // Modal instances can disappear during a write. Serialize at the App level
  // so a later PUT cannot reach SQLite before its predecessor.
  const enqueueSettingsWrite = useCallback((key: SettingsWrite, write: () => Promise<void>) => {
    const queue = settingsWrites.current;
    // Reset spans namespaces. Wait for earlier writes and serialize later ones behind it.
    if (settingsRequest.current) refreshPending.current = true;
    const previous = key === "reset" ? Promise.allSettled(queue.values())
      : queue.has("reset") ? Promise.allSettled([queue.get(key),queue.get("reset")]) : queue.get(key);
    const current = previous ? previous.then(write, write) : write();
    queue.set(key, current);
    return current.finally(() => {
      if (queue.get(key) === current) queue.delete(key);
      if (!queue.size && refreshPending.current) refreshSettings();
    });
  }, [refreshSettings]);

  const saveGeneral = useCallback((field: keyof GeneralSettings, value: string | boolean) => {
    const version = ++generalVersions.current[field];
    return enqueueSettingsWrite(field, async () => {
      try {
        const res = await api("/api/settings/general", {
          method: "PUT", headers: {"Content-Type":"application/json"}, body: JSON.stringify({[field]: value}),
        });
        const { general }: { general: GeneralSettings } = await res.json();
        // Older successes still establish the rollback value for the next queued write.
        confirmedGeneral.current = { ...confirmedGeneral.current, [field]: general[field] };
      } finally {
        if (version === generalVersions.current[field]) {
          const confirmed = confirmedGeneral.current;
          setSettings(prev => prev && {...prev, general: {...prev.general, [field]: confirmed[field]}});
          if (field === "theme") {
            setTheme(confirmed.theme ?? initialTheme.current);
          }
          if (field === "fontSize" && confirmed.fontSize) setFontSize(confirmed.fontSize);
          if (field === "density" && confirmed.density) setDensity(confirmed.density);
        }
      }
    });
  }, [enqueueSettingsWrite]);

  const toggleTheme = useCallback(() => {
    const next = isDark ? "light" : "dark";
    setTheme(next);
    setSettings(prev => prev && {...prev, general: {...prev.general, theme: next}});
    void saveGeneral("theme", next).catch(() => console.warn("主题未能保存到服务器"));
  }, [isDark, saveGeneral]);

  const toggleSidebar = useCallback(() => {
    if (isCompactViewport()) setRightPanel("none");
    setSidebarCollapsed(prev => !prev);
  }, []);

  function updateDraft(id: string, text: string, selectedPath?: string) {
    if (!text) explicitMentionsRef.current.delete(id);
    if (selectedPath && workspaceKey) {
      const selection = explicitMentionsRef.current.get(id);
      if (selection?.workspaceKey === workspaceKey) selection.paths.add(selectedPath);
      else explicitMentionsRef.current.set(id, { workspaceKey, paths: new Set([selectedPath]) });
    }
    setPromptPopoverState(null);
    setDrafts(previous => {
      const next = { ...previous };
      if (text) next[id] = text;
      else delete next[id];
      return next;
    });
  }

  const settleQueuedDraft = useCallback((id: string, submitted: string, accepted: boolean) => {
    const pending = loadDrafts(PENDING_QUEUE_KEY);
    if (pending[id] === submitted) {
      delete pending[id];
      saveDrafts(pending, PENDING_QUEUE_KEY);
    }
    if (accepted) setDrafts(previous => {
      if (previous[id] !== submitted) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, []);

  const [chatError, updateChatError] = useState<string | null>(null);
  const chatErrorEpochRef = useRef(0);
  const setChatError = useCallback<typeof updateChatError>(next => {
    if (next !== null) ++chatErrorEpochRef.current;
    updateChatError(next);
  }, []);
  const [messagesFailed, setMessagesFailed] = useState(false);
  const [loadedHistory, setLoadedHistory] = useState<Pick<SessionRecord, "id" | "updatedAt">>();
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [changingSession, setChangingSession] = useState(false);
  const mountedRef = useRef(false);
  const sessionsReqIdRef = useRef(0);
  const loadReqIdRef = useRef(0);
  const messagesAbortRef = useRef<AbortController | null>(null);
  const metadataReqId = useRef({ backends: 0, plugins: 0, widgets: 0 });
  const [streamingSource, setStreamingSource] = useState<{ backendId: string; model?: string } | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [streamingThinking, setStreamingThinking] = useState("");
  const [streamingTools, setStreamingTools] = useState<ToolCallTrace[]>([]);
  const [streamingUsage, setStreamingUsage] = useState<UsageInfo>();
  const [roundsLeft,setRoundsLeft]=useState<number>();
  const [statusLine, setStatusLine] = useState("");
  const [runsBySession, setRunsBySession] = useState<Record<string, SessionRunState>>({});
  const runsRequest = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const [sending, setSending] = useState<Set<string>>(new Set());
  const [reading, setReading] = useState<string | null>(null);
  const streamRef = useRef<AbortController | null>(null);
  const [failedReplay, setFailedReplay] = useState<{ runId: string; message: string } | null>(null);
  const messagesRef=useRef<HTMLDivElement>(null);
  const isNearBottomRef=useRef(true);
  const [showBottom,setShowBottom]=useState(false);
  function scrollBottom(smooth=false){
    const el=messagesRef.current;
    if(!el)return;
    isNearBottomRef.current=true;
    setShowBottom(false);
    if(smooth&&el.scrollTo&&!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      el.scrollTo({top:el.scrollHeight,behavior:"smooth"});
    else el.scrollTop=el.scrollHeight;
  }
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  // A pending request owns its cache slot until a newer read, delete or clear replaces it.
  const workspaceFilesCacheRef = useRef<Map<string, symbol | { files: string[]; truncated: boolean; fetchedAt: number }>>(new Map());
  const mentionLoadReqRef = useRef(0);
  const mentionLoadAbortRef = useRef<AbortController | null>(null);
  const explicitMentionsRef = useRef(new Map<string, DraftSelection>());
  const [mentionState, setMentionState] = useState<{ start: number; end: number; query: string } | null>(null);
  const [promptPopoverState, setPromptPopoverState] = useState<{ start: number; end: number; query: string } | null>(null);
  const [promptPopoverIndex, setPromptPopoverIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionError, setMentionError] = useState<string | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);

  const [configs, setConfigs] = useState<Record<string, Record<string, unknown>>>({});
  const [pendingAttachmentsBySession, setPendingAttachments] = useState<Record<string,ImageAttachment[]>>({});
  const pending = activeSessionId ? pendingAttachmentsBySession[activeSessionId] ?? [] : [];
  const [readingImages,setReadingImages] = useState(false);
  const voice = settings?.voice ?? SETTINGS_DEFAULTS.voice;
  const recorder = useRef<MediaRecorder | null>(null);
  const recordingSequence = useRef(0);
  const cloudAudio = useRef<HTMLAudioElement | null>(null);
  const Recognition = getSpeechRecognitionCtor();
  const speech = getSpeechSynthesisApi();
  const recognition = useRef<InstanceType<SpeechRecognitionCtor> | null>(null);
  const [listening,setListening] = useState(false);
  const [interim,setInterim] = useState("");
  const [speakingMessageId,setSpeakingMessageId] = useState<string | null>(null);
  const speechSequence = useRef(0);
  const activeSynth = useRef<SpeechSynthesis | null>(null);

  async function attachImages(files: File[]) {
    const id = activeSessionId;
    if (!id || !files.length || readingImages || sending.has(id)) return;
    setReadingImages(true);
    try {
      const {added,errors} = await readImageFiles(files,pending.length);
      if (added.length) setPendingAttachments(prev => ({...prev,[id]:[...(prev[id] ?? []),...added]}));
      if (activeSessionIdRef.current === id) setChatError(errors.join(" · ") || null);
    } catch (error) {
      reportError(error);
    } finally {
      setReadingImages(false);
    }
  }

  const canListen=voice.asrProvider==="openai"?typeof MediaRecorder!=="undefined"&&!!navigator.mediaDevices?.getUserMedia:!!Recognition;
  const stopListening = useCallback(() => {
    ++recordingSequence.current;
    const audio = recorder.current;
    recorder.current = null;
    if (audio && audio.state !== "inactive") audio.stop();
    audio?.stream.getTracks().forEach((track) => track.stop());
    setListening(false);
    const current = recognition.current;
    if (!current) return;
    recognition.current = null;
    current.onresult = current.onend = current.onerror = null;
    setListening(false);
    setInterim("");
    current.stop();
  }, []);

  useEffect(() => stopListening(), [voice.inputEnabled, voice.asrProvider, stopListening]);
  async function recordCloud(id: string) {
    const sequence = ++recordingSequence.current;
    setListening(true);
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (sequence !== recordingSequence.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const audio = new MediaRecorder(stream);
      recorder.current = audio;
      const chunks: Blob[] = [];
      audio.ondataavailable = (e) => chunks.push(e.data);
      audio.onerror = () => {
        stopListening();
        setChatError("录音失败");
      };
      audio.onstop = async () => {
        audio.stream.getTracks().forEach((track) => track.stop());
        if (sequence !== recordingSequence.current) return;
        recorder.current = null;
        setListening(false);
        const body = new FormData();
        body.append("file", new Blob(chunks, { type: audio.mimeType }), "audio.webm");
        body.append("language", voice.language);
        try {
          const { text } = await (await api("/api/voice/transcribe", { method: "POST", body })).json();
          if (sequence === recordingSequence.current && id === activeSessionIdRef.current)
            setDrafts((prev) => ({ ...prev, [id]: (prev[id] ?? "") + text }));
        } catch (error) {
          if (sequence === recordingSequence.current) reportError(error);
        }
      };
      audio.start();
    } catch (error) {
      stream?.getTracks().forEach((t) => t.stop());
      if (sequence === recordingSequence.current) {
        recorder.current = null;
        setListening(false);
        reportError(error);
      }
    }
  }
  function toggleListening() {
    if (!voice.inputEnabled || !canListen || stashDisabled || !activeSessionId) return;
    if (voice.asrProvider === "openai") {
      if (recorder.current) {
        if (recorder.current.state === "recording") recorder.current.stop();
        return;
      }
      return listening ? stopListening() : void recordCloud(activeSessionId);
    }
    if (recognition.current) return stopListening();
    const id = activeSessionId;
    if (!Recognition || !id) return;
    const current = new Recognition();
    recognition.current = current;
    current.lang = voice.language==="auto"?lang:voice.language;
    current.continuous = current.interimResults = true;
    current.onresult = event => {
      if (recognition.current !== current || activeSessionIdRef.current !== id) return;
      let finalText = "", partial = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finalText += result[0].transcript;
        else partial += result[0].transcript;
      }
      if (finalText) setDrafts(prev => ({...prev,[id]:(prev[id] ?? "")+finalText}));
      setInterim(partial);
    };
    const finish = () => {
      if (recognition.current !== current) return;
      recognition.current = null;
      setInterim("");
      setListening(false);
    };
    current.onend = finish;
    current.onerror = event => {
      if (recognition.current === current) setChatError("语音输入失败 · "+event.error);
      finish();
    };
    setListening(true);
    try { current.start(); }
    catch (error) { finish(); reportError(error); }
  }

  const stopSpeaking = useCallback(() => {
    ++speechSequence.current;
    if(cloudAudio.current){cloudAudio.current.pause();URL.revokeObjectURL(cloudAudio.current.src);cloudAudio.current=null}
    activeSynth.current?.cancel();
    activeSynth.current = null;
    setSpeakingMessageId(null);
  }, []);

  function speak(message: Pick<MessageRecord,"id"|"content">) {
    const v=latest.current?.voice??SETTINGS_DEFAULTS.voice;
    const speech=getSpeechSynthesisApi();
    stopSpeaking();
    if (speakingMessageId === message.id) return;
    const sequence = speechSequence.current;
    if (v.ttsProvider === "openai") {
      setSpeakingMessageId(message.id);
      void api("/api/voice/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: stripMarkdownForSpeech(message.content) }),
      })
        .then((r) => r.blob())
        .then((blob) => {
          if (sequence !== speechSequence.current) return;
          const audio = new Audio(URL.createObjectURL(blob));
          cloudAudio.current = audio;
          audio.onended = () => {
            if (sequence === speechSequence.current) stopSpeaking();
          };
          audio.onerror = () => {
            if (sequence === speechSequence.current) {
              stopSpeaking();
              setChatError("音频播放失败");
            }
          };
          return audio.play();
        })
        .catch((error) => {
          if (sequence === speechSequence.current) {
            stopSpeaking();
            reportError(error);
          }
        });
      return;
    }
    if (!speech) return;
    const utterance = new speech.Utterance(stripMarkdownForSpeech(message.content));
    utterance.rate=v.ttsRate;
    if(v.ttsVoice)utterance.voice=speech.synth.getVoices().find(x=>x.name===v.ttsVoice)??null;
    const finish = () => {
      if (sequence !== speechSequence.current) return;
      activeSynth.current = null;
      setSpeakingMessageId(null);
    };
    utterance.onend = finish;
    utterance.onerror = event => {
      if (sequence === speechSequence.current) setChatError("语音朗读失败 · "+event.error);
      finish();
    };
    activeSynth.current = speech.synth;
    setSpeakingMessageId(message.id);
    try { speech.synth.speak(utterance); }
    catch (error) { finish(); reportError(error); }
  }

  useLayoutEffect(() => () => {
    stopListening();
    stopSpeaking();
    setDialog(current => typeof current === "string" ? current : null);
  }, [activeSessionId,tab,stopListening,stopSpeaking]);

  const currentSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeHost = remoteHosts.find(h=>h.id===currentSession?.remoteHostId);
  const activeSession = currentSession?.remoteHostId && !currentSession.remoteCwd
    ? {...currentSession,remoteCwd:activeHost?.defaultCwd ?? "~"} : currentSession;
  const missingPanelSession = !activeSession && rightPanel !== "none" && rightPanel !== "outline";
  const rightPanelVisible = tab === "chat" && rightPanel !== "none" && !missingPanelSession;
  const drawerOpen = isDrawerViewport && (!sidebarCollapsed || rightPanelVisible);
  useLayoutEffect(() => {
    if (missingPanelSession) setRightPanel("none");
  }, [missingPanelSession]);

  const hostVersion = activeHost ? hostVersions[activeHost.id] ?? 0 : 0;
  const workspaceKey = activeSession && activeSession.id+":"+hostVersion+":"+workspace(activeSession,activeHost).key;
  const remoteReads = useRef<AbortController | null>(null);

  const [branchDraft, setBranchDraft] = useState<{ messageId: string; backendId: string } | null>(null);
  const [isBranching, setIsBranching] = useState(false);
  const branch = activeSession?.branch;
  const childBranchCount = branch ? 0 : activeSession?.childBranchCount ?? 0;
  const listedParent = sessions.find(s => s.id === branch?.parentId);
  const hiddenParentId = listedParent ? undefined : branch?.parentId;
  const [parentLookup, setParentLookup] = useState<{id: string; session: SessionRecord | null}>();
  const parentSession = listedParent ?? (parentLookup?.id === hiddenParentId ? parentLookup?.session : undefined);
  const sessionBusy = changingSession || isBranching;
  const activeRun = activeSessionId ? runsBySession[activeSessionId]?.activeRun : null;
  const queue = activeSessionId ? runsBySession[activeSessionId]?.queue : undefined;
  const replayError = failedReplay && failedReplay.runId === activeRun?.runId ? failedReplay.message : null;
  const isActiveRunning = !!activeRun || !!reading;
  const locked = sessionBusy || isActiveRunning || (!!activeSessionId && sending.has(activeSessionId));
  const composerDisabled = sessionBusy || isLoadingMessages || messagesFailed || !activeSession;
  const stashDisabled = composerDisabled || (!!activeSessionId && sending.has(activeSessionId));
  const sharedBackends = (backends ?? []).filter(b => !b.id.startsWith("ssh:"));
  const remoteBackends = activeSession?.remoteHostId
    ? (backends ?? []).filter(b => b.id.startsWith("ssh:"+activeSession.remoteHostId+":")) : [];
  const sessionBackends = [...sharedBackends, ...remoteBackends];
  const selectedBackend = sessionBackends.find(b => b.id === activeSession?.backendId);
  const backendMissing = !!activeSession && !!backends && !selectedBackend;
  const sendDisabled = readingImages || composerDisabled || !backends || backendMissing || (!!activeSessionId && sending.has(activeSessionId));

  const preset = presets.find(p => p.id === selectedPresetId &&
    (!p.backendId || p.backendId === activeSession?.backendId));
  useLayoutEffect(() => {
    if (activeSessionId && selectedPresetId && !preset) updatePreset(activeSessionId, "");
  }, [activeSessionId, selectedPresetId, preset, updatePreset]);

  const reportError = useCallback((error: unknown) => setChatError(errorText(error)), []);

  useLayoutEffect(() => {
    if (!activeSessionId) {
      setStashedPrompt("");
      return;
    }
    const key = stashKey(activeSessionId);
    function syncStash(event?: StorageEvent) {
      if (event && event.key !== key && event.key !== null) return;
      try {
        setStashedPrompt(readStash(key).text);
      } catch (error) {
        setStashedPrompt("");
        reportError(error);
      }
    }
    syncStash();
    window.addEventListener("storage", syncStash);
    return () => window.removeEventListener("storage", syncStash);
  }, [activeSessionId, reportError]);

  const toggleStash = useCallback((id: string) => {
    if (stashDisabled) return;
    const currentDraft = drafts[id] ?? "";
    const key = stashKey(id);
    let stash: DraftSnapshot | undefined;
    try {
      stash = readStash(key);
      if (stash.text && !saveDrafts({ ...drafts, [id]: stash.text }, DRAFTS_STORAGE_KEY, reportError)) return;
      if (currentDraft) localStorage.setItem(key, encodeStash(currentDraft, explicitMentionsRef.current.get(id)));
      else if (stash.text) localStorage.removeItem(key);
      else return;
    } catch (error) {
      // Restore the previous persisted input if the second storage operation failed.
      if (stash?.text) saveDrafts(drafts, DRAFTS_STORAGE_KEY, reportError);
      reportError(error);
      return;
    }
    if (stash.selection?.workspaceKey === workspaceKey) explicitMentionsRef.current.set(id, stash.selection);
    else explicitMentionsRef.current.delete(id);
    updateDraft(id, stash.text);
    setStashedPrompt(currentDraft);
  }, [drafts, reportError, stashDisabled, workspaceKey]);

  useEffect(() => {
    setParentLookup(undefined);
    if (!hiddenParentId) return;
    const controller = new AbortController();
    const {signal} = controller;
    async function lookup(id: string) {
      const res = await authFetch(`/api/sessions/${encodeURIComponent(id)}/messages`, {signal});
      if (!res.ok && res.status !== 404) throw new Error(await readApiError(res, "无法确认原会话"));
      const session = res.status === 404 ? null : (await res.json()).session;
      if (!signal.aborted) setParentLookup({id, session});
    }
    void lookup(hiddenParentId).catch(error => {
      if (!signal.aborted) reportError(error);
    });
    return () => controller.abort();
  }, [hiddenParentId, reportError]);

  const refreshMetadata = useCallback(() => {
    async function refresh(part: keyof typeof metadataReqId.current) {
      const id = ++metadataReqId.current[part];
      const current = () => mountedRef.current && id === metadataReqId.current[part];
      try {
        const data = await (await api(`/api/${part}`)).json();
        if (!current()) return;
        if (part === "backends") setBackends(data.backends);
        if (part === "widgets") setWidgets(data.widgets);
        if (part === "plugins") {
          setPlugins(data.plugins);
          setPluginHooks(data.hooks);
          setPluginAppVersion(data.appVersion);
          setPresets(data.presets);
          setPluginFiles(data.files);
          setConfigs(data.configs);
          setCommands(data.commands);
          setPluginRoutes(Array.isArray(data.routes) ? data.routes : []);
          setPluginTools(Array.isArray(data.tools) ? data.tools : []);
          setPluginWidgets(Array.isArray(data.widgets) ? data.widgets : []);
        }
      } catch (error) {
        if (current()) setChatError(previous => previous ?? errorText(error));
      }
    }

    void refresh("backends");
    void refresh("widgets");
    return refresh("plugins");
  }, []);

  function saveResource(section: SettingsResource, method: string, id?: string, body?: object) {
    return enqueueSettingsWrite(section, async () => {
      await api("/api/" + section + (id ? (id.startsWith("?")?"":"/") + id : ""), {
        method, headers: {"Content-Type":"application/json"}, body: JSON.stringify(body),
      });
      setResourceVersions(prev => ({...prev, [section]:prev[section]+1}));
    });
  }

  function saveNamespace(ns: SettingsNamespace, patch: object) {
    if (ns === "general") {
      const [field,value] = Object.entries(patch)[0];
      return saveGeneral(field as keyof GeneralSettings,value);
    }
    return enqueueSettingsWrite(ns,async()=>{
      const response = await api("/api/settings/"+ns,{
        method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(patch),
      });
      const data = await response.json();
      setSettings(prev=>prev && {...prev,[ns]:data[ns]});
      if((ns==="ui" && "showLeadChildrenInUnread" in patch)||(ns==="channels" && "showInSidebar" in patch)) await refreshSessions();
      if(ns==="desktop") await window.__VIDECY_DESKTOP__?.syncSettings?.(data.desktop);
    });
  }

  function resetSettings(req: SettingsResetRequest) {
    return enqueueSettingsWrite("reset",async()=>{
      const response = await api("/api/settings/reset",{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(req),
      });
      const {settings} = await response.json();
      applySettings(settings);
    });
  }

  function saveSection(section: SettingsSection, method: "POST" | "PUT" | "DELETE", id?: string, body?: object) {
    const providerId = section === "providers" ? id : undefined;
    if (providerId) setSavingProviders(prev => [...prev, providerId]);
    return enqueueSettingsWrite(section, async () => {
      const path = "/api/settings/" + section + (id ? "/" + encodeURIComponent(id) : "");
      const res = await api(path, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if(section==="custom-themes")setSettings(prev=>prev&&{...prev,customThemes:data.customThemes,themes:data.themes});
      else if(section==="secrets")refreshSettings();
      else setSettings(prev => prev && { ...prev, [section]: data[section],...(section==="providers"&&{acpProviders:data.acpProviders}) });
      if (section === "providers") {refreshSettings();void refreshMetadata();}
    }).finally(() => {
      if (providerId) setSavingProviders(prev => prev.filter(id => id !== providerId));
    });
  }

  const loadMessages = useCallback(async (sessionId: string | null) => {
    const reqId = ++loadReqIdRef.current;
    const sessionsVersion = sessionsReqIdRef.current;
    const current = () => reqId === loadReqIdRef.current;
    messagesAbortRef.current?.abort();
    setLoadedHistory(undefined);
    setMessagesFailed(false);
    setIsLoadingMessages(!!sessionId);
    if (!sessionId) return;
    const controller = new AbortController();
    messagesAbortRef.current = controller;
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        signal: controller.signal,
      });
      const data = await res.json();
      if (!current()) return;
      if (sessionsVersion === sessionsReqIdRef.current) {
        setSessions(previous => previous.map(s => s.id === sessionId && s.updatedAt <= data.session.updatedAt
          ? data.session : s));
      }
      // History is append-only. Keep frames delivered while this snapshot was in flight.
      setMessages(previous => {
        const ids = new Set(data.messages.map((message: MessageRecord) => message.id));
        return [...data.messages, ...previous.filter(message => !ids.has(message.id))];
      });
      setLoadedHistory({ id: data.session.id, updatedAt: data.session.updatedAt });
    } catch (error) {
      if (current()) {
        setMessagesFailed(true);
        reportError(error);
      }
    } finally {
      if (reqId === loadReqIdRef.current) {
        setIsLoadingMessages(false);
        messagesAbortRef.current = null;
      }
    }
  }, [reportError]);

  const refreshRuns = useCallback(async () => {
    const id = ++runsRequest.current;
    try {
      const { runs }: { runs: SessionRunState[] } = await (await api("/api/runs")).json();
      if (mountedRef.current && id === runsRequest.current) {
        setRunsBySession(Object.fromEntries(runs.map(run => [run.sessionId, run])));
        const pending = loadDrafts(PENDING_QUEUE_KEY);
        for (const { sessionId, queue } of runs) {
          const submitted = pending[sessionId];
          if (submitted && queue.some(item => item.prompt === submitted.trim())) {
            settleQueuedDraft(sessionId, submitted, true);
          }
        }
      }
    } catch (error) {
      if (mountedRef.current && id === runsRequest.current) reportError(error);
    }
  }, [reportError, settleQueuedDraft]);

  const pollRuns = !kernelLive && Object.keys(runsBySession).length > 0;
  useEffect(() => {
    if (!pollRuns) return;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending) return;
      pending = true;
      await refreshRuns();
      pending = false;
    }, 1500);
    return () => clearInterval(timer);
  }, [pollRuns, refreshRuns]);

  function clearStreamingMessage() {
    setStreamingText("");
    setStreamingThinking("");
    setStreamingTools([]);
    setStreamingUsage(undefined);
  }

  const detachStream = useCallback(() => {
    streamRef.current?.abort();
    streamRef.current = null;
    setReading(null);
    setStreamingSource(null);
    clearStreamingMessage();
    setStatusLine("");
  }, []);

  const leftAt = useRef(new Map<string, number>());
  const [recap, setRecap] = useState<string | null>(null);
  useEffect(() => {
    if (!activeSessionId) return;
    const id = activeSessionId;
    let current = true;
    const back = () => {
      if (document.hidden) {
        leftAt.current.set(id, Date.now());
        return;
      }
      const time = leftAt.current.get(id);
      leftAt.current.delete(id);
      const prefs = latest.current?.general;
      if (time && prefs?.recapOnReturn && Date.now() - time >= prefs.recapAwayMinutes * 60000)
        void api("/api/sessions/" + encodeURIComponent(id) + "/recap", { method: "POST" })
          .then((r) => r.json())
          .then((data) => {
            if (current && latest.current?.general.recapOnReturn) setRecap(data.recap);
          })
          .catch(reportError);
    };
    back();
    document.addEventListener("visibilitychange", back);
    return () => {
      current = false;
      document.removeEventListener("visibilitychange", back);
      leftAt.current.set(id, Date.now());
    };
  }, [activeSessionId, reportError]);
  const lastMessageId = messages.at(-1)?.id;
  useEffect(() => {
    if (tab !== "chat" || !activeSessionId || !activeSession?.unread ||
        loadedHistory?.id !== activeSessionId || loadedHistory.updatedAt < activeSession.updatedAt) return;
    const read = () => {
      if (document.hidden || messagesAbortRef.current || activeSessionIdRef.current !== activeSessionId) return;
      void api("/api/sessions/" + encodeURIComponent(activeSessionId) + "/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(lastMessageId ? { upToMessageId: lastMessageId } : { upToCreatedAt: 0 }),
      })
        .then((res) => res.json())
        .then(({ session }: { session: SessionRecord }) =>
          setSessions((rows) =>
            rows.map((row) =>
              row.id === activeSessionId && row.lastMessageId === lastMessageId && row.updatedAt === activeSession.updatedAt && row.unread &&
                (row.lastReadAt ?? 0) <= (session.lastReadAt ?? 0)
                ? { ...row, unread: session.unread, lastReadAt: session.lastReadAt }
                : row,
            ),
          ),
        )
        .catch(reportError);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [tab, loadedHistory, lastMessageId, activeSessionId, activeSession?.unread, activeSession?.updatedAt, reportError]);
  const selectSession = useCallback((id: string | null, source: "user" | "sync" = "user") => {
    if (source === "user" && isCompactViewport()) setSidebarCollapsed(true);
    if (id !== activeSessionIdRef.current) {
      setRecap(null);
      const h=navigation.current;
      if(id && h.ids[h.index]!==id){
        h.ids.splice(++h.index,Infinity,id);
        setHistoryIndex(h.index);
      }
      ++chatErrorEpochRef.current;
      detachStream();
    }
    setFailedReplay(null);
    activeSessionIdRef.current = id;
    void refreshRuns();
    setActiveSessionId(id);
    setEdit(null);
    setBranchDraft(null);
    setMessages(previous => previous[0]?.sessionId === id ? previous : []);
    setTab("chat");
    setChatError(null);
    void loadMessages(id);
  }, [loadMessages, detachStream, refreshRuns]);

  function navigate(direction:number){
    const h=navigation.current;
    const target=h.ids[historyIndex+direction];
    if(!target)return;
    return ()=>{h.index=historyIndex+direction;setHistoryIndex(h.index);void openLinkedSession(target)};
  }

  const refreshSessions = useCallback(async () => {
    const reqId = ++sessionsReqIdRef.current;
    const current = () => mountedRef.current && reqId === sessionsReqIdRef.current;
    try {
      const { sessions, groups, archivedCount, readOnly }: { sessions: SessionRecord[]; groups: string[]; archivedCount:number; readOnly?:boolean } =
        await (await api(sessionPath.current)).json();
      if (!current()) return;
      setSessions(sessions);
      setSessionGroups(groups);
      setArchivedCount(archivedCount);
      if (!sessions.some(s => s.id === activeSessionIdRef.current)) {
        selectSession(sessions[0]?.id ?? null, "sync");
      }
      return readOnly ? undefined : sessions;
    } catch (error) {
      if (current()) reportError(error);
    }
  }, [reportError, selectSession]);

  function changeFilters(next: typeof filters) {
    const params = new URLSearchParams();
    if (next.searchQuery.trim()) params.set("q", next.searchQuery.trim());
    if (next.archivedFilter !== "active") params.set("archived", next.archivedFilter);
    if (next.groupFilter) params.set("group", next.groupFilter);
    if (next.favoriteOnly) params.set("favorite", "1");
    sessionPath.current = "/api/sessions" + (params.size ? "?" + params : "");
    setFilters(next);
    setEdit(null);
    void refreshSessions();
  }

  const openCreatedSession = useCallback(async (session: SessionRecord) => {
    if (!mountedRef.current) return;
    ++sessionsReqIdRef.current;
    const filtered = sessionPath.current !== "/api/sessions";
    sessionPath.current = "/api/sessions";
    setFilters(defaultFilters);
    if (filtered) {
      setSessions([session]);
      setSessionGroups([]);
    } else {
      setSessions(previous => [session, ...previous.filter(s => s.id !== session.id)].sort(compareSessions));
    }
    selectSession(session.id);
    await refreshSessions();
  }, [refreshSessions, selectSession]);

  const hostsEnabled = plugins.some(p=>p.name==="remote-hosts" && p.status==="loaded");
  function onRemoteHostsChanged(saved?: RemoteHostRecord, deletedId?: string) {
    // A pending list may predate the mutation, and the next GET may fail.
    if (saved || deletedId) hostListRequest.current?.abort();
    if (deletedId) {
      setRemoteHosts(hosts => hosts.filter(h => h.id !== deletedId));
      setRemoteSelection(current => current?.id === deletedId ? undefined : current);
    } else if (saved) {
      setRemoteHosts(hosts => hosts.some(h => h.id === saved.id)
        ? hosts.map(h => h.id === saved.id ? saved : h) : [...hosts, saved]);
      setHostVersions(versions => ({ ...versions, [saved.id]: (versions[saved.id] ?? 0) + 1 }));
    }
    workspaceFilesCacheRef.current.clear();
    reloadHosts(n=>n+1);
    void refreshMetadata();
    void refreshSessions();
  }
  useEffect(()=>{
    if(!hostsEnabled) return;
    const controller=new AbortController();
    hostListRequest.current=controller;
    void api("/api/ext/remote-hosts/hosts",{signal:controller.signal}).then(r=>r.json()).then(({hosts}:{hosts:RemoteHostRecord[]})=>{
      if(controller.signal.aborted)return;
      setRemoteHosts(hosts);
      setRemoteSelection(current=>hosts.some(h=>h.id===current?.id)?current:undefined);
    }).catch(e=>{if(!controller.signal.aborted) reportError(e)});
    return ()=>controller.abort();
  },[hostsEnabled,hostsRevision,reportError]);

  const postSession = useCallback(async (backendId?: string,project?:SessionRecord,useWorktree?:boolean,remoteHostId?:string,remoteCwd?:string) => {
    setChangingSession(true);
    try {
      const res = await api("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backendId,useWorktree,remoteHostId,remoteCwd,cwd:project?.cwd,groupName:project?.groupName }),
      });
      const { session } = await res.json();
      await openCreatedSession(session);
    } catch (error) {
      reportError(error);
    } finally {
      setChangingSession(false);
    }
  }, [openCreatedSession, reportError]);

  function createSession(backendId?:string,project?:SessionRecord,useWorktree?:boolean) {
    if(useWorktree===false) return postSession(backendId,project,false);
    return postSession(backendId,project,useWorktree,project?project.remoteHostId:selectedRemoteHostId,
      project?project.remoteCwd:selectedRemoteHostId?remoteCwdDraft:undefined);
  }

  useEffect(() => {
    mountedRef.current = true;
    void api("/api/health").then(r=>r.json()).then(data=>setHostname(data.hostname)).catch(reportError);
    void refreshRuns();
    let disposed = false;
    setChangingSession(true);
    void refreshSessions().then(async list => {
      if (disposed || !list) return;
      if (!list.length) await postSession();
    }).catch(reportError).finally(() => {
      if (!disposed) {
        setChangingSession(false);
        void refreshMetadata();
      }
    });
    return () => {
      disposed = true;
      mountedRef.current = false;
      ++sessionsReqIdRef.current;
      activeSessionIdRef.current = null;
      ++loadReqIdRef.current;
      messagesAbortRef.current?.abort();
      detachStream();
    };
  }, [refreshMetadata, refreshSessions, postSession, selectSession, reportError, detachStream, refreshRuns]);

  const retrySync = useCallback(() => {
    setFailedReplay(null);
    void refreshRuns();
    const id = activeSessionIdRef.current;
    if (id && !streamRef.current) void loadMessages(id);
  }, [refreshRuns, loadMessages]);

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/events");
    es.onopen = () => {
      // Updates can be missed between the initial GET and the first subscription too.
      refreshSettings();
      setKernelLive(true);
      retrySync();
    };
    const probe = new AbortController();
    es.onerror = () => {
      setKernelLive(false);
      void api("/api/auth/status", { signal: probe.signal }).then(res => res.json()).then(status => {
        if (!probe.signal.aborted && status.authenticated === false) requirePairing();
      }).catch(error => {
        if (!probe.signal.aborted) console.warn("无法检查配对状态", error);
      });
    };
    es.onmessage = (ev) => {
      const { event, payload } = JSON.parse(ev.data);
      if (event === "settings:updated") {
        if(payload.namespaces.includes("sessions")||payload.namespaces.includes("channels")){void refreshSessions();if(payload.namespaces.length===1&&payload.namespaces[0]==="sessions")return}
        refreshSettings();
        if (payload.namespaces.includes("providers") || payload.namespaces.includes("agents")) void refreshMetadata();
        return;
      }
      if(event==="agent:report"&&payload.sessionId===activeSessionIdRef.current&&!streamRef.current){
        void loadMessages(payload.sessionId);
        return;
      }
      if (event === "tool:approval_requested") {
        if(latest.current?.voice?.readNotifications)speak({id:payload.id,content:"有工具调用等待审批"});
        setApprovals(prev=>[...prev,payload]);
        return;
      }
      if (event === "tool:approval_resolved") {
        setApprovals(prev=>prev.filter(item=>item.id!==payload.id));
        return;
      }
      if (event === "run:progress") {
        const { sessionId, runId, remainingRounds } = payload;
        setRunsBySession(previous => {
          const snapshot = previous[sessionId];
          const run = snapshot?.activeRun;
          if (!run || run.runId !== runId || (run.remainingRounds !== undefined && run.remainingRounds <= remainingRounds)) return previous;
          return { ...previous, [sessionId]: { ...snapshot, activeRun: { ...run, remainingRounds } } };
        });
        return;
      }
      if (event.startsWith("plugin:") || event === "run:end") void refreshMetadata();
      if (event === "run:start" || event === "run:end" || event === "queue:updated") {
        // Read authoritative state even for delayed end events from a previous turn.
        void refreshRuns();
      }
      if(event==="run:end") void refreshSessions();
      if(event==="run:end"&&payload.sessionId!==activeSessionIdRef.current&&latest.current?.voice?.readNotifications)
        speak({id:payload.runId,content:payload.error?"后台任务失败":"后台任务完成"});
      if (event === "run:end" && payload.sessionId === activeSessionIdRef.current) {
        if (!streamRef.current) void loadMessages(payload.sessionId);
        if (payload.error && !payload.aborted) reportError(payload.error);
      }
    };
    return () => { probe.abort(); es.close(); };
  }, [refreshMetadata, loadMessages, refreshRuns, reportError, retrySync, refreshSettings,refreshSessions]);

  useLayoutEffect(()=>{
    const el=messagesRef.current;
    if(!el)return;
    scrollBottom();
    function track(){
      const near=el!.scrollHeight-el!.clientHeight-el!.scrollTop<=64;
      isNearBottomRef.current=near;
      setShowBottom(!near);
    }
    el.addEventListener("scroll",track,{passive:true});
    return ()=>el.removeEventListener("scroll",track);
  },[activeSessionId,tab]);
  useLayoutEffect(()=>{
    if(isNearBottomRef.current)scrollBottom();
  },[messages,streamingText,streamingThinking,streamingTools]);

  const rowBusy = (id: string) => sessionBusy || runsBySession[id]?.running || sending.has(id) || reading === id;

  const patchPendingRef = useRef(false);
  const [changingRemoteCwd, setChangingRemoteCwd] = useState<string>();
  const cwdCheck = useRef<AbortController | null>(null);
  const patchSession = async (id: string, patch: SessionUpdatePatch, onSaved?: () => void) => {
    if (patchPendingRef.current || (rowBusy(id) && patch.keepWorking!==false)) return;
    patchPendingRef.current = true;
    if (patch.remoteCwd !== undefined) setChangingRemoteCwd(id);
    setChangingSession(true);
    setChatError(null);
    try {
      if (patch.remoteCwd !== undefined) {
        if (!terminalKey || id !== activeSessionId) throw new Error("远程会话已变化，请重新选择工作目录");
        const check = new AbortController();
        cwdCheck.current = check;
        const running = remoteSubmitting || await remoteTerminalRunning(terminalKey, check.signal);
        if (check.signal.aborted) return;
        cwdCheck.current = null;
        if (running) {
          refreshTerminal();
          reportError("远程终端任务正在运行，请先停止任务再切换目录");
          return;
        }
      }
      const res = await api(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const { session }: { session: SessionRecord } = await res.json();
      if (patch.cwd === undefined) setEdit(null);
      onSaved?.();
      ++sessionsReqIdRef.current;
      const view = session.archivedAt === undefined ? "active" : "archived";
      if ((patch.archived !== undefined && view !== archivedFilter) || (patch.favorite === false && favoriteOnly)) {
        const remaining = sessions.filter(s => s.id !== id);
        setSessions(remaining);
        if (activeSessionIdRef.current === id) selectSession(remaining[0]?.id ?? null, "sync");
      } else {
        setSessions(previous => previous.map(s => s.id === session.id ? session : s).sort(compareSessions));
      }
      await refreshSessions();
    } catch (error) {
      if (!cwdCheck.current?.signal.aborted) reportError(error);
    } finally {
      cwdCheck.current = null;
      patchPendingRef.current = false;
      setChangingRemoteCwd(undefined);
      setChangingSession(false);
    }
  };
  const patchSessionRef = useRef(patchSession);
  useLayoutEffect(() => { patchSessionRef.current = patchSession; }, [patchSession]);

  function cancelEdit() {
    setEdit(null);
    setChatError(null);
  }

  function editForm(disabled: boolean) {
    if (!edit) return null;
    const label = edit.field === "title" ? "会话标题" : "分组名称（留空清除）";
    const save = () => void patchSession(edit.id, {[edit.field]:edit.value});
    return (
      <form className="session-edit" onClick={e => e.stopPropagation()}
        onSubmit={e => { e.preventDefault(); save(); }}>
        <input autoFocus className="session-edit-input" aria-label={label}
          placeholder={label} value={edit.value} disabled={disabled}
          onChange={e => setEdit({...edit,value:e.target.value})}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode===229) return;
            if (e.key === "Escape") cancelEdit();
            if (e.key === "Enter") { e.preventDefault(); save(); }
          }} />
        <button className="btn" type="button" disabled={disabled} onClick={save}>
          保存
        </button>
        <button className="btn" type="button" disabled={sessionBusy} onClick={cancelEdit}>取消编辑</button>
      </form>
    );
  }

  const [workerRevision,setWorkerRevision] = useState(0);
  const [pendingDeleteId,setPendingDeleteId] = useState<string|null>(null);
  function requestDeleteSession(id:string) {
    const settingsReady = kernelLive && !settingsRequest.current && !refreshPending.current && !settingsLoadError;
    // The GET can finish before React commits its snapshot to the next render.
    if (settingsReady && confirmedGeneral.current.confirmSessionDelete === false) return void handleDeleteSession(id);
    if (isCompactViewport()) setRightPanel("none");
    setSidebarCollapsed(false);
    setPendingDeleteId(id);
  }
  const handleDeleteSession = async (id: string) => {
    setPendingDeleteId(null);
    if (rowBusy(id)) return;
    setChangingSession(true);
    setChatError(null);
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (sessions.find(s=>s.id===id)?.parentSessionId) setWorkerRevision(n=>n+1);
      updateDraft(id, "");
      updatePreset(id, "");
      setPendingAttachments(prev => ({...prev,[id]:[]}));
      setSideChats(previous => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
      const remaining = sessions.filter(s => s.id !== id);
      const history=navigation.current;
      history.index-=history.ids.slice(0,history.index+1).filter(entry=>entry===id).length;
      history.ids=history.ids.filter(entry=>entry!==id);
      setHistoryIndex(history.index);
      ++sessionsReqIdRef.current;
      setSessions(remaining);
      if (activeSessionId === id) selectSession(remaining[0]?.id ?? null, "sync");
      try {
        localStorage.removeItem(stashKey(id));
      } catch (error) {
        reportError(error);
      }
      await refreshSessions();
    } catch (error) {
      reportError(error);
    } finally {
      setChangingSession(false);
    }
  };

  const createBranch = async () => {
    if (!activeSession || !branchDraft || locked || composerDisabled) return;
    setIsBranching(true);
    setChatError(null);
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(activeSession.id)}/branch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(branchDraft),
      });
      const { session } = await res.json();
      await openCreatedSession(session);
    } catch (error) {
      reportError(error);
    } finally {
      setIsBranching(false);
    }
  };

  const openParent = () => {
    if (!parentSession || sessionBusy) return;
    if (!listedParent) {
      setSessions([parentSession]);
      changeFilters({...defaultFilters, archivedFilter:parentSession.archivedAt === undefined ? "active" : "archived"});
    }
    selectSession(parentSession.id);
  };

  const bringBack = (message: MessageRecord) => {
    if (!parentSession || !activeSession || sessionBusy) return;
    const draft = drafts[parentSession.id] ?? "";
    updateDraft(parentSession.id, withQuote(draft, activeSession.title, message));
    openParent();
  };

  const restoreDraft = useCallback((id: string, { text, selection }: DraftSnapshot, queued = false) => {
    const current = draftsRef.current[id];
    if (selection && !explicitMentionsRef.current.has(id) && (queued ? current === text : !current))
      explicitMentionsRef.current.set(id, selection);
    if (!queued) setDrafts(prev => prev[id] ? prev : { ...prev, [id]: text });
  }, []);

  const attachStream = useCallback(async (
    sessionId: string, expectedRunId?: string, submitted?: Response, sentDraft?: DraftSnapshot,
  ) => {
    const controller = new AbortController();
    const { signal } = controller;
    streamRef.current = controller;
    setReading(sessionId);
    setRoundsLeft(undefined);
    setStatusLine("Connecting...");
    try {
      const response = submitted ?? await api(`/api/sessions/${encodeURIComponent(sessionId)}/stream`, { signal });
      if (signal.aborted) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 204) {
        setRunsBySession(previous => {
          if (previous[sessionId]?.activeRun?.runId !== expectedRunId) return previous;
          const next = { ...previous };
          delete next[sessionId];
          return next;
        });
        return;
      }
      if (!response.body) throw new Error("Missing response stream");
      const runId = response.headers.get("X-Videcy-Run-Id");
      if (!submitted && runId !== expectedRunId) void refreshRuns();
      const reader = response.body.getReader();
      // GET is already tied to signal. The submitted POST owns a separate reader.
      if (submitted) {
        const cancel = () => void reader.cancel();
        const off = () => signal.removeEventListener("abort", cancel);
        signal.addEventListener("abort", cancel, { once: true });
        void reader.closed.then(off, off);
      }
      const decoder = new TextDecoder();
      let buffer = "";
      let sawDone = false;
      while (true) {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5)) as RunStreamEvent;
          switch (event.type) {
            case "user_message":
              ++suggestionRequest.current;setSuggestions([]);
              setMessages(prev => upsertMessage(prev, event.message));
              break;
            case "assistant_message":
              if (latest.current?.voice?.autoReadReplies && isCompletedReply(event.message)) speak(event.message);
              if (latest.current?.chat.quickReplySuggestions && isCompletedReply(event.message)) {
                const id = event.message.sessionId,
                  version = ++suggestionRequest.current;
                void api("/api/sessions/" + id + "/suggestions", { method: "POST", body: "{}" })
                  .then((r) => r.json())
                  .then((data) => {
                    if (
                      version === suggestionRequest.current &&
                      activeSessionIdRef.current === id &&
                      latest.current?.chat.quickReplySuggestions
                    )
                      setSuggestions(data.suggestions);
                  })
                  .catch(reportError);
              }
              sawDone = true;
              setMessages(prev => upsertMessage(prev, event.message));
              clearStreamingMessage();
              break;
            case "source": setStreamingSource(event); break;
            case "status":
              if(event.remainingRounds!==undefined)setRoundsLeft(event.remainingRounds);
              setStatusLine(event.message);
              break;
            case "thinking_delta":
              setStatusLine("Thinking…");
              setStreamingThinking(prev => prev + event.text);
              break;
            case "tool_call":
            case "tool_result":
              setStreamingTools(prev => applyToolEvent(prev, event));
              break;
            case "usage":
              setStreamingUsage(prev => mergeUsage(prev, event));
              break;
            case "text_delta": {
              const chat=latest.current?.chat;
              if(chat?.soundEffectsEnabled&&typeof AudioContext!=="undefined")playSound(true,chat.soundPreset,chat.soundVolume);
              setStreamingText(prev=>prev+event.text);break;
            }
            case "error": setChatError(event.message); break;
            case "done":
              sawDone = true;
              setStatusLine("");
              break;
          }
        }
        if (done) break;
      }
      if (!sawDone) throw new Error("回复流提前结束，正在同步历史");
    } catch (error) {
      if (signal.aborted) return;
      if (!submitted && expectedRunId) setFailedReplay({ runId: expectedRunId, message: errorText(error) });
      else reportError(error);
      if (sentDraft) restoreDraft(sessionId, sentDraft);
    } finally {
      if (!signal.aborted) {
        await refreshRuns();
        if (streamRef.current === controller) {
          detachStream();
          // A queued turn may already have finished before the run snapshot arrived.
          void loadMessages(sessionId);
          void refreshSessions();
        }
      }
    }
  }, [loadMessages, refreshRuns, refreshSessions, reportError, detachStream, restoreDraft]);

  useEffect(() => {
    if (!activeSessionId || !activeRun || sending.has(activeSessionId) || reading || streamRef.current ||
        isLoadingMessages || messagesFailed || failedReplay?.runId === activeRun.runId) return;
    void attachStream(activeSessionId, activeRun.runId);
  }, [activeSessionId, activeRun, reading, sending, isLoadingMessages, messagesFailed, failedReplay, attachStream]);

  const loadWorkspaceFiles = useCallback(async (session: SessionRecord,signal?:AbortSignal): Promise<{ files: string[]; truncated: boolean }> => {
    const {key,base,query}=workspace(session,activeHost);
    const cached = workspaceFilesCacheRef.current.get(key);
    if (cached && typeof cached !== "symbol" && Date.now() - cached.fetchedAt < WORKSPACE_FILES_CACHE_TTL_MS) return cached;
    const version = Symbol(key);
    workspaceFilesCacheRef.current.set(key, version);
    const params = new URLSearchParams({ ...query, maxDepth: "6", maxEntries: "500" });
    const res = await api(base+"tree?"+params,{signal});
    const data = (await res.json()) as { entries?: ArtifactTreeEntry[]; truncated: boolean };
    const flat = flattenTreeFiles(Array.isArray(data.entries) ? data.entries : []);
    signal?.throwIfAborted();
    const result = { files: flat, truncated: Boolean(data.truncated) };
    if (workspaceFilesCacheRef.current.get(key) === version)
      workspaceFilesCacheRef.current.set(key, { ...result, fetchedAt: Date.now() });
    return result;
  }, [activeHost]);

  const syncMentionState = useCallback((value: string, caret: number | null) => {
    const reqId = ++mentionLoadReqRef.current;
    mentionLoadAbortRef.current?.abort();
    mentionLoadAbortRef.current = null;
    setMentionError(null);
    setMentionLoading(false);
    if (!activeSession || caret === null) {
      setMentionState(null);
      return;
    }
    const before = value.slice(0, caret);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (!match) {
      setMentionState(null);
      return;
    }
    const query = match[1]!;
    const start = caret - query.length - 1;
    setMentionState({ start, end: caret, query });
    setMentionIndex(0);
    const cached = workspaceFilesCacheRef.current.get(workspace(activeSession,activeHost).key);
    if (cached && typeof cached !== "symbol" && Date.now() - cached.fetchedAt < WORKSPACE_FILES_CACHE_TTL_MS) {
      setMentionFiles(cached.files);
      return;
    }
    setMentionFiles([]);
    setMentionLoading(Boolean(activeSession.remoteHostId));
    const controller = new AbortController();
    mentionLoadAbortRef.current = controller;
    const { signal } = controller;
    void loadWorkspaceFiles(activeSession, signal)
      .then(({ files }) => {
        if (mountedRef.current && reqId === mentionLoadReqRef.current) setMentionFiles(files);
      })
      .catch((error) => {
        // Local autocomplete is optional when workspace-artifacts is disabled.
        if (activeSession.remoteHostId && !signal.aborted && mountedRef.current && reqId === mentionLoadReqRef.current)
          setMentionError(errorText(error));
      })
      .finally(() => {
        if (mountedRef.current && reqId === mentionLoadReqRef.current) setMentionLoading(false);
      });
  }, [activeSession, activeHost, loadWorkspaceFiles]);

  useLayoutEffect(() => {
    const controller = activeSession?.remoteHostId ? new AbortController() : null;
    remoteReads.current = controller;
    if (activeSession && explicitMentionsRef.current.get(activeSession.id)?.workspaceKey !== workspaceKey)
      explicitMentionsRef.current.delete(activeSession.id);
    ++mentionLoadReqRef.current;
    setMentionLoading(false);
    setMentionError(null);
    setMentionFiles([]);
    setMentionState(null);
    setMentionIndex(0);
    setPromptPopoverState(null);
    return () => {
      mentionLoadAbortRef.current?.abort();
      controller?.abort();
    };
  }, [workspaceKey]);

  const promptMatches = promptPopoverState && settings
    ? settings.prompts.filter(p => [p.name, p.title, p.description].some(
        part => part?.toLowerCase().includes(promptPopoverState.query),
      )).slice(0, 8)
    : [];

  function handleInsertPrompt(content: string, range?: { start: number; end: number }) {
    if (!activeSession || composerDisabled) return;
    const prefix = range ? prompt.slice(0, range.start) : prompt + (prompt && !/\s$/.test(prompt) ? "\n" : "");
    const nextCaret = prefix.length + content.length;
    updateDraft(activeSession.id, prefix + content + (range ? prompt.slice(range.end) : ""));
    setMentionState(null);
    setTab("chat");
    setTimeout(() => {
      const el = composerRef.current;
      if (el && activeSessionIdRef.current === activeSession.id) {
        el.focus();
        el.setSelectionRange?.(nextCaret, nextCaret);
      }
    }, 0);
  }

  const mentionMatches = mentionState
    ? (() => {
        const q = mentionState.query.toLowerCase();
        const filtered = q
          ? mentionFiles.filter((f) => f.toLowerCase().includes(q))
          : mentionFiles;
        return filtered
          .slice()
          .sort((a, b) => {
            const aStarts = q && a.toLowerCase().startsWith(q) ? 0 : 1;
            const bStarts = q && b.toLowerCase().startsWith(q) ? 0 : 1;
            return aStarts - bStarts || a.localeCompare(b);
          })
          .slice(0, 8);
      })()
    : [];

  const applyMentionSelection = useCallback((relPath: string) => {
    if (!activeSession || !mentionState) return;
    const currentText = drafts[activeSession.id] ?? "";
    const replacement = fileMention(relPath);
    const nextText = currentText.slice(0, mentionState.start) + replacement + currentText.slice(mentionState.end);
    updateDraft(activeSession.id, nextText, relPath);
    setMentionState(null);
    setMentionIndex(0);
    const nextCaret = mentionState.start + replacement.length;
    setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        if (typeof el.setSelectionRange === "function") el.setSelectionRange(nextCaret, nextCaret);
      }
    }, 0);
  }, [activeSession, mentionState, drafts, workspaceKey]);

  const handleInsertFileMention = useCallback((relPath: string) => {
    if (!activeSession) return;
    const currentText = drafts[activeSession.id] ?? "";
    const sep = currentText.length > 0 && !/\s$/.test(currentText) ? " " : "";
    const nextText = currentText + sep + fileMention(relPath);
    updateDraft(activeSession.id, nextText, relPath);
    setMentionState(null);
    setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        if (typeof el.setSelectionRange === "function") el.setSelectionRange(nextText.length, nextText.length);
      }
    }, 0);
  }, [activeSession, drafts, workspaceKey]);

  const bringBackSideChat = (turn: SideChatTurn) => {
    if (!activeSession || composerDisabled) return;
    const synthetic: MessageRecord = {
      id: crypto.randomUUID(), sessionId: activeSession.id, createdAt: Date.now(),
      role: "assistant", backendId: turn.backendId, content: turn.answer,
    };
    updateDraft(activeSession.id, withQuote(prompt, "Side Chat", synthetic));
    composerRef.current?.focus();
  };

  const refreshCompaction = async (id: string) => {
    if (activeSessionIdRef.current !== id) return;
    setInspectorRevision(revision => revision + 1);
    await loadMessages(id);
  };

  const handleCompact = async (options: CompactSessionOptions = {}, submitted?: string) => {
    if (!activeSession || compactingId) return;
    const { id } = activeSession;
    setCompactingId(id);
    setCompactNotice(undefined);
    setChatError(null);
    try {
      const response = await api("/api/sessions/" + encodeURIComponent(id) + "/compact", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keepRecent: options.keepRecent, focus: options.focus }),
      });
      const { compacted, reason, stats } = await response.json();
      if (submitted !== undefined) setDrafts(prev => {
        if (prev[id] !== submitted) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      const text = compacted ? "压缩完成，保留 " + stats.keptCount + " 条原文" : reason;
      setCompactNotice({ id, text });
      if (!inspectorOpen && activeSessionIdRef.current === id) setCommandOutput(text);
      await refreshCompaction(id);
    } catch (error) {
      if (activeSessionIdRef.current === id) reportError(error);
    } finally {
      setCompactingId(null);
    }
  };

  const handleSend = async (overridePrompt?: string, options?: { steer?: boolean; repeat?:MessageRecord }) => {
    const text = (overridePrompt ?? prompt).trim();
    const attachments = overridePrompt === undefined && pending.length ? pending : options?.repeat?.meta?.attachments;
    if ((!text && !attachments) || composerDisabled || !activeSession) return;
    stopListening();
    const compact = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text);
    if (compact && !options?.repeat) {
      const parsed = parseCompactArgs(compact[1] ?? "");
      if (!parsed.ok) return setChatError(parsed.error);
      return handleCompact(parsed, overridePrompt === undefined ? prompt : undefined);
    }
    if (sendDisabled) return;
    stopSpeaking();
    scrollBottom();
    const { id, backendId, model } = activeSession;
    setMentionState(null);
    setPromptPopoverState(null);
    setSending(previous => new Set(previous).add(id));
    const submittingDraft = overridePrompt === undefined && !isActiveRunning;
    // Persist the cleared composer even if this view unmounts before the POST headers arrive.
    const queueingDraft = overridePrompt === undefined && isActiveRunning;
    // Detach before the first await so new selections belong to the next draft.
    const selection = overridePrompt === undefined ? explicitMentionsRef.current.get(id) : undefined;
    if (selection) explicitMentionsRef.current.delete(id);
    const sentDraft = overridePrompt === undefined
      ? { text: prompt, selection: selection?.workspaceKey === workspaceKey ? selection : undefined }
      : undefined;
    const explicitMentions = sentDraft?.selection?.paths ?? new Set<string>();
    if (attachments && !options?.repeat) setPendingAttachments(prev => ({...prev,[id]:[]}));
    if (submittingDraft) updateDraft(id, "");
    if (queueingDraft) saveDrafts({ ...loadDrafts(PENDING_QUEUE_KEY), [id]: prompt }, PENDING_QUEUE_KEY);
    setChatError(null);
    try {
      let finalPrompt = text;
      const mentionCandidates = Array.from(
        text.matchAll(/(?:^|\s)@("(?:\\["\\]|[^"\\\x00-\x1f])*"|[^\s@"]+)/g),
        ([, token]) => {
          const quoted = token.startsWith('"');
          return { quoted, path: quoted ? JSON.parse(token) as string : token };
        },
      );
      if (!options?.repeat && mentionCandidates.length > 0) {
        const signal=remoteReads.current?.signal;
        let files: string[] = [];
        let truncated = false;
        try {
          ({ files, truncated } = await loadWorkspaceFiles(activeSession,signal));
          signal?.throwIfAborted();
        } catch (error) {
          if (activeSession.remoteHostId) throw error;
          // Plugin disabled or unavailable: degrade gracefully and send original text.
          files = [];
        }
        const fileSet = new Set(files);
        const matchedPaths: { relPath: string; speculative: boolean }[] = [];
        let speculativeReads = 0;
        for (const { path, quoted } of mentionCandidates) {
          const exact = quoted || fileSet.has(path) || explicitMentions.has(path);
          const relPath = exact ? path : path.replace(mentionPunctuation, "");
          const listed = fileSet.has(relPath);
          if (!listed && (!relPath || relPath.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(relPath) ||
              relPath.split("/").includes(".."))) continue;
          const speculative = !listed && !explicitMentions.has(relPath);
          if (speculative && (!truncated || relPath.includes("..") || !/\/|\.[^./]+$/.test(relPath))) continue;
          if (matchedPaths.some(item => item.relPath === relPath)) continue;
          if (speculative && ++speculativeReads > MAX_SPECULATIVE_READS) continue;
          matchedPaths.push({ relPath, speculative });
        }
        if (matchedPaths.length > 0) {
          const blocks: string[] = [];
          let remainingBytes = MAX_TOTAL_MENTION_BYTES;
          for (const { relPath, speculative } of matchedPaths) {
            if (blocks.length >= MAX_MENTION_FILES || remainingBytes < 1024) break;
            const maxBytes = Math.min(MAX_SINGLE_MENTION_BYTES, remainingBytes);
            try {
              const params = new URLSearchParams({
                ...workspace(activeSession,activeHost).query,
                path: relPath,
                maxBytes: String(maxBytes),
              });
              const res = await authFetch(workspace(activeSession,activeHost).base+"file?"+params,{signal});
              signal?.throwIfAborted();
              if (speculative && (res.status === 404 || res.status === 400)) continue;
              if (!res.ok) throw Error(await readApiError(res, "无法读取 " + relPath));
              const data = (await res.json()) as {
                path: string;
                size: number;
                isBinary: boolean;
                truncated: boolean;
                content: string;
              };
              signal?.throwIfAborted();
              const safePath = escapeXmlAttr(data.path);
              if (data.isBinary) {
                blocks.push(`<file path="${safePath}" binary="true" size="${data.size}">[binary file omitted]</file>`);
              } else {
                remainingBytes -= new TextEncoder().encode(data.content).byteLength;
                const truncAttr = data.truncated ? ' truncated="true"' : "";
                blocks.push(`<file path="${safePath}"${truncAttr}>\n${data.content}\n</file>`);
              }
            } catch (error) {
              if (activeSession.remoteHostId || speculative) throw error;
              // File removed or plugin disabled mid-flight: skip this mention without blocking send.
            }
          }
          if (blocks.length > 0) {
            finalPrompt = `<referenced_files>\n${blocks.join("\n")}\n</referenced_files>\n\n${text}`;
          }
        }
      }

      const response = await api(`/api/sessions/${encodeURIComponent(id)}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: finalPrompt, attachments, backendId, model, presetId: preset?.id,
          ...(options?.steer ? { steer: true } : { enqueue: isActiveRunning || undefined }) }),
      });
      if (queueingDraft) settleQueuedDraft(id, prompt, true);
      if (response.status === 202) {
        await response.json();
        await refreshRuns();
      } else if (activeSessionIdRef.current === id) {
        detachStream();
        void attachStream(id, undefined, response, sentDraft);
      } else {
        await response.body?.cancel();
        if (mountedRef.current) void refreshRuns();
      }
    } catch (error) {
      if (attachments && !options?.repeat) setPendingAttachments(prev => ({...prev,[id]:attachments}));
      if (queueingDraft) settleQueuedDraft(id, prompt, false);
      if (sentDraft) restoreDraft(id, sentDraft, queueingDraft);
      if (activeSessionIdRef.current === id) reportError(error);
    } finally {
      setSending(previous => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  };

  const changeRun = async (id: string, itemId?: string) => {
    const action = itemId ? "queue/" + encodeURIComponent(itemId) : "cancel";
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}/${action}`, { method: itemId ? "DELETE" : "POST" });
      await refreshRuns();
    } catch (error) {
      if (activeSessionIdRef.current === id) reportError(error);
    }
  };

  const runAction = async (action: WidgetAction) => {
    setRunningAction(action.command);
    setCommandOutput(null);
    try {
      const res = await api(`/api/commands/${encodeURIComponent(action.command.replace(/^\//, ""))}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: action.args, sessionId: activeSession?.id }),
      });
      setCommandOutput((await res.json()).output);
      if (activeSession && /^\/?compact$/i.test(action.command)) {
        setCompactNotice(undefined);
        await refreshCompaction(activeSession.id);
      }
    } catch (error) {
      reportError(error);
    } finally {
      setRunningAction(null);
    }
  };

  const inspectorOpen = rightPanel === "inspector";
  const sideChatOpen = rightPanel === "sidechat";
  const artifactsOpen = typeof rightPanel === "object";
  // Terminal scope matches /runs. Host edits invalidate file caches, not running tasks.
  const terminalKey = activeSession?.remoteHostId
    ? new URLSearchParams(workspace(activeSession, activeHost).query).toString() : undefined;
  // Each activation starts locked until the panel or the background check confirms idle.
  const [idleTerminalKey, setIdleTerminalKey] = useState<string>();
  // A POST can outlive the panel. An empty /runs response before it settles is inconclusive.
  const [submittingTerminals, setSubmittingTerminals] = useState(() => new Set<string>());
  const remoteSubmitting = !!terminalKey && submittingTerminals.has(terminalKey);
  const remoteTerminalBusy = remoteSubmitting || (!!terminalKey && idleTerminalKey !== terminalKey);
  const setRemoteSubmitting = useCallback((pending: boolean) => {
    if (!terminalKey) return;
    if (pending) setIdleTerminalKey(undefined);
    setSubmittingTerminals(current => {
      const next = new Set(current);
      if (pending) next.add(terminalKey);
      else next.delete(terminalKey);
      return next;
    });
  }, [terminalKey]);
  const setRemoteTerminalBusy = useCallback((busy: boolean) => {
    setIdleTerminalKey(busy ? undefined : terminalKey);
  }, [terminalKey]);
  const [terminalRefresh, setTerminalRefresh] = useState(0);
  const refreshTerminal = useCallback(() => {
    setIdleTerminalKey(undefined);
    setTerminalRefresh(n => n + 1);
  }, []);
  useLayoutEffect(() => {
    setIdleTerminalKey(undefined);
    if (!terminalKey) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshTerminal();
    };
    window.addEventListener("focus", refreshTerminal);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cwdCheck.current?.abort();
      window.removeEventListener("focus", refreshTerminal);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [terminalKey, refreshTerminal]);
  useLayoutEffect(() => {
    if (!terminalKey || remoteSubmitting || !remoteTerminalBusy || (tab === "chat" && artifactsOpen)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const checkRuns = async () => {
      try {
        const running = await remoteTerminalRunning(terminalKey, signal);
        if (signal.aborted) return;
        if (!running) return setRemoteTerminalBusy(false);
      } catch (error) {
        if (signal.aborted) return;
        reportError(error);
      }
      timer = setTimeout(checkRuns, 1000);
    };
    void checkRuns();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [terminalKey, terminalRefresh, remoteSubmitting, remoteTerminalBusy, setRemoteTerminalBusy, tab, artifactsOpen, reportError]);
  const [platform, setPlatform] = useState<string>();
  useEffect(() => {
    if (!artifactsOpen || activeSession?.remoteHostId || platform) return;
    void api("/api/system/about").then(r => r.json()).then(info => setPlatform(info.platform)).catch(reportError);
  }, [artifactsOpen, activeSession?.remoteHostId, platform, reportError]);
  const pluginVersion = plugins.map(p => `${p.name}:${p.status}:${p.loadedAt}`).join("|");
  useEffect(() => {
    workspaceFilesCacheRef.current.clear();
  }, [pluginVersion]);
  const [inspection, setInspection] = useState<{context: SessionContextSnapshot; stats: UsageStatsSummary} | null>(null);
  const [inspectorError, setInspectorError] = useState<string | null>(null);
  const inspectorReqId = useRef(0);
  const inspectId = inspectorOpen && tab === "chat" ? activeSession?.id : undefined;
  const [inspectorRevision, setInspectorRevision] = useState(0);
  const previousRuns = useRef(runsBySession);
  useEffect(() => {
    // Polls can observe a completed run or FIFO handoff without a run:end event.
    const previous = previousRuns.current;
    previousRuns.current = runsBySession;
    if (inspectId && Object.values(previous).some(({sessionId, activeRun}) =>
      activeRun && activeRun.runId !== runsBySession[sessionId]?.activeRun?.runId
    )) setInspectorRevision(revision => revision + 1);
  }, [runsBySession, inspectId]);

  useEffect(() => {
    setInspection(null);
    setInspectorError(null);
    if (!inspectId) return;
    const reqId = ++inspectorReqId.current;
    const controller = new AbortController();
    const query = preset ? "?presetId=" + encodeURIComponent(preset.id) : "";
    const read = async (path: string) => (await api(path, {signal: controller.signal})).json();
    Promise.all([read(`/api/sessions/${encodeURIComponent(inspectId)}/context${query}`), read("/api/stats")])
      .then(([context, stats]) => {
        if (reqId === inspectorReqId.current) setInspection({context, stats});
      }).catch(error => {
        if (reqId === inspectorReqId.current) setInspectorError(errorText(error));
      });
    return () => {
      ++inspectorReqId.current;
      controller.abort();
    };
  }, [inspectId, inspectorRevision, resourceVersions, activeSession?.backendId, preset, lastMessageId, plugins, sessions.length]);

  const [maximized, setMaximized] = useState(false);
  type PanelRequest = NonNullable<import("./ArtifactPanel").ArtifactPanelProps["request"]>;
  const [panelRequest, setPanelRequest] = useState<PanelRequest & {workspaceKey:string}>();
  const [quickItems, setQuickItems] = useState<CommandPaletteItem[]>();

  useEffect(() => {
    if (typeof rightPanel !== "object") {
      setMaximized(false);
      setPanelRequest(undefined);
    }
  }, [rightPanel]);
  const turnCursor = useRef<string | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(()=>{if(!paletteOpen)setQuickItems(undefined)},[paletteOpen]);
  const boardEscapeRef = useRef<(() => boolean) | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [branchTreeOpen, setBranchTreeOpen] = useState(false);
  const [branchTreeMode, setBranchTreeMode] = useState<"tree" | "merge">("tree");
  const [branchTreeRevision, setBranchTreeRevision] = useState(0);
  const branchTreeEscapeRef = useRef<(() => boolean) | null>(null);
  function openBranchTree(mode: "tree" | "merge" = "tree") {
    setDialog(null);
    setBoardOpen(false);
    setPaletteOpen(false);
    setBranchTreeMode(mode);
    setBranchTreeRevision(n => n+1);
    setBranchTreeOpen(true);
  }
  useEffect(() => { setBranchTreeOpen(false); }, [activeSessionId]);
  useEffect(() => {
    if (settingsOpen || paletteOpen || boardOpen) setBranchTreeOpen(false);
  }, [settingsOpen, paletteOpen, boardOpen]);

  const [boardRevision, setBoardRevision] = useState(0);
  const boardWrites = useRef<Promise<unknown>>(Promise.resolve());
  function writeBoard(method: string, path: string, body?: object) {
    const write = async () => {
      const response = await api("/api/board/cards" + path, {
        method, headers: {"Content-Type":"application/json"}, body: JSON.stringify(body),
      });
      const data: {session?: SessionRecord} = await response.json();
      setBoardRevision(n => n+1);
      return data;
    };
    // Each dialog handles its own failure. A rejected request must not block the next write.
    const pending = boardWrites.current.then(write, write);
    boardWrites.current = pending;
    return pending;
  }
  function openBoard() {
    setPaletteOpen(false);
    setDialog(null);
    setBoardOpen(true);
  }
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const toggleInspector = useCallback(() => {
    if (!activeSession) return;
    setTab("chat");
    setRightPanel(panel => (tab === "plugins" || panel !== "inspector" ? "inspector" : "none"));
  }, [activeSession, tab]);
  const toggleSideChat = useCallback(() => {
    if (!activeSession) return;
    setTab("chat");
    setRightPanel(panel => tab === "plugins" || panel !== "sidechat" ? "sidechat" : "none");
  }, [activeSession, tab]);
  const toggleArtifacts = useCallback(() => {
    if (!activeSession) return;
    setTab("chat");
    setRightPanel(panel => (tab === "plugins" || typeof panel !== "object" ? {kind:"artifacts",tab:"files"} : "none"));
  }, [activeSession, tab]);

  useLayoutEffect(()=>{setPanelRequest(undefined)},[workspaceKey]);
  useEffect(()=>{turnCursor.current=undefined},[activeSessionId]);

  useLayoutEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (settingsOpen && document.querySelector('[data-binding] [data-action="record"][aria-pressed="true"]')) return;
      if (e.isComposing || e.keyCode===229) return;
      if (branchTreeOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (!branchTreeEscapeRef.current?.()) setBranchTreeOpen(false);
        }
        return;
      }
      if (e.key==="Escape" && !lightboxImage && !paletteOpen && !settingsOpen && !boardOpen &&
          !mentionState && !promptPopoverState && (drawerOpen || rightPanelVisible) &&
          !document.querySelector(".composer-menu") && !document.querySelector(".session-actions.is-open") && !(window.CSS?.supports("selector(:popover-open)") && document.querySelector(":popover-open"))) {
        const editor = edit && !sidebarCollapsed && document.querySelector(".session-edit-input");
        if (editor && !editor.closest("[hidden]") && editor.checkVisibility?.({ visibilityProperty: true }) !== false) {
          e.stopPropagation();
          cancelEdit();
        } else closeDrawers();
        return;
      }
      if (lightboxImage && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDialog(null);
        return;
      }
      if (paletteOpen && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPaletteOpen(false);
        return;
      }
      if (settingsOpen && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!settingsEscapeRef.current?.()) setDialog(null);
        return;
      }
      if (boardOpen && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!boardEscapeRef.current?.()) setBoardOpen(false);
        return;
      }
      const action = matchBinding(e, settings?.keybindings?.overrides);
      if (!action || e.repeat) return;
      if (action === "toggleVoiceInput" && (!voice.inputEnabled || !canListen || stashDisabled)) return;
      if (
        (settingsOpen || paletteOpen || boardOpen || lightboxImage) &&
        !["openSettings", "cycleTheme", "commandPalette", "toggleBoard", "openUsage"].includes(action)
      )
        return;
      e.preventDefault();
      const s = activeSession;
      const id = s?.id;
      const post = (path: string, body: object) =>
        api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      function neighbor(direction: number) {
        const ids = Array.from(document.querySelectorAll<HTMLElement>(".session-item[data-session-id]"), (el) =>
          el.getAttribute("data-session-id")!,
        );
        const index = ids.indexOf(id!);
        return ids[(index + direction + ids.length) % ids.length];
      }
      function panel(tab: import("./ArtifactPanel").ArtifactTab, request?: PanelRequest) {
        if (!s || !workspaceKey || !features.artifacts) return;
        setTab("chat");
        setPanelRequest(request && {...request,workspaceKey});
        setRightPanel(
          !request && typeof rightPanel === "object" && rightPanel.tab === tab ? "none" : { kind: "artifacts", tab },
        );
      }
      switch (action) {
        case "openSettings":
        case "openUsage":
          setPaletteOpen(false);
          setBoardOpen(false);
          setDialog(action === "openUsage" ? "usage" : settingsOpen ? null : "settings");
          return;
        case "cycleTheme":
          toggleTheme();
          return;
        case "toggleBoard":
          if (features.board) {
            setPaletteOpen(false);
            setDialog(null);
            setBoardOpen((open) => !open);
          }
          return;
        case "commandPalette":
          if (lightboxImage) setDialog(null);
          setBoardOpen(false);
          setPaletteOpen((open) => !open);
          return;
        case "openSearch":
          setPaletteOpen(true);
          return;
        case "chooseTheme":
          setQuickItems(
            [...themePresets, ...(settings?.customThemes ?? [])].map((item) => ({
              group: "action",
              id: "theme:" + item.id,
              label: item.name,
              active: item.id === scheme,
              onSelect: async () => {
                try {
                  await saveNamespace("themes", { [item.base === "dark" ? "darkPreset" : "lightPreset"]: item.id });
                  if (item.base !== resolvedTheme) await saveGeneral("theme", item.base);
                } catch (error) {
                  reportError(error);
                }
              },
            })),
          );
          setPaletteOpen(true);
          return;
        case "toggleSidebar":
          toggleSidebar();
          return;
        case "toggleInspector":
          if (features.inspector) toggleInspector();
          return;
        case "toggleSideChat":
          if (features.sidechat) toggleSideChat();
          return;
        case "toggleWorkspacePanel":
          if (features.artifacts) toggleArtifacts();
          return;
        case "maximizeWorkspacePanel":
          if (s && features.artifacts) {
            setTab("chat");
            if (typeof rightPanel !== "object") setRightPanel({ kind: "artifacts", tab: "files" });
            setMaximized((x) => !x);
          }
          return;
        case "toggleTerminal":
          panel("terminal");
          return;
        case "toggleChanges":
          panel("changes");
          return;
        case "togglePreview":
          panel("preview");
          return;
        case "findFile":
        case "searchInProject":
          panel("files", { type: action });
          return;
        case "runLastAction":
          panel("terminal", { type: action });
          return;
        case "newChat":
        case "newChatNoProject":
        case "newLocalChat":
          if (!sessionBusy)
            void createSession(
              undefined,
              action === "newChatNoProject" || (action==="newChat" && selectedRemoteHostId!==s?.remoteHostId) ? undefined : (s ?? undefined),
              action === "newLocalChat" ? false : undefined,
            );
          return;
        case "goBack":
        case "goForward":
          navigate(action === "goBack" ? -1 : 1)?.();
          return;
        case "nextThread":
        case "prevThread": {
          const next = neighbor(action === "nextThread" ? 1 : -1);
          if (!sessionBusy && next) selectSession(next);
          return;
        }
        case "toggleVoiceInput":
          toggleListening();
          return;
        case "focusInput":
          composerRef.current?.focus();
          return;
        case "chooseModel":
          document.querySelector<HTMLElement>('[data-composer-action="select-model"]')?.click();
          document.getElementById("backend-select")?.focus();
          return;
        case "selectProject":
          document.querySelector<HTMLElement>('[data-composer-action="select-cwd"]')?.click();
          return;
        case "previousWorktree":
          void api("/api/projects")
            .then((r) => r.json())
            .then(({ worktrees }: { worktrees: import("../core/types").ManagedWorktreeRecord[] }) => {
              if (activeSessionIdRef.current !== id) return;
              const other = worktrees.filter((tree) => tree.path !== s?.cwd && tree.sessionId !== id);
              const { ids, index } = navigation.current;
              const previous = ids.slice(0, index).reverse().find((sessionId) => other.some((tree) => tree.sessionId === sessionId));
              const tree = previous
                ? other.find((tree) => tree.sessionId === previous)
                : other.sort((a, b) => b.createdAt - a.createdAt)[0];
              if (!tree) throw Error("没有其他受管工作树");
              if (tree.sessionId) return openLinkedSession(tree.sessionId);
              if (s) void patchSession(s.id, { cwd: tree.path });
            })
            .catch(reportError);
          return;
      }
      if (!s) return;
      switch (action) {
        case "stashMessage":
          if (tab === "chat" && !stashDisabled) toggleStash(s.id);
          return;
        case "favoriteThread":
          void patchSessionRef.current(s.id, { favorite: !s.favorite });
          return;
        case "copyThreadRef":
          void navigator.clipboard.writeText("videcy://session/" + s.id).catch(reportError);
          return;
        case "regenerateTitle":
          if (!locked)
            void post("/api/sessions/" + s.id + "/title", {})
              .then(() => refreshSessions())
              .catch(reportError);
          return;
        case "previousTurn":
        case "nextTurn": {
          const turns = messages.filter((m) => m.role === "user");
          const i = turns.findIndex((m) => m.id === turnCursor.current);
          const target =
            turns[
              i < 0 ? (action === "previousTurn" ? turns.length - 1 : 0) : i + (action === "previousTurn" ? -1 : 1)
            ];
          if (target) {
            turnCursor.current = target.id;
            document.getElementById("msg-" + target.id)?.scrollIntoView({ block: "start" });
          }
          return;
        }
        case "archiveThread":
        case "archiveAndNext": {
          const next = neighbor(1);
          void patchSession(s.id, { archived: true }, () => {
            if (action === "archiveAndNext" && next && next !== s.id) selectSession(next);
          });
          return;
        }
        case "deleteThread":
          if (!rowBusy(s.id)) requestDeleteSession(s.id);
          return;
        case "retryInterruptedTurn":
          if (lastUser && !locked) void handleSend(lastUser.content, { repeat: lastUser });
          return;
        case "cycleReasoningEffort": {
          const steps = { default: "low", low: "medium", medium: "high", high: null } as const;
          void patchSession(s.id, { reasoningEffort: steps[s.reasoningEffort ?? "default"] });
          return;
        }
        case "openInEditor":
          void post("/api/system/open-editor", { sessionId: s.id }).catch(reportError);
          return;
        case "switchBranch": {
          const {base:path,query,key} = workspace(s,activeHost);
          const signal=remoteReads.current?.signal;
          void api(path + "branches?" + new URLSearchParams(query), {signal})
            .then((r) => r.json())
            .then(({ branches, current }: { branches: string[]; current: string }) => {
              if (signal?.aborted || activeSessionIdRef.current !== s.id) return;
              if (!branches.length) throw Error(s.remoteHostId?"没有远程 Git 分支":"没有本地 Git 分支");
              setQuickItems(
                branches.map((branch) => ({
                  id: "branch:" + branch,
                  label: s.remoteHostId ? branch+" · 只读" : branch,
                  group: "action",
                  active: current === branch,
                  onSelect: async () => {
                    if (s.remoteHostId) return;
                    try {
                      await post(path + "checkout", { sessionId: s.id, cwd: s.cwd, branch });
                      workspaceFilesCacheRef.current.delete(key);
                      setRightPanel({ kind: "artifacts", tab: "changes" });
                    } catch (error) {
                      reportError(error);
                    }
                  },
                })),
              );
              setPaletteOpen(true);
            })
            .catch(error=>{if(!signal?.aborted)reportError(error)});
          return;
        }
      }
    }
    document.addEventListener("keydown", shortcut, true);
    return () => document.removeEventListener("keydown", shortcut, true);
  });

  async function exportSession(sessionId: string, format: "md" | "json") {
    setExporting(true);
    setChatError(null);
    const epoch = chatErrorEpochRef.current;
    try {
      const query = format === "json" ? "?format=json" : "";
      const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/export${query}`);
      const encoded = res.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      if (!encoded) throw new Error("导出响应缺少附件文件名");
      const link = document.createElement("a");
      link.setAttribute("download", decodeURIComponent(encoded));
      const mime = format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8";
      const blob = new Blob([await res.text()], { type: mime });
      const url = URL.createObjectURL(blob);
      try {
        link.href = url;
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch (error) {
      if (activeSessionIdRef.current === sessionId && epoch === chatErrorEpochRef.current) reportError(error);
    } finally {
      setExporting(false);
    }
  }

  async function importSessionJson(file: File) {
    if (file.size > 5 * 1024 * 1024) {
      reportError("导入文件过大（最大 5 MB）");
      return;
    }
    setImporting(true);
    setChatError(null);
    try {
      const text = await file.text();
      const res = await api("/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      const data = (await res.json()) as SessionImportResult;
      if (!mountedRef.current) return;
      setTab("chat");
      if (data.session.archivedAt !== undefined) {
        ++sessionsReqIdRef.current;
        const nextFilters = { ...defaultFilters, archivedFilter: "archived" as const };
        sessionPath.current = "/api/sessions?archived=archived";
        setFilters(nextFilters);
        setEdit(null);
        setSessions([data.session]);
        selectSession(data.session.id);
        await refreshSessions();
      } else {
        await openCreatedSession(data.session);
      }
      if (data.cwdFallback) {
        setCommandOutput(`已导入会话「${data.session.title}」（原工作目录在当前机器不可用，已回退到：\`${data.session.cwd}\`）`);
      }
    } catch (error) {
      reportError(error);
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  }

  const searchMessages = useCallback(async (q: string, signal: AbortSignal): Promise<SessionSearchHit[]> => {
    const res = await authFetch(`/api/sessions/search?q=${encodeURIComponent(q)}&limit=20`, { signal });
    if (!res.ok) return [];
    const data = (await res.json()) as { hits?: SessionSearchHit[] };
    return Array.isArray(data.hits) ? data.hits : [];
  }, []);

  const selectSearchHit = useCallback(async (hit: Pick<SessionSearchHit,"sessionId"|"archivedAt">) => {
    if (sessionBusy) return;
    if (sessions.some(s => s.id === hit.sessionId)) {
      selectSession(hit.sessionId);
      return;
    }
    const nextFilters = {
      searchQuery: "",
      archivedFilter: (hit.archivedAt ? "archived" : "active") as "active" | "archived",
      groupFilter: "",
      favoriteOnly: false,
    };
    const params = new URLSearchParams();
    if (nextFilters.archivedFilter !== "active") params.set("archived", nextFilters.archivedFilter);
    sessionPath.current = "/api/sessions" + (params.size ? "?" + params : "");
    setFilters(nextFilters);
    setEdit(null);
    selectSession(hit.sessionId);
    await refreshSessions();
  }, [sessionBusy, sessions, selectSession, refreshSessions]);

  async function openLinkedSession(id: string) {
    if (sessions.some(s=>s.id===id)) return selectSession(id);
    try {
      const {sessions:all}: {sessions:SessionRecord[]} = await (await api("/api/sessions?archived=all")).json();
      const linked = all.find(s=>s.id===id);
      if (!linked) throw new Error("关联会话已删除");
      await selectSearchHit({sessionId:id, archivedAt:linked.archivedAt});
    } catch (error) {
      reportError(error);
    }
  }

  function bindingLabel(id:typeof KeybindingRegistry[number][0]) {
    const key=settings?.keybindings?.overrides[id] ?? KeybindingRegistry.find(row=>row[0]===id)![1];
    return display(key);
  }
  function shortcutTitle(label:string,id:typeof KeybindingRegistry[number][0]){
    const key=bindingLabel(id);
    return key ? label+" ("+key+")" : label;
  }
  const currentModel = preset?.model || activeSession?.model || selectedBackend?.defaultModel;
  const paletteItems: CommandPaletteItem[] = paletteOpen ? [
    {id:"action:new",group:"action",label:"新建会话",keywords:"new session",disabled:sessionBusy,
      onSelect:() => createSession()},
    {id:"action:chat",group:"action",label:"切换到工作台",keywords:"Workbench",active:tab === "chat",
      onSelect:() => setTab("chat")},
    {id:"action:plugins",group:"action",label:"切换到 Plugin Studio",keywords:"插件",active:tab === "plugins",
      onSelect:() => setTab("plugins")},
    {id:"action:inspector",group:"action",label:"开关上下文检查器",keywords:"Inspector",badge:bindingLabel("toggleInspector"),
      disabled:!activeSession,onSelect:toggleInspector},
    {id:"action:sidechat",group:"action",label:"侧边问答 (Side Chat)",keywords:"sidechat",badge:bindingLabel("toggleSideChat"),
      disabled:!activeSession,onSelect:toggleSideChat},
    {id:"action:artifacts",group:"action",label:"开关工作区文件侧边栏",keywords:"artifacts files changes diff terminal preview",badge:bindingLabel("toggleWorkspacePanel"),
      disabled:!activeSession,onSelect:toggleArtifacts},
    {id:"action:sidebar",group:"action",label:sidebarCollapsed ? "展开左侧栏" : "折叠左侧栏",keywords:"sidebar toggle",badge:bindingLabel("toggleSidebar"),
      onSelect:toggleSidebar},
    {id:"action:branch-tree",group:"action",label:"分支树",keywords:"branch tree",disabled:!activeSession || sessionBusy,
      onSelect:()=>openBranchTree()},
    ...(branch ? [{id:"action:merge-back",group:"action" as const,label:"合流到父分支",keywords:"merge back",
      disabled:composerDisabled,onSelect:()=>openBranchTree("merge")}] : []),
    {id:"action:board",group:"action",label:"任务看板 (Board)",keywords:"kanban board cards tasks dispatch 看板",badge:bindingLabel("toggleBoard"),onSelect:openBoard},
    {id:"action:settings",group:"action",label:"设置中心",keywords:"settings preferences providers prompts secrets memory hooks 记忆 钩子 keybindings",badge:bindingLabel("openSettings"),
      onSelect:() => setDialog("settings")},
    {id:"action:theme",group:"action",label:isDark ? "切换到亮色主题" : "切换到暗色主题",keywords:"theme light dark appearance",badge:bindingLabel("cycleTheme"),
      onSelect:toggleTheme},
    {id:"action:pin",group:"action",label:activeSession?.pinnedAt ? "取消置顶当前会话" : "置顶当前会话",keywords:"pin sidebar",
      disabled:!activeSession || rowBusy(activeSession.id),onSelect:() => { if (activeSession) return patchSession(activeSession.id, { pinned: !activeSession.pinnedAt }); }},
    {id:"action:favorite",group:"action",label:activeSession?.favorite ? "取消收藏当前会话" : "收藏当前会话",keywords:"favorite star",badge:bindingLabel("favoriteThread"),
      disabled:!activeSession || rowBusy(activeSession.id),onSelect:() => { if (activeSession) return patchSession(activeSession.id, { favorite: !activeSession.favorite }); }},
    {id:"action:stash",group:"action",label:stashedPrompt && !prompt ? "恢复暂存草稿" : "暂存当前输入 (Stash)",keywords:"stash draft",badge:bindingLabel("stashMessage"),
      disabled:stashDisabled || (!prompt && !stashedPrompt),onSelect:() => { if (activeSessionId) toggleStash(activeSessionId); }},
    {id:"action:export",group:"action",label:"导出当前会话 Markdown",keywords:"export md",
      disabled:!activeSession || sessionBusy || exporting,onSelect:() => exportSession(activeSession!.id, "md")},
    {id:"action:export-json",group:"action",label:"导出当前会话 JSON",keywords:"export json backup",
      disabled:!activeSession || sessionBusy || exporting,onSelect:() => exportSession(activeSession!.id, "json")},
    {id:"action:import-json",group:"action",label:"导入会话 JSON",keywords:"import json restore",
      disabled:sessionBusy || importing,onSelect:() => importInputRef.current?.click()},
    ...(hostsEnabled ? [{
      id:"action:remote-hosts", group:"action" as const, label:"管理远程主机…", keywords:"ssh remote hosts 云电脑",
      onSelect:() => setDialog("remoteHosts"),
    }] : []),
    ...(hostsEnabled ? remoteHosts : []).map((h): CommandPaletteItem => ({
      id:"remote-host:"+h.id, group:"remote", label:h.name, description:h.defaultCwd, badge:"新建会话",
      keywords:[h.host,h.sshConfigAlias,"ssh remote 云电脑"].join(" "), disabled:sessionBusy,
      onSelect:() => {
        setRemoteSelection({id:h.id});
        return postSession(undefined,undefined,undefined,h.id,h.defaultCwd);
      },
    })),
    ...sessions.map((s): CommandPaletteItem => ({
      id:"session:"+s.id,group:"session",label:s.title,
      description:[s.backendId,s.groupName,remoteHosts.find(h=>h.id===s.remoteHostId)?.name,s.remoteCwd].filter(Boolean).join(" · "),
      keywords:s.remoteHostId ? "ssh remote 远程 云电脑" : undefined,
      badge:runsBySession[s.id]?.running || reading === s.id ? "运行中" : undefined,
      active:s.id === activeSessionId,disabled:sessionBusy,onSelect:() => selectSession(s.id),
    })),
    ...commands.map((c): CommandPaletteItem => ({
      id:"command:"+c.name,group:"command",label:"/"+c.name,description:c.description,
      disabled:!!runningAction,onSelect:() => runAction({label:c.name,command:c.name}),
    })),
    ...sessionBackends.map((b): CommandPaletteItem => ({
      id:"backend:"+b.id,group:"backend",label:b.name,description:b.id,active:b.id === activeSession?.backendId,
      disabled:locked || !activeSession,disabledReason:"运行中不可切换",
      onSelect:() => {
        if (activeSession && b.id !== activeSession.backendId) return patchSession(activeSession.id,{backendId:b.id});
      },
    })),
    ...[...presets.filter(p => !p.backendId || p.backendId === activeSession?.backendId), {id:"",name:"清除预设"}]
      .map((p): CommandPaletteItem => ({
        id:"preset:"+p.id,group:"preset",label:p.name,keywords:p.id,active:p.id === (preset?.id ?? ""),
        disabled:locked || !activeSession,disabledReason:"运行中不可切换",
        onSelect:() => updatePreset(activeSession!.id,p.id),
      })),
  ] : [];

  const hiddenActions = new Set(Object.entries(features).filter(([,visible])=>!visible).map(([name])=>"action:"+name));

  const renderWidgets = (slot: "sidebar" | "header" | "composer") => {
    const items = widgets.filter(w => w.slot === slot);
    if (!items.length) return null;
    return <div className={slot === "sidebar" ? "widget-slot" : slot + "-widgets"}>

      {items.map(({id, title, payload: raw}) => {
        const payload = widgetPayload(raw);
        return <div key={id} className="widget-card">
          <div className="widget-header">
            <span>{title}</span>
            {payload.badge && <span className="badge">{payload.badge}</span>}
          </div>
          {payload.kv && <div className="widget-kv">
            {payload.kv.map(row => <div key={row.label} className="kv-row">
              <span className="kv-k">{row.label}</span>
              <span className="kv-v">{row.value}</span>
            </div>)}
          </div>}
          {payload.markdown && <pre className="widget-md">{payload.markdown}</pre>}
          <WidgetActions actions={payload.actions} onRunAction={runAction} runningAction={runningAction} />
        </div>;
      })}
    </div>;
  };

  return (
    <div className={`layout${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      {drawerOpen && <div className="drawer-backdrop" data-drawer-backdrop aria-hidden="true" onClick={closeDrawers} />}
      <Sidebar collapseTitle={shortcutTitle("折叠侧栏","toggleSidebar")} ui={ui} onWidth={sidebarWidth=>void saveNamespace("ui",{sidebarWidth}).catch(reportError)} sessions={sessions} activeId={activeSessionId} busy={sessionBusy} locked={rowBusy}
        runs={runsBySession} reading={reading} online={kernelLive} hostname={hostname}
        remoteHosts={remoteHosts} selectedRemoteHostId={selectedRemoteHostId} remoteCwdDraft={remoteCwdDraft}
        recentRemoteCwds={selectedHost && collectRecentDirectories(sessions,selectedHost.id,remoteCwdDraft,selectedHost.defaultCwd)}
        setRemoteCwd={cwd=>setRemoteSelection(current=>current && {...current,cwd})}
        selectHost={h=>setRemoteSelection(h && {id:h.id})}
        manageHosts={()=>setDialog("remoteHosts")}
        select={selectSession} create={project=>void createSession(undefined,project)} patch={patchSession}
        pendingDeleteId={pendingDeleteId} onConfirmDelete={handleDeleteSession} onCancelDelete={()=>setPendingDeleteId(null)}
        remove={requestDeleteSession} edit={(s,field)=>setEdit({id:s.id,field,value:s[field]??""})}
        editor={id=>edit?.id===id&&editForm(rowBusy(id))}
        toggle={toggleSidebar} back={navigate(-1)} forward={navigate(1)} widgets={renderWidgets("sidebar")}
        clearSearch={()=>changeFilters({...defaultFilters,archivedFilter})}
        filtered={!!(searchQuery||groupFilter||favoriteOnly)}
        filters={<div className="session-filters">
          <input type="search" className="session-search" aria-label="搜索会话" placeholder="搜索标题、分组或目录"
            value={searchQuery} disabled={sessionBusy} onChange={e => changeFilters({...filters, searchQuery:e.target.value})} />
          {(["active","archived"] as const).map(value => (
            <button key={value} className="btn session-filter-tab" data-filter={value}
              aria-pressed={archivedFilter === value} disabled={sessionBusy}
              onClick={() => changeFilters({...filters, archivedFilter:value, groupFilter:""})}>
              {value === "active" ? "活跃" : "已归档"}
            </button>
          ))}
          <button className="btn session-filter-tab" data-filter="favorite"
            aria-pressed={favoriteOnly} disabled={sessionBusy}
            onClick={() => changeFilters({...filters, favoriteOnly:!favoriteOnly})}>
            ★ 收藏
          </button>
          <select className="session-group-filter" aria-label="按分组筛选" value={groupFilter} disabled={sessionBusy}
            onChange={e => changeFilters({...filters, groupFilter:e.target.value})}>
            <option value="">全部分组</option>
            {groupFilter && !sessionGroups.includes(groupFilter) && <option value={groupFilter}>{groupFilter}</option>}
            {sessionGroups.map(group => <option key={group} value={group}>{group}</option>)}
          </select>
        </div>}
        footer={<>
          <button className="settings-toggle" title={shortcutTitle("设置","openSettings")} aria-expanded={settingsOpen} onClick={()=>{setPaletteOpen(false);setDialog("settings")}}><Icon name="settings"/></button>
          <button title="已归档" aria-pressed={archivedFilter==="archived"} disabled={sessionBusy} onClick={()=>changeFilters({...defaultFilters,archivedFilter:archivedFilter==="active"?"archived":"active"})}><Icon name="archive"/>已归档 {archivedCount}</button>
          {features.board&&<button className="board-toggle" title="看板" aria-expanded={boardOpen} onClick={openBoard}><Icon name="board"/></button>}
          {features.plugins&&<button className="studio-toggle" title={tab==="plugins"?"返回聊天":"插件中心"} aria-pressed={tab==="plugins"} onClick={()=>setTab(tab==="plugins"?"chat":"plugins")}><Icon name={tab==="plugins"?"message-count":"plugin"}/></button>}
          <button className="theme-toggle" data-theme={resolvedTheme} title="切换主题" onClick={toggleTheme}><Icon name={isDark?"sun":"moon"}/></button>
        </>}/>
      <div className="workbench">
        <main className="main">
        <TopBar remoteHostName={activeHost?.name} remoteHostStatus={activeHost?.status} features={features} lang={lang} session={activeSession} count={messages.length} locked={locked} collapsed={sidebarCollapsed}
          toggleSidebar={toggleSidebar} panel={rightPanel} setPanel={panel=>{setTab("chat");setRightPanel(panel)}}
          patch={patch=>activeSession&&void patchSession(activeSession.id,patch)} reportError={reportError}
          branchBadge={childBranchCount > 0 && <button className="btn btn-ghost branch-count-pill" data-action="open-branch-tree"
            title="分支树" disabled={sessionBusy} onClick={()=>openBranchTree()}><Icon name="branch"/>{childBranchCount} 个分支</button>}
          extras={<>
            {features.inspector&&<button className="inspector-toggle" aria-expanded={inspectorOpen} disabled={!activeSession} onClick={toggleInspector}>上下文检查器</button>}
            <button className="command-palette-trigger" aria-haspopup="dialog" aria-expanded={paletteOpen} onClick={()=>setPaletteOpen(open=>!open)}>命令面板 {bindingLabel("commandPalette")}</button>
            {activeSession&&<>
                    <button data-action="open-branch-tree" disabled={sessionBusy} onClick={()=>openBranchTree()}>分支树</button>
                    <button className="btn workspace-export-btn" data-action="export-md" disabled={sessionBusy || exporting}
                      onClick={() => void exportSession(activeSession.id, "md")}>导出 MD</button>
                    <button className="btn workspace-export-btn" data-action="export-json" disabled={sessionBusy || exporting}
                      onClick={() => void exportSession(activeSession.id, "json")}>导出 JSON</button>
                    <button className="btn workspace-export-btn" data-action="import-json" disabled={sessionBusy || importing}
                      onClick={() => importInputRef.current?.click()}>导入 JSON</button>
            </>}
                  {voice.inputEnabled&&<button className="btn" data-action="voice-input" aria-pressed={listening}
                    disabled={!canListen || stashDisabled} onClick={toggleListening}
                    title={!canListen ? "当前浏览器不支持语音输入 (Web Speech API)" : "麦克风听写"}>
                    {listening ? "停止听写" : "听写"}
                  </button>}
                  {activeSessionId && (prompt.trim() || stashedPrompt) && (
                    <button className="btn stash-btn" type="button" title={shortcutTitle("暂存或恢复草稿","stashMessage")} disabled={stashDisabled}
                      onClick={() => toggleStash(activeSessionId)}>
                      {stashedPrompt && !prompt.trim() ? "恢复暂存" : "暂存"}
                    </button>
                  )}
          </>}
          actions={<>
            {renderWidgets("header")}
            {activeSession && <WorkersBar backends={backends ?? []} key={activeSession.id} session={activeSession} runs={runsBySession} revision={workerRevision}
              onSelect={openLinkedSession} onCreated={()=>{void refreshRuns(); void refreshSessions();}} />}
              {commands.length > 0 && (
                <div className="quick-cmds">
                  {commands.map((c) => (
                    <button key={c.name} className="cmd-pill" disabled={composerDisabled} onClick={() => activeSession && updateDraft(activeSession.id, `/${c.name} `)}>
                      /{c.name}
                    </button>
                  ))}
                </div>
              )}
          </>}/>

        {recap && settings?.general.recapOnReturn && <div className="command-output-bar" role="status">
          <div style={{whiteSpace:"pre-wrap"}}>进展回顾 · {recap}</div>
          <button className="icon-btn" aria-label="关闭回顾" onClick={()=>setRecap(null)}>×</button>
        </div>}
        {commandOutput !== null && <div className="command-output-bar" role="status">
          <div><Markdown infographicEnabled={settings?.chat.infographicEnabled} wordWrap={ui.wordWrap} showLineNumbers={ui.showLineNumbers} singleDollarMath={settings?.chat.singleDollarMath} enabled={settings?.chat.enableMarkdown} text={commandOutput} /></div>
          <button className="icon-btn" aria-label="关闭命令输出" onClick={() => setCommandOutput(null)}>×</button>
        </div>}
        {replayError && (
          <div className="chat-error" role="alert">
            {replayError}
            <button className="btn" onClick={retrySync}>重试续订</button>
          </div>
        )}
        {chatError && (
          <div className="chat-error" role="alert">
            {chatError}
            <button className="icon-btn" aria-label="关闭错误" onClick={() => setChatError(null)}>×</button>
          </div>
        )}

        {tab === "chat" ? (
          <div className="chat-pane">
            {branch && (
              <div className="branch-origin">
                <span>{parentSession ? `分支自「${parentSession.title}」` : parentSession === null ? "原会话已删除" : "原会话待确认"} · 继承 {branch.inheritedCount} 条消息</span>
                <div className="branch-origin-actions">
                  <button className="btn" disabled={!parentSession || sessionBusy} onClick={openParent}>回到原会话</button>
                  <button className="btn btn-ghost" data-action="open-branch-tree" disabled={sessionBusy}
                    onClick={()=>openBranchTree()}><Icon name="branch"/>分支树</button>
                  <button className="btn btn-ghost" data-action="open-merge-back" disabled={composerDisabled}
                    onClick={()=>openBranchTree("merge")}>合流到父分支</button>
                </div>
              </div>
            )}
            <div className="messages" ref={messagesRef}>
              {isLoadingMessages&&<div className="skeleton" aria-label="正在读取历史"/>}
              {!isLoadingMessages && !messagesFailed && messages.length === 0 && !streamingText && (
                <div className="empty-state">
                  <div className="empty-state-title">{activeSession ? "想聊点什么？" : "选择会话或新建聊天"}</div>
                  {activeSession && <div className="empty-state-context">
                    <i className="remote-host-dot" data-status={activeSession.remoteHostId ? activeHost?.status ?? "unknown" : kernelLive ? "online" : "offline"} />
                    <span>{activeSession.remoteHostId ? activeHost?.name ?? "远程" : "本机"}</span>
                    <code title={activeSession.remoteCwd ?? activeSession.cwd}>{activeSession.remoteCwd ?? activeSession.cwd}</code>
                    <span>{[selectedBackend?.name ?? activeSession.backendId, currentModel].filter(Boolean).join(" · ")}</span>
                  </div>}
                  {activeSession && settings?.chat.showSuggestionsOnEmpty && <div className="suggested-prompts">
                    {(activeSession.remoteHostId
                      ? ["梳理远程项目结构","检查远程开发环境","分析最近的构建日志"]
                      : ["介绍这个项目的结构","检查当前改动","帮我制定测试计划"]).map(text=>
                      <button key={text} className="btn" disabled={composerDisabled} onClick={()=>handleInsertPrompt(text)}>{text}</button>)}
                  </div>}
                </div>
              )}

              {messages.map((m, idx) => {
                const summary = isCompactionMessage(m);
                const merge = isBranchMergeMessage(m) ? m.meta : null;
                const prefix = branchDraft?.messageId === m.id ? messages.slice(0, idx + 1) : null;
                return (
                  <div key={m.id} id={"msg-"+m.id} className={`msg msg-${m.role}${summary ? " msg-compaction" : ""}${merge ? " msg-merge-back" : ""}`}>
                    <div className="msg-head">
                      <span className="msg-role">{m.role === "user" ? "你" : m.role === "system" ? "系统" : "助手"}</span>
                      {summary && <span className="msg-meta-badge">上下文摘要</span>}
                      {merge && <>
                        <span className="msg-meta-badge msg-branch-badge">分支合流</span>
                        <span className="msg-backend">{merge.mergedFromBackendId}{merge.mergedFromModel && " · "+merge.mergedFromModel}</span>
                        <button className="btn btn-ghost" data-action="open-merged-source" title={merge.mergedFromTitle}
                          disabled={sessionBusy} onClick={()=>void openLinkedSession(merge.mergedFromSessionId)}>查看源分支</button>
                      </>}
                      {m.backendId && <span className="msg-backend">{m.backendId}</span>}
                      {m.model && <span className="msg-model">{m.model}</span>}
                      {m.meta?.finishReason === "time_limit" || m.meta?.finishReason === "cost_limit" ? (
                        <span className="msg-meta-badge">{m.meta.finishReason === "time_limit" ? "已达时长上限" : "已达费用上限"}</span>
                      ) : m.meta?.finishReason === "aborted" ? (
                        <span className="msg-meta-badge">已中断</span>
                      ) : (m.meta?.error || m.meta?.finishReason === "error") ? (
                        <span className="msg-meta-badge">错误</span>
                      ) : null}
                      {m.role === "assistant" && <MessageMetrics showTokenUsage={settings?.chat.showTokenUsage} durationMs={m.meta?.durationMs} usage={m.meta?.usage} />}
                    </div>
                    {m.role === "assistant" && <MessageTrace showEditDiffPreview={ui.showEditDiffPreview} autoCollapseReasoning={settings?.chat.autoCollapseReasoning} toolCardDefaultExpand={settings?.ui.toolCardDefaultExpand} thinking={m.meta?.thinking} toolCalls={m.meta?.toolCalls} />}
                    <div className="msg-body">{m.role !== "user" ? <Markdown infographicEnabled={settings?.chat.infographicEnabled} wordWrap={ui.wordWrap} showLineNumbers={ui.showLineNumbers} singleDollarMath={settings?.chat.singleDollarMath} enabled={settings?.chat.enableMarkdown} text={m.content} /> : m.content}</div>
                    {!!m.meta?.attachments?.length && (
                      <div className="msg-attachments">
                        {m.meta.attachments.map((image,index) => (
                          <button key={index} data-action="preview-image" title={image.name} onClick={() => setDialog(image)}>
                            <img src={image.dataUrl} alt={image.name} loading="lazy" />
                          </button>
                        ))}
                      </div>
                    )}
                    {activeSession && isCompletedReply(m) && (
                      <div className="msg-actions">
                        <button className="btn" disabled={composerDisabled || locked}
                          onClick={() => setBranchDraft({ messageId: m.id, backendId: activeSession.backendId })}>
                          从这里分支
                        </button>
                        <button className="btn" data-action="speak-message" disabled={voice.ttsProvider==="browser"&&!speech}
                          title={!speech ? "当前浏览器不支持语音朗读 (Speech Synthesis)" : undefined}
                          onClick={() => speak(m)}>{speakingMessageId === m.id ? "停止朗读" : "朗读"}</button>
                        {branch && idx >= branch.inheritedCount && (
                          <button className="btn" disabled={!parentSession || sessionBusy} onClick={() => bringBack(m)}>
                            带回原会话
                          </button>
                        )}
                      </div>
                    )}
                    {prefix && branchDraft && (
                      <div className="branch-panel">
                        <label htmlFor="branch-backend">目标订阅</label>
                        <select id="branch-backend" value={branchDraft.backendId} disabled={locked}
                          onChange={e => setBranchDraft({ messageId: m.id, backendId: e.target.value })}>
                          {sessionBackends.map(b => <option key={b.id} value={b.id}>{b.name} · {b.id}</option>)}
                        </select>
                        <span>复制 {prefix.length} 条消息 · 下一轮历史 {contextHistory(branchDraft.backendId, prefix).length} / {prefix.length}</span>
                        <button className="btn btn-primary btn-curtain" disabled={locked} onClick={() => void createBranch()}>
                          创建分支
                        </button>
                        <button className="btn btn-ghost" disabled={locked} onClick={() => setBranchDraft(null)}>取消</button>
                      </div>
                    )}
                  </div>
                );
              })}

              {(streamingText || streamingThinking || streamingTools.length > 0 || isActiveRunning || (activeSessionId && sending.has(activeSessionId))) && (
                <div className="msg msg-assistant msg-streaming">
                  <div className="msg-head">
                    <span className="msg-role">助手</span>
                    {streamingSource && <span className="msg-backend">{streamingSource.backendId}</span>}
                    {streamingSource?.model && <span className="msg-model">{streamingSource.model}</span>}
                    <MessageMetrics showTokenUsage={settings?.chat.showTokenUsage} usage={streamingUsage} />
                    {statusLine && <span className="msg-status">{statusLine}</span>}
                  </div>
                  <MessageTrace showEditDiffPreview={ui.showEditDiffPreview} autoCollapseReasoning={settings?.chat.autoCollapseReasoning} toolCardDefaultExpand={settings?.ui.toolCardDefaultExpand} streaming hasOutputText={!!streamingText} thinking={streamingThinking} toolCalls={streamingTools} />
                  <div className="msg-body">{streamingText?<Markdown infographicEnabled={settings?.chat.infographicEnabled} wordWrap={ui.wordWrap} showLineNumbers={ui.showLineNumbers} singleDollarMath={settings?.chat.singleDollarMath} enabled={settings?.chat.enableMarkdown} text={streamingText}/>:<div className="skeleton"/>}</div>
                </div>
              )}

            </div>

            <div className="composer-wrap">
              {showBottom&&<button className="btn btn-ghost" data-action="scroll-to-bottom" onClick={()=>scrollBottom(true)}><Icon name="down"/>回到底部</button>}
              {messagesFailed && activeSession && <div className="history-retry">历史加载失败，发送已暂停
                <button className="btn" disabled={sessionBusy} onClick={()=>{setChatError(null);void loadMessages(activeSession.id)}}>重试</button>
              </div>}
              {!!queue?.length && (
                <div className="queue-bar">
                  {queue.map(item => (
                    <div className="queue-item" key={item.id}>
                      <span title={item.prompt}>{item.attachments?.length ? "图片 × "+item.attachments.length+" " : ""}{item.prompt}</span>
                      <button className="icon-btn" aria-label={`移出队列 ${item.prompt}`}
                        onClick={() => void changeRun(item.sessionId, item.id)}>×</button>
                    </div>
                  ))}
                </div>
              )}
              {renderWidgets("composer")}
              {promptPopoverState && promptMatches.length > 0 && (
                <div className="prompt-popover" role="listbox" aria-label="Prompt 模板补全">
                  {promptMatches.map((p, i) => (
                    <button key={p.id} type="button" role="option" aria-selected={i === promptPopoverIndex}
                      className={i === promptPopoverIndex ? "mention-item active" : "mention-item"}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => handleInsertPrompt(p.content, promptPopoverState)}>
                      <strong>/{p.name}</strong> {p.title} {p.description && <small>{p.description}</small>}
                    </button>
                  ))}
                </div>
              )}
              {mentionState && (mentionMatches.length > 0 || mentionLoading || mentionError) && (
                <div className="mention-popover" role="listbox" aria-label="工作区文件补全">
                  {mentionLoading && <div className="mention-status" role="status">正在通过 SSH 读取文件列表…</div>}
                  {mentionError && <div className="mention-status" role="alert">SSH 读取失败 · {mentionError}</div>}
                  {mentionMatches.map((filePath, idx) => (
                    <button
                      key={filePath}
                      type="button"
                      role="option"
                      aria-selected={idx === mentionIndex}
                      className={`mention-item${idx === mentionIndex ? " active" : ""}`}
                      data-mention-path={filePath}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionSelection(filePath);
                      }}
                      onClick={() => applyMentionSelection(filePath)}
                    >
                      @{filePath}
                    </button>
                  ))}
                </div>
              )}
              {interim && <div className="voice-interim" aria-live="polite">{interim}</div>}
              {approvals.filter(a=>a.sessionId===activeSessionId || a.sessionId==="sidechat:"+activeSessionId).map(a=>{
                const acpOptions = a.kind === "acp" && a.options?.length ? a.options : null;
                const allowOnce = acpOptions?.find(o=>o.kind==="allow_once");
                const allowAlways = acpOptions?.find(o=>o.kind==="allow_always");
                const rejectOpt = acpOptions?.find(o=>o.kind==="reject_once") ?? acpOptions?.find(o=>o.kind==="reject_always");
                return (
                <div data-tool-approval={a.id} key={a.id}>
                  <span><strong>{a.toolName}</strong> {a.inputSummary}</span>
                  {acpOptions ? (
                    <>
                      {allowOnce && <button className="btn" data-action="approve-tool" onClick={()=>void api("/api/approvals/"+a.id,{
                        method:"POST",headers:{"Content-Type":"application/json"},
                        body:JSON.stringify({approved:true,optionId:allowOnce.optionId,decision:"allow_once"}),
                      }).catch(reportError)}>{allowOnce.name || "允许一次"}</button>}
                      {allowAlways && <button className="btn" data-action="approve-tool-always" onClick={()=>void api("/api/approvals/"+a.id,{
                        method:"POST",headers:{"Content-Type":"application/json"},
                        body:JSON.stringify({approved:true,optionId:allowAlways.optionId,decision:"allow_always"}),
                      }).catch(reportError)}>{allowAlways.name || "本会话始终允许"}</button>}
                      <button className="btn" data-action="reject-tool" onClick={()=>void api("/api/approvals/"+a.id,{
                        method:"POST",headers:{"Content-Type":"application/json"},
                        body:JSON.stringify(rejectOpt
                          ? {approved:false,optionId:rejectOpt.optionId,decision:rejectOpt.kind}
                          : {approved:false,cancelled:true}),
                      }).catch(reportError)}>{rejectOpt?.name || "拒绝"}</button>
                    </>
                  ) : [true,false].map(approved=><button key={String(approved)} className="btn"
                    data-action={approved?"approve-tool":"reject-tool"} onClick={()=>void api("/api/approvals/"+a.id,{
                      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({approved}),
                    }).catch(reportError)}>{approved?"批准":"拒绝"}</button>)}
                </div>);
              })}
              {activeSessionId&&selection&&!!settings?.chat.selectionActions?.length&&<div className="selection-action-bar">{settings.chat.selectionActions.map(action=><button key={action.id} className="btn" onMouseDown={e=>e.preventDefault()} onClick={()=>{
                updateDraft(activeSessionId,selectionPrompt(action.prompt,selection,settings.general.translateTargetLanguage,lang));setSelection("");composerRef.current?.focus()
              }}>{action.label}</button>)}</div>}
              {settings?.chat.quickReplySuggestions&&activeSessionId&&suggestions.length>0&&<div className="quick-reply-suggestions">{suggestions.map((value,i)=><button className="btn" key={i} onClick={()=>{updateDraft(activeSessionId,value);setSuggestions([]);composerRef.current?.focus()}}>{value}</button>)}</div>}
              <Composer sendLabel={t(lang,"send")} followUpBehavior={settings?.chat.followUpBehavior} sendShortcut={settings?.chat.sendShortcut} key={activeSessionId} session={activeSession} prompt={prompt} composerRef={composerRef}
                locked={locked} disabled={composerDisabled} sendDisabled={sendDisabled} attachmentDisabled={stashDisabled||readingImages}
                attachments={pending}
                removeAttachment={imageId => setPendingAttachments(prev => ({
                  ...prev, [activeSession!.id]: prev[activeSession!.id].filter(image => image.id !== imageId),
                }))}
                running={isActiveRunning} cancelling={activeRun?.cancelling} remaining={reading ? roundsLeft ?? activeRun?.remainingRounds : activeRun?.remainingRounds}
                update={value=>{updateDraft(activeSession!.id,value);setMentionState(null)}} attachImages={attachImages}
                send={steer=>void handleSend(undefined,{steer})} stop={()=>void changeRun(activeSession!.id)}
                repeat={lastUser?()=>void handleSend(lastUser.content,{repeat:lastUser}):undefined}
                remove={()=>requestDeleteSession(activeSession!.id)} patch={(patch,onSaved)=>void patchSession(activeSession!.id,patch,onSaved)}
                request={api} reportError={reportError}
                directories={collectRecentDirectories(sessions,activeSession?.remoteHostId,activeSession?.remoteCwd ?? activeSession?.cwd,activeHost?.defaultCwd)}
                remoteHostStatus={activeHost?.status} remoteTerminalBusy={remoteTerminalBusy}
                model={currentModel||selectedBackend?.name||activeSession?.backendId||"选择模型"}
                modelPicker={<>
          <div className="backend-picker">
            <label htmlFor="backend-select">后端</label>
            <select
              id="backend-select"
              disabled={locked || !activeSession}
              value={activeSession?.backendId ?? "local:harness"}
              onChange={e => activeSession && void patchSession(activeSession.id, {backendId:e.target.value})}
            >
              {backendMissing && (
                <option value={activeSession.backendId} disabled>✗ {activeSession.backendId} (已卸载)</option>
              )}
              {sharedBackends.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.available ? "● " : "○ "}
                  {b.name} [{b.kind}]
                </option>
              ))}
              {remoteBackends.length > 0 && <optgroup label="远程主机 Agent">
                {remoteBackends.map(b=><option key={b.id} value={b.id} disabled={!b.available}>{b.name}</option>)}
              </optgroup>}
            </select>
          </div>

          <div className="preset-picker">
            <label htmlFor="preset-select">Agent</label>
            <select id="preset-select" value={preset?.id ?? ""} disabled={locked || !activeSession}
              onChange={e => activeSessionId && updatePreset(activeSessionId, e.target.value)}>
              <option value="">无预设</option>
              {presets.map(p => {
                const incompatible = !!p.backendId && p.backendId !== activeSession?.backendId;
                return (
                  <option key={p.id} value={p.id} disabled={incompatible}>
                    {p.name}{incompatible && ` [仅限 ${p.backendId}]`}
                  </option>
                );
              })}
            </select>
          </div>

                  <form key={activeSession?.backendId+":"+activeSession?.model} onSubmit={e=>{
                    e.preventDefault();
                    const model=new FormData(e.currentTarget).get("model") as string;
                    void patchSession(activeSession!.id,{model:model.trim()});
                  }}>
                    <datalist id="enabled-models">{backends?.find(b=>b.id===activeSession?.backendId)?.models?.map(id=><option key={id} value={id}/>)}</datalist>
                    <input name="model" list="enabled-models" aria-label="覆盖模型" placeholder="模型名称，留空使用默认" defaultValue={activeSession?.model} disabled={locked}/>
                    <button disabled={locked}>应用</button>
                  </form>
                  <small data-context-count>{isLoadingMessages?"读取历史中":messagesFailed?"历史加载失败":activeSession&&"下一轮历史 "+contextHistory(activeSession.backendId,messages).length+" / "+messages.length}</small>
                </>}
                  onChange={(e) => {
                    if (!activeSession) return;
                    const nextVal = e.target.value;
                    updateDraft(activeSession.id, nextVal);
                    const caret = typeof e.target.selectionStart === "number" ? e.target.selectionStart : nextVal.length;
                    const slash = /(?:^|\s)\/([^\s/]*)$/.exec(nextVal.slice(0, caret));
                    setPromptPopoverState(slash ? {
                      start: caret - slash[1].length - 1, end: caret, query: slash[1].toLowerCase(),
                    } : null);
                    setPromptPopoverIndex(0);
                    syncMentionState(nextVal, caret);
                  }}
                complete={e=>{
                    if (promptPopoverState && promptMatches.length) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const delta = e.key === "ArrowDown" ? 1 : -1;
                        setPromptPopoverIndex(i => (i + delta + promptMatches.length) % promptMatches.length);
                        return true;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setPromptPopoverState(null);
                        return true;
                      }
                      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                        e.preventDefault();
                        handleInsertPrompt(promptMatches[promptPopoverIndex % promptMatches.length].content, promptPopoverState);
                        return true;
                      }
                    }
                    if (mentionState && (mentionMatches.length || mentionLoading || mentionError) && e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      syncMentionState(prompt, null);
                      return true;
                    }
                    if (mentionState && mentionMatches.length > 0) {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setMentionIndex((i) => (i + 1) % mentionMatches.length);
                        return true;
                      }
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
                        return true;
                      }
                      if (e.key === "Enter" || e.key === "Tab") {
                        e.preventDefault();
                        applyMentionSelection(mentionMatches[mentionIndex] ?? mentionMatches[0]!);
                        return true;
                      }
                    }
                    return false;
                }}
              />
            </div>
          </div>
        ) : (
          <LazyPanelBoundary variant="pane" label="正在加载插件中心…" onRetry={LazyPluginStudio.reset}
            onClose={() => setTab("chat")}>
            <LazyPluginStudio.Component draftRef={studioDraftRef} plugins={plugins} pluginFiles={pluginFiles} commands={commands}
              pluginHooks={pluginHooks} appVersion={pluginAppVersion} onOpenSettings={setDialog}
              pluginRoutes={pluginRoutes} pluginTools={pluginTools} pluginWidgets={pluginWidgets}
              presets={presets} configs={configs} refreshMetadata={refreshMetadata} request={api} />
          </LazyPanelBoundary>
        )}
        </main>
        {tab === "chat" && <>
          {rightPanel==="outline"&&<OutlinePanel messages={messages} close={()=>setRightPanel("none")}/>}
          {sideChatOpen && activeSession && (
            <LazyPanelBoundary variant="panel" label="正在加载侧聊…" onRetry={LazySideChatPanel.reset}
              onClose={() => setRightPanel("none")}>
              <LazySideChatPanel.Component key={activeSession.id} session={activeSession}
                backends={sharedBackends} turns={sideChatsBySession[activeSession.id] ?? []}
                onTurnsChange={turns => setSideChats(prev => ({ ...prev, [activeSession.id]: turns }))}
                composerDisabled={composerDisabled} onBringBack={bringBackSideChat} onClose={() => setRightPanel("none")} />
            </LazyPanelBoundary>
          )}
          {inspectId && <InspectorPanel onClose={isDrawerViewport ? closeDrawers : undefined} data={inspection?.context.sessionId === inspectId ? inspection : null}
            onRunAction={runAction} runningAction={runningAction}
            isRunning={isActiveRunning} compacting={!!compactingId} onCompact={() => void handleCompact()}
            compactNotice={compactNotice?.id === inspectId ? compactNotice.text : null}
            inspectorError={inspectorError} widgets={widgets.filter(w => w.slot === "inspector")} />}
          {artifactsOpen && activeSession && (
            <LazyPanelBoundary variant="panel" label="正在加载工作区…" onRetry={LazyArtifactPanel.reset}
              onClose={() => setRightPanel("none")}>
              <LazyArtifactPanel.Component maximized={maximized}
                request={panelRequest?.workspaceKey===workspaceKey ? panelRequest : undefined}
                onRequestConsumed={()=>setPanelRequest(current=>current===panelRequest?undefined:current)}
                ui={ui} activeTab={rightPanel.tab} onTabChange={tab=>setRightPanel({kind:"artifacts",tab})}
                key={workspaceKey}
                remoteHostId={activeSession.remoteHostId} remoteCwd={activeSession.remoteCwd} remoteHostName={activeHost?.name} remoteHostStatus={activeHost?.status}
                platform={platform} system={settings?.system} sessionLocked={locked}
                changingRemoteCwd={changingRemoteCwd === activeSession.id}
                terminalRefresh={terminalRefresh} remoteSubmitting={remoteSubmitting} onRemoteSubmittingChange={setRemoteSubmitting}
                remoteTerminalBusy={remoteTerminalBusy} onRemoteTerminalBusyChange={setRemoteTerminalBusy}
                onChangeRemoteCwd={nextCwd => void patchSession(activeSession.id, {remoteCwd:nextCwd})}
                onManageRemoteHosts={() => setDialog("remoteHosts")}
                sessionId={activeSession.id}
                cwd={activeSession.cwd}
                pluginVersion={pluginVersion}
                onMentionFile={handleInsertFileMention}
                onRefresh={() => {
                  workspaceFilesCacheRef.current.delete(workspace(activeSession,activeHost).key);
                  syncMentionState(prompt, mentionState?.end ?? null);
                }}
                onClose={() => setRightPanel("none")}
              />
            </LazyPanelBoundary>
          )}
        </>}
      </div>
      <input
        ref={importInputRef}
        type="file"
        accept="application/json,.json"
        data-action="import-json-input"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importSessionJson(file);
        }}
      />
      {lightboxImage && (
        <div className="lightbox-backdrop" onClick={() => setDialog(null)}>
          <div className="lightbox-dialog" role="dialog" aria-modal="true" aria-label={lightboxImage.name}
            onKeyDown={e => {
              if (e.key !== "Tab") return;
              e.preventDefault();
              lightboxCloseRef.current?.focus();
            }}
            onClick={e => e.stopPropagation()}>
            <img src={lightboxImage.dataUrl} alt={lightboxImage.name} />
            <button ref={lightboxCloseRef} className="btn" data-action="close-lightbox" onClick={() => setDialog(null)}>关闭</button>
          </div>
        </div>
      )}
      {branchTreeOpen && activeSession && (
        <LazyPanelBoundary variant="modal" backdropClass="branch-tree-backdrop" label="正在加载分支树…"
          onClose={()=>setBranchTreeOpen(false)} onRetry={LazyBranchTreeModal.reset}>
          <LazyBranchTreeModal.Component key={branchTreeRevision} initialMode={branchTreeMode} escapeHandlerRef={branchTreeEscapeRef}
            activeSession={activeSession} backends={backends ?? []} api={api}
            isRunning={id=>!!runsBySession[id]?.running || sending.has(id) || reading===id}
            onClose={()=>setBranchTreeOpen(false)} onSelectSession={openLinkedSession}
            onMerged={({parentSession}, jump)=>{
              setBranchTreeOpen(false);
              void refreshSessions();
              if (jump) void openLinkedSession(parentSession.id);
            }}/>
        </LazyPanelBoundary>
      )}
      {boardOpen && (
        <LazyPanelBoundary variant="modal" backdropClass="board-backdrop" label="正在加载任务看板…"
          onClose={() => setBoardOpen(false)} onRetry={LazyBoardModal.reset}>
          <LazyBoardModal.Component open={boardOpen} escapeHandlerRef={boardEscapeRef} revision={boardRevision} onWrite={writeBoard} activeSession={activeSession} activeWorkspace={activeSession?.cwd}
            backends={backends ?? []} runsBySession={runsBySession} onClose={()=>setBoardOpen(false)}
            onOpenSession={openCreatedSession} onSelectSessionById={openLinkedSession} />
        </LazyPanelBoundary>
      )}
      <SettingsModal onRemoteHostsChanged={onRemoteHostsChanged} plugins={plugins} refreshPlugins={refreshMetadata} key={initialTab} initialTab={initialTab} refreshGroups={()=>void refreshSessions()} onJump={id=>{setDialog(null);setTab("chat");void openLinkedSession(id)}} onOpenPlugins={()=>{setDialog(null);setTab("plugins")}} activeSessionId={activeSessionId} activeWorkspace={activeSession?.cwd} open={settingsOpen && !paletteOpen} settings={settings} backends={backends ?? []}
        activeSessionReady={!composerDisabled} onClose={() => setDialog(null)}
        loadError={settingsLoadError} onRetry={loadSettings} savingProviders={savingProviders}
        resourceVersions={resourceVersions} onResourceWrite={saveResource}
        escapeHandlerRef={settingsEscapeRef} onNamespaceChange={saveNamespace} onResetSettings={resetSettings} onSectionChange={saveSection} onInsertPrompt={handleInsertPrompt} />
      <CommandPalette
        open={paletteOpen}
        items={quickItems??paletteItems.filter(item=>!hiddenActions.has(item.id))}
        onClose={() => setPaletteOpen(false)}
        onSearchMessages={quickItems?undefined:searchMessages}
        onSelectSearchHit={selectSearchHit}
        activeSessionId={activeSessionId}
        sessionBusy={sessionBusy}
      />
    </div>
  );
}
