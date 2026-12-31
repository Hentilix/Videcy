import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SystemSettings } from "../core/types";
import { validateRemoteCwd } from "../core/context";
import { Icon } from "./icons";
import { CodeBlock } from "./Markdown";

export interface ArtifactTreeEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: ArtifactTreeEntry[];
}

interface TreeResponse {
  cwd: string;
  entries: ArtifactTreeEntry[];
  totalFiles: number;
  truncated: boolean;
}

interface FileResponse {
  cwd: string;
  path: string;
  size: number;
  isBinary: boolean;
  truncated: boolean;
  content: string;
}

interface GitFileChange {
  path: string;
  previousPath?: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

interface ChangesResponse {
  cwd: string;
  isGitRepo: boolean;
  branch: string | null;
  files: GitFileChange[];
  diff: string;
  truncated: boolean;
  filesTruncated: boolean;
}

interface RunnerRunSummary {
  runId: string;
  sessionId?: string;
  cwd: string;
  command: string;
  status: "running" | "exited" | "stopped" | "timed_out" | "error";
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  timeoutMs: number;
  previewUrls: string[];
  truncated: boolean;
}

type RunnerStreamEvent =
  | { type: "start"; runId: string; command: string; cwd: string; startedAt: number }
  | { type: "stdout"; text: string; ts: number }
  | { type: "stderr"; text: string; ts: number }
  | { type: "preview_url"; url: string; ts: number }
  | {
      type: "exit";
      runId: string;
      status: "exited" | "stopped" | "timed_out" | "error";
      exitCode: number | null;
      durationMs: number;
      previewUrls: string[];
    };

export function validatePreviewUrl(
  raw: string,
  currentOrigin?: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "请输入本地预览地址（仅支持 http://localhost 或 http://127.0.0.1）" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL 格式无效，仅允许 http://localhost 或 http://127.0.0.1" };
  }
  if (parsed.protocol !== "http:") {
    return {
      ok: false,
      error: `安全策略拒绝协议 "${parsed.protocol}"，仅允许 http://localhost 或 http://127.0.0.1`,
    };
  }
  if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return {
      ok: false,
      error: `安全策略拒绝主机 "${parsed.hostname}"，仅允许 localhost 或 127.0.0.1`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "安全策略拒绝包含凭据的 URL" };
  }
  const effectiveOrigin =
    currentOrigin ??
    (typeof window !== "undefined" && window.location ? window.location.origin : undefined);
  if (effectiveOrigin && effectiveOrigin !== "null" && parsed.origin === effectiveOrigin) {
    return {
      ok: false,
      error: "安全策略拒绝预览应用自身同源地址，避免递归自嵌或沙箱逃逸",
    };
  }
  return { ok: true, url: parsed.toString() };
}

const MAX_TERM_OUTPUT_CHARS = 128_000;
const QUICK_COMMANDS = ["bun test", "bun run typecheck", "bun run build"] as const;

function isRelativeDir(path: string) {
  return validateRemoteCwd(path) && !/^(?:\/|[a-z]:\/)/i.test(path);
}

export function shellCdPrefix(relPath: string, local?: { platform?: string; system?: SystemSettings }): string | null {
  if (!isRelativeDir(relPath)) return null;
  if (local) {
    const { platform, system } = local;
    if (!platform || !system) return null;
    // Match resolveShellCommand: an explicit interpreter takes precedence over the platform default.
    if (system.terminalShell) {
      if (!/(^|[\\/])(sh|bash|dash|ksh|zsh)(\.exe)?$/i.test(system.terminalShell)) return null;
    } else if (platform === "win32" && system.windowsShell !== "gitbash") return null;
  }
  // A leading ./ avoids CDPATH lookups in the local shell and option parsing for "-..." names.
  const path = local || relPath.startsWith("-") ? "./" + relPath : relPath;
  return "cd '" + path.replace(/'/g, "'\\''") + "' && ";
}

export function joinRemoteSubdir(baseCwd: string, relDir: string): string | null {
  if (!validateRemoteCwd(baseCwd) || !isRelativeDir(relDir)) return null;
  return baseCwd.replace(/\/+$/, "") + "/" + relDir;
}

export function parentRemoteCwd(cwd: string): string | null {
  if (!validateRemoteCwd(cwd)) return null;
  const path = cwd.replace(/\/+$/, "");
  const end = path.lastIndexOf("/");
  return end < 0 ? null : path.slice(0, end) || "/";
}

export type ArtifactTab = "files" | "changes" | "commit" | "terminal" | "preview";

export interface ArtifactPanelProps {
  maximized:boolean;
  onRequestConsumed: () => void;
  request?:{type:"findFile"|"searchInProject"|"runLastAction"};
  ui:import("../core/types").UiSettings;
  activeTab: ArtifactTab;
  onTabChange: (tab:ArtifactTab)=>void;
  sessionId: string;
  cwd: string;
  platform?: string;
  system?: SystemSettings;
  sessionLocked?: boolean;
  changingRemoteCwd?: boolean;
  terminalRefresh?: number;
  remoteSubmitting?: boolean;
  onRemoteSubmittingChange?: (pending: boolean) => void;
  remoteTerminalBusy?: boolean;
  onRemoteTerminalBusyChange?: (busy: boolean) => void;
  onChangeRemoteCwd?: (cwd: string) => void;
  onManageRemoteHosts?: () => void;
  remoteHostId?: string;
  remoteCwd?: string;
  remoteHostName?: string;
  remoteHostStatus?: import("../core/types").RemoteHostRecord["status"];
  pluginVersion: string;
  onMentionFile: (relPath: string) => void;
  onRefresh?: () => void;
  onClose: () => void;
}

const EXT_LANG: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  mts: "ts",
  js: "js",
  jsx: "jsx",
  mjs: "js",
  json: "json",
  css: "css",
  html: "html",
  md: "markdown",
  py: "python",
  go: "go",
  rs: "rust",
  sh: "bash",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  toml: "toml",
};

function languageForPath(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return "text";
  return EXT_LANG[filePath.slice(dot + 1).toLowerCase()] ?? "text";
}

function formatBytes(size?: number): string {
  if (size === undefined) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

async function readExtError(res: Response, fallback: string): Promise<string> {
  let detail = fallback;
  try {
    const data = await res.json();
    if (typeof data?.error === "string" && data.error) detail = data.error;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return `${detail} (${res.status})`;
}

export function ArtifactPanel({
  ui,maximized,request,onRequestConsumed,activeTab:mode, onTabChange:setMode,
  sessionId,
  cwd,
  remoteHostId, remoteCwd, remoteHostName, remoteHostStatus,
  platform, system, sessionLocked, changingRemoteCwd, terminalRefresh, remoteSubmitting, onRemoteSubmittingChange,
  remoteTerminalBusy, onRemoteTerminalBusyChange, onChangeRemoteCwd, onManageRemoteHosts,
  pluginVersion,
  onMentionFile,
  onRefresh,
  onClose,
}: ArtifactPanelProps) {
  const isRemote = Boolean(remoteHostId);
  const parentCwd = remoteCwd && parentRemoteCwd(remoteCwd);
  const runnerBase = isRemote ? "/api/ext/remote-hosts" : "/api/ext/workspace-runner";
  const runnerListPath = isRemote ? "runs" : "list";
  const artifactBase = isRemote ? "/api/ext/remote-hosts" : "/api/ext/workspace-artifacts";
  const [commitMessage,setCommitMessage] = useState("");
  const [gitBusy,setGitBusy] = useState(false);
  const [gitNotice,setGitNotice] = useState("");
  async function generateMessage() {
    if (isRemote) return;
    setGitBusy(true);
    setGitNotice("");
    try {
      const response = await fetch("/api/ext/workspace-artifacts/commit-message", {
        method: "POST",
        body: JSON.stringify({ sessionId, cwd }),
      });
      if (!response.ok) throw Error(await readExtError(response, "生成失败"));
      setCommitMessage((await response.json()).message);
    } catch (e) {
      setGitNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setGitBusy(false);
    }
  }
  async function writeGit(file?: GitFileChange, unstage = false) {
    if (isRemote) return;
    // For a staged rename with further edits (RM), only the destination still exists in the index.
    const paths = file && file.previousPath && file.status[unstage ? 0 : 1] === "R"
      ? [file.path, file.previousPath] : file && [file.path];
    setGitBusy(true);
    setGitNotice("");
    try {
      const response=await fetch("/api/ext/workspace-artifacts/"+(file?"stage":"commit"),{
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({sessionId,cwd,...(file?{paths,unstage}:{message:commitMessage})})
      });
      if(!response.ok) throw new Error(await readExtError(response,"Git 操作失败"));
      const result=await response.json();
      if(!file){
        setCommitMessage("");
        setGitNotice(
          result.summary +
            (result.pushed ? " · 已推送至 " + result.remote : result.pushError ? " · " + result.pushError : ""),
        );
      }
      setRefreshTick(t=>t+1);
    } catch(error){
      setGitNotice(error instanceof Error?error.message:String(error));
    } finally {setGitBusy(false)}
  }
  const [refreshTick, setRefreshTick] = useState(0);

  // Files state
  const [treeData, setTreeData] = useState<TreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());

  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [pathLabel, setPathLabel] = useState("复制路径");
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const copyId = useRef(0);
  useLayoutEffect(() => {
    setPathLabel("复制路径");
    return () => {
      copyId.current++;
      clearTimeout(copyTimer.current);
    };
  }, [sessionId, cwd, remoteHostId, remoteCwd, selectedFile]);

  async function copyPath(path: string) {
    const id = ++copyId.current;
    clearTimeout(copyTimer.current);
    let label = "已复制";
    try {
      await navigator.clipboard.writeText(path);
    } catch (error) {
      label = "复制失败";
      console.error("Clipboard write failed", error);
    }
    if (id !== copyId.current) return;
    setPathLabel(label);
    copyTimer.current = setTimeout(() => setPathLabel("复制路径"), 2000);
  }

  const [fileData, setFileData] = useState<FileResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  // Changes state
  const [changesData, setChangesData] = useState<ChangesResponse | null>(null);
  const [changesLoading, setChangesLoading] = useState(false);
  const [changesError, setChangesError] = useState<string | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);

  // Terminal state
  const [termCommand, setTermCommand] = useState("");
  const [termRuns, setTermRuns] = useState<RunnerRunSummary[]>([]);
  const visibleTermRuns = [
    ...termRuns.filter(run => run.status === "running"),
    ...termRuns.filter(run => run.status !== "running").slice(0, 6),
  ];
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [termOutput, setTermOutput] = useState("");
  const [termStatus, setTermStatus] = useState<RunnerRunSummary["status"] | "idle">("idle");
  const [termExitCode, setTermExitCode] = useState<number | null>(null);
  const [termDurationMs, setTermDurationMs] = useState<number | null>(null);
  const [termPreviewUrls, setTermPreviewUrls] = useState<string[]>([]);
  const [termError, setTermError] = useState<string | null>(null);
  const [termListError, setTermListError] = useState<string | null>(null);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const terminalStartLocked = localSubmitting || remoteSubmitting || changingRemoteCwd;
  const remoteCwdLocked = sessionLocked || terminalStartLocked || remoteTerminalBusy;

  // Preview state
  const [previewInput, setPreviewInput] = useState("");
  const [previewActiveRaw, setPreviewActiveRaw] = useState("");
  const [previewReloadTick, setPreviewReloadTick] = useState(0);

  const searchReqId = useRef(0);
  const treeReqId = useRef(0);
  const fileReqId = useRef(0);
  const changesReqId = useRef(0);
  const termListReqId = useRef(0);
  const workspaceEpoch = useRef(0);
  const termStreamAbort = useRef<AbortController | null>(null);
  const termRunAbort = useRef<AbortController | null>(null);
  const termListAbort = useRef<AbortController | null>(null);

  const stopTermStream = useCallback(() => {
    termStreamAbort.current?.abort();
    termStreamAbort.current = null;
  }, []);

  const replayAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (changingRemoteCwd) replayAbort.current?.abort();
  }, [changingRemoteCwd]);
  const cancelAllTerminalAsync = useCallback(() => {
    replayAbort.current?.abort();
    ++workspaceEpoch.current;
    ++termListReqId.current;
    stopTermStream();
    termRunAbort.current?.abort();
    termRunAbort.current = null;
    termListAbort.current?.abort();
    termListAbort.current = null;
  }, [stopTermStream]);

  // Reset all workspace-scoped state when switching session or cwd
  useEffect(() => {
    cancelAllTerminalAsync();
    setSearch("");setFileFilter("");setHits(undefined);
    setTreeData(null);
    setTreeError(null);
    setChangesData(null);
    setChangesError(null);
    setSelectedFile(null);
    setFileData(null);
    setFileError(null);
    setSelectedDiffPath(null);
    setExpandedDirs(new Set());
    setTermRuns([]);
    setActiveRunId(null);
    setTermOutput("");
    setTermStatus("idle");
    setTermExitCode(null);
    setTermDurationMs(null);
    setTermPreviewUrls([]);
    setTermError(null);
    setTermListError(null);
    setLocalSubmitting(false);
    setPreviewInput("");
    setPreviewActiveRaw("");
  }, [sessionId, cwd, remoteHostId, remoteCwd, cancelAllTerminalAsync]);

  // Cleanup SSE stream & in-flight terminal requests on unmount
  useLayoutEffect(() => cancelAllTerminalAsync, [cancelAllTerminalAsync]);

  const baseQuery = useCallback(
    (extra?: Record<string, string | undefined>) => {
      const params = new URLSearchParams({ sessionId });
      if (!remoteHostId || remoteCwd) params.set("cwd", remoteCwd ?? cwd);
      if (remoteHostId) params.set("hostId",remoteHostId);
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          if (v !== undefined && v !== "") params.set(k, v);
        }
      }
      return params.toString();
    },
    [sessionId, cwd, remoteHostId, remoteCwd],
  );

  // Load workspace tree
  useEffect(() => {
    if (mode !== "files") return;
    const reqId = ++treeReqId.current;
    const controller = new AbortController();
    setTreeLoading(true);
    setTreeError(null);

    fetch(`${artifactBase}/tree?${baseQuery()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          if (!isRemote && res.status === 404) {
            throw new Error("workspace-artifacts 插件未启用或未加载 (404)");
          }
          throw new Error(await readExtError(res, "无法加载工作区文件树"));
        }
        return (await res.json()) as TreeResponse;
      })
      .then((data) => {
        if (reqId !== treeReqId.current) return;
        setTreeData(data);
      })
      .catch((err) => {
        if (controller.signal.aborted || reqId !== treeReqId.current) return;
        setTreeData(null);
        setTreeError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reqId === treeReqId.current) setTreeLoading(false);
      });

    return () => {
      ++treeReqId.current;
      controller.abort();
    };
  }, [mode, baseQuery, refreshTick, pluginVersion]);

  // Load selected file preview
  useEffect(() => {
    if (mode !== "files" || !selectedFile) return;
    const reqId = ++fileReqId.current;
    const controller = new AbortController();
    setFileLoading(true);
    setFileError(null);

    fetch(`${artifactBase}/file?${baseQuery({ path: selectedFile })}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(await readExtError(res, `无法读取 ${selectedFile}`));
        }
        return (await res.json()) as FileResponse;
      })
      .then((data) => {
        if (reqId !== fileReqId.current) return;
        setFileData(data);
      })
      .catch((err) => {
        if (controller.signal.aborted || reqId !== fileReqId.current) return;
        setFileData(null);
        setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reqId === fileReqId.current) setFileLoading(false);
      });

    return () => {
      ++fileReqId.current;
      controller.abort();
    };
  }, [mode, selectedFile, baseQuery, refreshTick, pluginVersion]);

  // Load git changes
  useEffect(() => {
    if (mode !== "changes" && (isRemote || mode !== "commit")) return;
    const reqId = ++changesReqId.current;
    const controller = new AbortController();
    setChangesLoading(true);
    setChangesError(null);

    fetch(
      `${artifactBase}/changes?${baseQuery({ path: selectedDiffPath ?? undefined })}`,
      { signal: controller.signal },
    )
      .then(async (res) => {
        if (!res.ok) {
          if (!isRemote && res.status === 404) {
            throw new Error("workspace-artifacts 插件未启用或未加载 (404)");
          }
          throw new Error(await readExtError(res, "无法加载 Git 变更"));
        }
        return (await res.json()) as ChangesResponse;
      })
      .then((data) => {
        if (reqId !== changesReqId.current) return;
        setChangesData(data);
      })
      .catch((err) => {
        if (controller.signal.aborted || reqId !== changesReqId.current) return;
        setChangesData(null);
        setChangesError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reqId === changesReqId.current) setChangesLoading(false);
      });

    return () => {
      ++changesReqId.current;
      controller.abort();
    };
  }, [mode, selectedDiffPath, baseQuery, refreshTick, pluginVersion]);

  const loadTermRuns = useCallback(() => {
    termListAbort.current?.abort();
    const reqId = ++termListReqId.current;
    const epoch = workspaceEpoch.current;
    const controller = new AbortController();
    termListAbort.current = controller;
    fetch(`${runnerBase}/${runnerListPath}?${baseQuery()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          if (!isRemote && res.status === 404) {
            throw new Error("workspace-runner 插件未启用或未加载 (404)");
          }
          throw new Error(await readExtError(res, "无法加载命令列表"));
        }
        return (await res.json()) as { runs: RunnerRunSummary[] };
      })
      .then((data) => {
        if (reqId !== termListReqId.current || epoch !== workspaceEpoch.current) return;
        setTermRuns(data.runs);
        setTermListError(null);
        if (isRemote && !termRunAbort.current)
          onRemoteTerminalBusyChange?.(data.runs.some(run => run.status === "running"));
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          reqId !== termListReqId.current ||
          epoch !== workspaceEpoch.current
        ) {
          return;
        }
        setTermListError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (termListAbort.current === controller) termListAbort.current = null;
      });
    return () => {
      ++termListReqId.current;
      controller.abort();
    };
  }, [baseQuery, runnerBase, runnerListPath, isRemote, onRemoteTerminalBusyChange]);

  const needsRunList = isRemote ? !remoteSubmitting : mode === "terminal";
  useEffect(() => {
    if (!needsRunList) return;
    return loadTermRuns();
  }, [needsRunList, loadTermRuns, refreshTick, pluginVersion, terminalRefresh]);

  // Only the selected task has a stream. Follow other tasks and disconnected
  // streams until the server confirms that the entire workspace is idle.
  useEffect(() => {
    if (!remoteTerminalBusy || remoteSubmitting) return;
    const timer = setInterval(() => {
      if (termListAbort.current || termRunAbort.current) return;
      const running = termRuns.filter(run => run.status === "running");
      if (running.length === 1 && running[0].runId === activeRunId && termStreamAbort.current) return;
      loadTermRuns();
    }, 1000);
    return () => clearInterval(timer);
  }, [remoteTerminalBusy, remoteSubmitting, termRuns, activeRunId, loadTermRuns]);

  useEffect(() => {
    if (!isRemote || termStatus !== "running") return;
    const run = termRuns.find(r => r.runId === activeRunId);
    if (!run || run.status === "running") return;
    setTermStatus(run.status);
    setTermExitCode(run.exitCode);
    setTermDurationMs(run.durationMs ?? null);
  }, [isRemote, termRuns, activeRunId, termStatus]);

  const connectTermStream = useCallback(
    (runId: string) => {
      stopTermStream();
      const epoch = workspaceEpoch.current;
      const controller = new AbortController();
      termStreamAbort.current = controller;
      setActiveRunId(runId);
      setTermOutput("");
      setTermStatus("running");
      setTermExitCode(null);
      setTermDurationMs(null);
      setTermPreviewUrls([]);
      setTermError(null);

      void (async () => {
        let receivedExit = false;
        try {
          const res = await fetch(
            `${runnerBase}/stream?${baseQuery({ runId })}`,
            { signal: controller.signal },
          );
          if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
          if (!res.ok) {
            throw new Error(await readExtError(res, "无法连接终端输出流"));
          }
          const body = res.body;
          if (!body) return;
          const reader = body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let sepIdx: number;
              while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, sepIdx);
                buffer = buffer.slice(sepIdx + 2);
                for (const line of frame.split("\n")) {
                  if (!line.startsWith("data:")) continue;
                  let ev: RunnerStreamEvent;
                  try {
                    ev = JSON.parse(line.slice(5).trim()) as RunnerStreamEvent;
                  } catch {
                    continue;
                  }
                  if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
                  if (ev.type === "stdout" || ev.type === "stderr") {
                    setTermOutput((prev) => {
                      const next = prev + ev.text;
                      return next.length > MAX_TERM_OUTPUT_CHARS
                        ? "…(已截断早期输出)\n" + next.slice(-MAX_TERM_OUTPUT_CHARS)
                        : next;
                    });
                  } else if (ev.type === "preview_url") {
                    setTermPreviewUrls((prev) => (prev.includes(ev.url) ? prev : [...prev, ev.url]));
                  } else if (ev.type === "exit") {
                    receivedExit = true;
                    setTermStatus(ev.status);
                    setTermExitCode(ev.exitCode);
                    setTermDurationMs(ev.durationMs);
                    if (ev.previewUrls.length > 0) {
                      setTermPreviewUrls(ev.previewUrls);
                    }
                    loadTermRuns();
                  }
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
        } catch (err) {
          if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
          setTermError(err instanceof Error ? err.message : String(err));
        } finally {
          if (termStreamAbort.current === controller) termStreamAbort.current = null;
          if (isRemote && !receivedExit && !controller.signal.aborted && epoch === workspaceEpoch.current)
            loadTermRuns();
        }
      })();
    },
    [baseQuery, loadTermRuns, stopTermStream, runnerBase, isRemote],
  );

  const runTerminalCommand = useCallback(
    async (rawCmd?: string) => {
      const command = (rawCmd ?? termCommand).trim();
      if (!command || terminalStartLocked || termRunAbort.current) return;
      if (rawCmd !== undefined) setTermCommand(command);
      const epoch = workspaceEpoch.current;
      const controller = new AbortController();
      termRunAbort.current = controller;
      if (isRemote) onRemoteSubmittingChange?.(true);
      else setLocalSubmitting(true);
      setTermError(null);
      try {
        const res = await fetch(runnerBase + "/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ command, sessionId, hostId: remoteHostId, cwd: isRemote ? remoteCwd : cwd }),
          // Detaching the panel cancels local requests, but the remote POST must settle.
          signal: isRemote ? undefined : controller.signal,
        });
        if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
        if (!res.ok) {
          if (!isRemote && res.status === 404) {
            throw new Error("workspace-runner 插件未启用或未加载 (404)");
          }
          throw new Error(await readExtError(res, "启动命令失败"));
        }
        const created = (await res.json()) as { runId: string };
        if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
        connectTermStream(created.runId);
        if (!isRemote) loadTermRuns();
      } catch (err) {
        if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
        setTermError(err instanceof Error ? err.message : String(err));
      } finally {
        if (isRemote) onRemoteSubmittingChange?.(false);
        else if (epoch === workspaceEpoch.current) setLocalSubmitting(false);
        if (termRunAbort.current === controller) termRunAbort.current = null;
      }
    },
    [termCommand, terminalStartLocked, sessionId, cwd, connectTermStream, loadTermRuns, runnerBase, remoteHostId, remoteCwd, isRemote, onRemoteSubmittingChange],
  );

  const [fileFilter, setFileFilter] = useState("");
  const [filteredCollapsed, setFilteredCollapsed] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<{
    matches: { path: string; line: number; snippet: string }[];
    truncated: boolean;
  }>();
  const [searchError, setSearchError] = useState("");
  const filterRef = useRef<HTMLInputElement>(null),
    searchRef = useRef<HTMLInputElement>(null),
    terminalRef = useRef<HTMLInputElement>(null);
  const pendingTermFocusRef = useRef(false);
  function openTerminal(prefix?: string) {
    if (prefix) {
      replayAbort.current?.abort();
      setTermCommand(prefix);
    }
    if (mode === "terminal") {
      terminalRef.current!.focus();
      return;
    }
    pendingTermFocusRef.current = true;
    setMode("terminal");
  }
  useLayoutEffect(() => {
    if (mode !== "terminal" || !pendingTermFocusRef.current) return;
    pendingTermFocusRef.current = false;
    const input = terminalRef.current!;
    input.focus();
    input.selectionStart = input.selectionEnd = input.value.length;
  }, [mode]);

  useEffect(() => {
    if (!request) return;
    // Consuming the request clears the parent prop. The workspace owns the pending lookup.
    onRequestConsumed();
    replayAbort.current?.abort();
    if (request.type === "findFile") filterRef.current?.focus();
    if (request.type === "searchInProject") searchRef.current?.focus();
    if (request.type !== "runLastAction" || terminalStartLocked) return;
    const controller = new AbortController();
    const epoch = workspaceEpoch.current;
    replayAbort.current = controller;
    void fetch(`${runnerBase}/${runnerListPath}?${baseQuery()}`, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw Error(await readExtError(r, "无法读取命令历史"));
        const { runs } = await r.json();
        if (controller.signal.aborted || epoch !== workspaceEpoch.current) return;
        if (runs.length) void runTerminalCommand(runs[0].command);
        else terminalRef.current?.focus();
      })
      .catch((e) => {
        if (!controller.signal.aborted) setTermError(String(e));
      });
  }, [request,isRemote]);
  useEffect(() => {
    setHits(undefined);
    setSearchError("");
    if (mode !== "files" || !search.trim()) return;
    const reqId = ++searchReqId.current;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        void fetch(`${artifactBase}/search?${baseQuery({ q: search })}`, { signal: controller.signal })
          .then(async (r) => {
            if (!r.ok) throw Error(await readExtError(r, "项目搜索失败"));
            const result = await r.json();
            if (reqId === searchReqId.current) setHits(result);
          })
          .catch((e) => {
            if (reqId === searchReqId.current) setSearchError(String(e));
          }),
      200,
    );
    return () => {
      ++searchReqId.current;
      clearTimeout(timer);
      controller.abort();
    };
  }, [mode, search, artifactBase, baseQuery, refreshTick, pluginVersion]);
  const [confirmStop, setConfirmStop] = useState<string>();
  useLayoutEffect(() => setConfirmStop(undefined), [activeRunId, mode, termStatus, ui.confirmStopRunningTerminal]);
  const stopActiveRun = useCallback(async () => {
    if (!activeRunId) return;
    const epoch = workspaceEpoch.current;
    try {
      const res = await fetch(runnerBase + "/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: activeRunId, sessionId, hostId: remoteHostId, cwd: remoteCwd }),
      });
      if (!res.ok) {
        throw new Error(await readExtError(res, "停止命令失败"));
      }
    } catch (err) {
      if (epoch === workspaceEpoch.current) setTermError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isRemote && epoch === workspaceEpoch.current) loadTermRuns();
    }
  }, [activeRunId, sessionId, runnerBase, remoteHostId, remoteCwd, isRemote, loadTermRuns]);

  const openInPreview = useCallback((url: string) => {
    setPreviewInput(url);
    setPreviewActiveRaw(url);
    setPreviewReloadTick((t) => t + 1);
    setMode("preview");
  }, []);

  const previewValidation = previewActiveRaw.trim()
    ? validatePreviewUrl(previewActiveRaw)
    : null;
  const validatedPreviewUrl = previewValidation?.ok ? previewValidation.url : null;

  const refresh = () => {
    onRefresh?.();
    setRefreshTick((t) => t + 1);
  };
  const renderError = (message: string) => (
    <div className="artifact-error" role="alert">
      <span>{message}</span>
      <button type="button" className="btn btn-ghost" onClick={refresh}>重试</button>
    </div>
  );

  const toggleDir = (dirPath: string) => {
    const update = fileFilter ? setFilteredCollapsed : setExpandedDirs;
    update((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const current = tabs.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    let index: number;
    switch (event.key) {
      case "Home": index = 0; break;
      case "End": index = tabs.length - 1; break;
      case "ArrowLeft": index = (current + tabs.length - 1) % tabs.length; break;
      case "ArrowRight": index = (current + 1) % tabs.length; break;
      default: return;
    }
    event.preventDefault();
    tabs[index].focus();
    tabs[index].click();
  }

  function navigateRows(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.matches(".artifact-tree-dir") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault();
      if ((target.getAttribute("aria-expanded") === "true") !== (event.key === "ArrowRight")) target.click();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".artifact-tree-dir, .artifact-file-btn"));
    const index = rows.findIndex(row => row === target || row.parentElement === target.parentElement);
    if (index < 0) return;
    event.preventDefault();
    rows[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  const matchesFilter=(entry:ArtifactTreeEntry):boolean=>!fileFilter||entry.path.toLowerCase().includes(fileFilter.toLowerCase())||!!entry.children?.some(matchesFilter);
  const renderTree = (entries: ArtifactTreeEntry[], depth = 0) =>
    entries.filter(matchesFilter).map((entry) => {
      if (entry.kind === "dir") {
        const expanded = fileFilter ? !filteredCollapsed.has(entry.path) : expandedDirs.has(entry.path);
        const prefix = shellCdPrefix(entry.path, isRemote ? undefined : { platform, system });
        const nextCwd = isRemote && remoteCwd && joinRemoteSubdir(remoteCwd, entry.path);
        return (
          <div key={entry.path} className="artifact-tree-group">
            <div className="artifact-tree-row artifact-tree-dir-row" style={{ paddingLeft: 10 + depth * 14 }}>
              <button type="button" className="artifact-tree-dir" onClick={() => toggleDir(entry.path)} aria-expanded={expanded}>
                <span className="artifact-caret">{expanded ? "▾" : "▸"}</span>
                <span className="artifact-name">{entry.name}/</span>
              </button>
              {prefix && <button type="button" className="btn btn-ghost" data-action="dir-terminal"
                title={`在终端打开 ${entry.path}`} aria-label={`在终端打开 ${entry.path}`}
                onClick={() => openTerminal(prefix)}><Icon name="terminal" /></button>}
              {nextCwd && onChangeRemoteCwd && <button type="button" className="btn btn-ghost" data-action="enter-remote-dir"
                title={`切换工作目录至 ${nextCwd}`} aria-label={`切换工作目录至 ${nextCwd}`}
                disabled={remoteCwdLocked} onClick={() => onChangeRemoteCwd(nextCwd)}><Icon name="forward" /></button>}
            </div>
            {expanded && entry.children && entry.children.length > 0 && (
              <div>{renderTree(entry.children, depth + 1)}</div>
            )}
          </div>
        );
      }
      const active = selectedFile === entry.path;
      return (
        <div
          key={entry.path}
          className={`artifact-tree-row artifact-tree-file${active ? " active" : ""}`}
          style={{ paddingLeft: 10 + depth * 14 }}
        >
          <button
            type="button"
            className="artifact-file-btn"
            data-file-path={entry.path}
            onClick={() => setSelectedFile(entry.path)}
          >
            <span className="artifact-name">{entry.name}</span>
            {entry.size !== undefined && (
              <span className="artifact-size">{formatBytes(entry.size)}</span>
            )}
          </button>
          <button
            type="button"
            className="btn btn-ghost artifact-mention-btn"
            data-action="mention-file"
            data-file-path={entry.path}
            title={`引用 @${entry.path}`}
            onClick={() => onMentionFile(entry.path)}
          >
            @
          </button>
        </div>
      );
    });

  return (
    <aside className={maximized?"artifact-panel maximized":"artifact-panel"} aria-label="Workspace Artifacts">
      <div className="artifact-header">
        <div className="artifact-subtabs" role="tablist" onKeyDown={navigateTabs}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "files"}
            className={`artifact-subtab${mode === "files" ? " active" : ""}`}
            data-artifact-tab="files" tabIndex={mode === "files" ? 0 : -1}
            onClick={() => setMode("files")}
          >
            文件
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "changes"}
            className={`artifact-subtab${mode === "changes" ? " active" : ""}`}
            data-artifact-tab="changes" tabIndex={mode === "changes" ? 0 : -1}
            onClick={() => setMode("changes")}
          >
            变更
            {changesData?.isGitRepo && changesData.files.length > 0 && (
              <span className="artifact-count">{changesData.files.length}</span>
            )}
          </button>
          <button role="tab" data-artifact-tab="commit" tabIndex={mode === "commit" ? 0 : -1} data-remote-unsupported={isRemote || undefined} aria-selected={mode==="commit"}
            className={"artifact-subtab"+(mode==="commit"?" active":"")} onClick={()=>setMode("commit")}>提交</button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "terminal"}
            className={`artifact-subtab${mode === "terminal" ? " active" : ""}`}
            data-artifact-tab="terminal" tabIndex={mode === "terminal" ? 0 : -1}
            onClick={() => setMode("terminal")}
          >
            终端
            {(isRemote ? remoteTerminalBusy && !remoteSubmitting : termStatus === "running") && <span className="artifact-count">●</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "preview"}
            className={`artifact-subtab${mode === "preview" ? " active" : ""}`}
            data-artifact-tab="preview" tabIndex={mode === "preview" ? 0 : -1}
            data-remote-unsupported={isRemote || undefined}
            onClick={() => setMode("preview")}
          >
            浏览器
          </button>
        </div>
        <div className="artifact-header-actions">
          <button
            type="button"
            className="btn btn-ghost"
            title="刷新工作区"
            onClick={refresh}
          >
            刷新
          </button>
          <button type="button" className="icon-btn" aria-label="关闭 Artifacts" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>

      {isRemote && (
        <div className="artifact-remote-bar">
          <i className="remote-host-dot" data-status={remoteHostStatus ?? "unknown"} />
          <span title={remoteHostName}>远程 · {remoteHostName ?? remoteHostId}</span>
          <code title={remoteCwd}>{remoteCwd}</code>
          {parentCwd && onChangeRemoteCwd && <button className="btn btn-ghost" data-action="remote-cwd-up"
            disabled={remoteCwdLocked} title={parentCwd} onClick={() => onChangeRemoteCwd(parentCwd)}>↑ 上级</button>}
          <button className="btn btn-ghost" data-action="remote-open-terminal" onClick={() => openTerminal()}>终端</button>
          {onManageRemoteHosts && <button className="btn btn-ghost" data-action="artifact-manage-hosts" onClick={onManageRemoteHosts}>主机</button>}
        </div>
      )}
      {isRemote && ["commit","preview"].includes(mode) && (
        <div className="artifact-empty">远程工作区暂不支持提交和浏览器预览。</div>
      )}
      {mode === "files" && (
        <div className="artifact-body">
          <div className="artifact-search-row">
            <input ref={filterRef} data-action="find-file" className="artifact-search" type="search" placeholder="过滤文件" value={fileFilter}
              onChange={e => {
                setFileFilter(e.target.value);
                setFilteredCollapsed(new Set());
              }}/>
            <input ref={searchRef} data-action="search-in-project" className="artifact-search" type="search" placeholder="搜索项目文本" value={search} onChange={e=>setSearch(e.target.value)}/>
          </div>
          {searchError && renderError(searchError)}
          {hits && (
            <div className="artifact-tree" onKeyDown={navigateRows}>
              {hits.matches.map(({ path, line, snippet }) => (
                <div className="artifact-search-hit" key={path + ":" + line}>
                  <button type="button" className="artifact-file-btn" onClick={() => setSelectedFile(path)}>
                    <span className="artifact-name" title={path}>{path}:{line}</span>
                    <small title={snippet}>{snippet}</small>
                  </button>
                  <button type="button" className="btn btn-ghost artifact-mention-btn" title={`引用 @${path}`}
                    onClick={() => onMentionFile(path)}>@</button>
                </div>
              ))}
              {!hits.matches.length && <div className="artifact-empty">没有匹配结果</div>}
              {hits.truncated && <small>结果已截断</small>}
            </div>
          )}
          {treeError ? (
            renderError(treeError)
          ) : treeLoading && !treeData ? (
            <div className="skeleton" aria-label="读取工作区文件树中"/>
          ) : treeData ? (
            <>
              <div className="artifact-meta">
                <span>{treeData.totalFiles} 个文件</span>
                {treeData.truncated && <span className="badge">已截断</span>}
              </div>
              <div className="artifact-tree" onKeyDown={navigateRows}>
                {treeData.entries.length > 0 ? (
                  renderTree(treeData.entries)
                ) : (
                  <div className="artifact-empty">工作区暂无可展示文件</div>
                )}
              </div>
            </>
          ) : null}

          {selectedFile && (
            <div className="artifact-preview">
              <div className="artifact-preview-bar">
                <code title={selectedFile}>{selectedFile}</code>
                <button type="button" className="btn btn-ghost" data-action="copy-file-path" aria-live="polite"
                  onClick={() => void copyPath(selectedFile)}>{pathLabel}</button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  data-action="mention-preview"
                  onClick={() => onMentionFile(selectedFile)}
                >
                  引用 @file
                </button>
              </div>
              {fileError ? (
                renderError(fileError)
              ) : fileLoading ? (
                <div className="skeleton" aria-label="读取文件内容中"/>
              ) : fileData ? (
                fileData.isBinary ? (
                  <div className="artifact-empty">
                    二进制文件（{formatBytes(fileData.size)}），已跳过文本预览。
                  </div>
                ) : (
                  <>
                    {fileData.truncated && (
                      <div className="artifact-meta">
                        <span>文件较大，仅展示前 {formatBytes(fileData.content.length)}</span>
                      </div>
                    )}
                    <CodeBlock showLineNumbers={ui.showLineNumbers} wordWrap={ui.wordWrap} language={languageForPath(fileData.path)} text={fileData.content} />
                  </>
                )
              ) : null}
            </div>
          )}
        </div>
      )}
      {!isRemote && mode === "commit" && <div className="git-editor">
        {gitNotice&&<div role="status">{gitNotice}<button onClick={()=>setGitNotice("")}>×</button></div>}
        {changesError?renderError(changesError):changesLoading?<div className="skeleton"/>:
          !changesData?.isGitRepo?<p>当前目录不是 Git 仓库</p>:<>
          {changesData.filesTruncated && (
            <div role="alert">文件列表已截断，无法安全提交。请在终端核对全部变更后提交。</div>
          )}
          <div className="git-file-list">
            {changesData.files.length === 0 && <p>没有变更</p>}
            {changesData.files.map(file => <div className="git-file-row" key={file.path}>
              <span title={file.path}>{file.path}</span>
              {(file.untracked || file.unstaged) && <button className="btn" disabled={gitBusy} onClick={() => void writeGit(file)}>暂存</button>}
              {file.staged && <button className="btn" disabled={gitBusy} onClick={() => void writeGit(file, true)}>取消暂存</button>}
            </div>)}
          </div>
          <button className="btn" disabled={gitBusy||!changesData.files.some(f=>f.staged)} onClick={()=>void generateMessage()}>AI 生成提交信息</button>
          <textarea value={commitMessage} disabled={gitBusy} maxLength={4000} placeholder="提交信息" onChange={e=>setCommitMessage(e.target.value)}/>
          <button className="btn btn-primary btn-curtain" data-action="git-commit" disabled={gitBusy || changesData.filesTruncated || !commitMessage.trim() || !changesData.files.some(f=>f.staged)} onClick={()=>void writeGit()}>提交已暂存的变更</button>
        </>}
      </div>}
      {mode === "changes" && (
        <div className="artifact-body">
          {changesError ? (
            renderError(changesError)
          ) : changesLoading && !changesData ? (
            <div className="skeleton" aria-label="读取 Git 变更中"/>
          ) : changesData ? (
            !changesData.isGitRepo ? (
              <div className="artifact-empty">当前工作目录不是 Git 仓库。</div>
            ) : (
              <>
                <div className="artifact-meta">
                  <span>分支：{changesData.branch ?? (isRemote ? "(detached HEAD)" : "(unborn HEAD)")}</span>
                  <span>{changesData.files.length} 个变更{changesData.filesTruncated && "（文件列表已截断）"}</span>
                  {selectedDiffPath && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setSelectedDiffPath(null)}
                    >
                      全部 Diff
                    </button>
                  )}
                </div>
                {changesData.files.length === 0 ? (
                  <div className="artifact-empty">工作区干净，暂无未提交改动。</div>
                ) : (
                  <div className="artifact-changes-list" onKeyDown={navigateRows}>
                    {changesData.files.map((item) => {
                      const active = selectedDiffPath === item.path;
                      return (
                        <div
                          key={item.path}
                          className={`artifact-change-row${active ? " active" : ""}`}
                        >
                          <button
                            type="button"
                            className="artifact-file-btn"
                            onClick={() =>
                              setSelectedDiffPath((prev) => (prev === item.path ? null : item.path))
                            }
                          >
                            <span
                              className={`artifact-git-status${
                                item.untracked ? " untracked" : item.staged ? " staged" : ""
                              }`}
                            >
                              {item.status.trim() || "M"}
                            </span>
                            <span className="artifact-name" title={item.previousPath ? item.previousPath + " → " + item.path : item.path}>
                              {item.path}
                            </span>
                          </button>
                          {!item.status.includes("D") && (
                            <button type="button" className="btn btn-ghost artifact-open-btn"
                              data-action="open-change-file" onClick={() => {
                                setSelectedFile(item.path);
                                setMode("files");
                              }}>查看</button>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost artifact-mention-btn"
                            title={`引用 @${item.path}`}
                            onClick={() => onMentionFile(item.path)}
                          >
                            @
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                <div className="artifact-diff-wrap">
                  {changesData.truncated && (
                    <div className="artifact-meta">
                      <span>{changesData.filesTruncated ? "仅显示部分变更" : "Diff 超过上限，已截断显示"}</span>
                    </div>
                  )}
                  {changesData.diff ? (
                    <CodeBlock showLineNumbers={ui.showLineNumbers} wordWrap={ui.wordWrap} language="diff" text={changesData.diff} />
                  ) : changesData.files.length > 0 ? (
                    <div className="artifact-empty">
                      暂无可展示的文本 Diff（可能为未跟踪文件或二进制改动）。
                    </div>
                  ) : null}
                </div>
              </>
            )
          ) : null}
        </div>
      )}
      {mode === "terminal" && (
        <div className="artifact-body artifact-term-body">
          <small>命令运行器（非交互式 TTY）</small>
          <form
            className="artifact-term-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runTerminalCommand();
            }}
          >
            <input
              type="text"
              ref={terminalRef} className="artifact-term-input"
              placeholder="输入工作区命令（如 bun test）"
              value={termCommand}
              onChange={(e) => setTermCommand(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary btn-curtain"
              data-action="terminal-run"
              disabled={terminalStartLocked || !termCommand.trim()}
              onClick={() => void runTerminalCommand()}
            >
              运行
            </button>
            <button
              type="button"
              className="btn btn-danger btn-curtain-danger"
              data-action="terminal-stop"
              disabled={!activeRunId || termStatus !== "running"}
              onClick={() => ui.confirmStopRunningTerminal?setConfirmStop(activeRunId!):void stopActiveRun()}
            >
              停止
            </button>
          </form>

          {confirmStop&&confirmStop===activeRunId&&<div data-confirm-stop-terminal="">停止当前命令？
           <button className="btn" onClick={()=>setConfirmStop(undefined)}>取消</button>
           <button className="btn" onClick={()=>{setConfirmStop(undefined);void stopActiveRun()}}>确认停止</button></div>}
          <div className="artifact-term-quick">
            {QUICK_COMMANDS.map((cmd) => (
              <button
                key={cmd}
                type="button"
                className="btn artifact-term-quick-btn"
                disabled={terminalStartLocked}
                onClick={() => void runTerminalCommand(cmd)}
              >
                {cmd}
              </button>
            ))}
          </div>

          {(termError || termListError) && (
            <div className="artifact-error" role="alert">
              {termError || termListError}
            </div>
          )}

          {!isRemote && termPreviewUrls.length > 0 && (
            <div className="artifact-term-previews">
              {termPreviewUrls.map((url) => (
                <button
                  key={url}
                  type="button"
                  className="btn"
                  data-action="open-preview"
                  data-preview-url={url}
                  onClick={() => openInPreview(url)}
                >
                  打开预览 {url}
                </button>
              ))}
            </div>
          )}

          <div className="artifact-meta">
            <span>
              状态：{termStatus === "idle" ? "空闲" : termStatus}
              {termExitCode !== null ? ` (exit ${termExitCode})` : ""}
              {termDurationMs !== null ? ` · ${termDurationMs}ms` : ""}
            </span>
          </div>

          <pre className="artifact-term-output">
            {termOutput || (activeRunId ? "等待输出…" : "尚未运行命令。")}
          </pre>

          {termRuns.length > 0 && (
            <div className="artifact-term-history">
              <div className="artifact-meta">
                <span>最近任务（{termRuns.length}）</span>
              </div>
              {visibleTermRuns.map((r) => (
                <button
                  key={r.runId}
                  type="button"
                  className={`artifact-term-run-row${activeRunId === r.runId ? " active" : ""}`}
                  onClick={() => connectTermStream(r.runId)}
                >
                  <span className="artifact-name" title={r.command}>
                    {r.command}
                  </span>
                  <span className="artifact-term-status" data-status={r.status}>{r.status}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {!isRemote && mode === "preview" && (
        <div className="artifact-body artifact-preview-body">
          <form
            className="artifact-preview-controls"
            onSubmit={(e) => {
              e.preventDefault();
              if (!previewInput.trim()) return;
              setPreviewActiveRaw(previewInput);
              setPreviewReloadTick((t) => t + 1);
            }}
          >
            <input
              type="text"
              className="artifact-preview-input"
              placeholder="http://localhost:5173"
              value={previewInput}
              onChange={(e) => setPreviewInput(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              data-action="preview-go"
              disabled={!previewInput.trim()}
              onClick={() => {
                setPreviewActiveRaw(previewInput);
                setPreviewReloadTick((t) => t + 1);
              }}
            >
              打开
            </button>
            <button
              type="button"
              className="btn"
              data-action="preview-refresh"
              disabled={!validatedPreviewUrl}
              onClick={() => setPreviewReloadTick((t) => t + 1)}
            >
              刷新
            </button>
            {validatedPreviewUrl && (
              <a
                className="btn artifact-preview-ext"
                href={validatedPreviewUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                新标签
              </a>
            )}
          </form>

          {previewValidation && !previewValidation.ok ? (
            <div className="artifact-error" role="alert">
              {previewValidation.error}
            </div>
          ) : validatedPreviewUrl ? (
            <iframe
              key={previewReloadTick}
              className="artifact-preview-frame"
              title="Live Preview"
              src={validatedPreviewUrl}
              sandbox="allow-scripts allow-forms"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="artifact-empty">
              输入本地开发服务地址（仅支持 http://localhost 或 http://127.0.0.1），或在 Terminal 检测到本地服务后一键打开预览。
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
