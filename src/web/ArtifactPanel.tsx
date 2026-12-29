import { useCallback, useEffect, useRef, useState } from "react";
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
}

export interface ArtifactPanelProps {
  sessionId: string;
  cwd: string;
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
  sessionId,
  cwd,
  pluginVersion,
  onMentionFile,
  onRefresh,
  onClose,
}: ArtifactPanelProps) {
  const [mode, setMode] = useState<"files" | "changes">("files");
  const [refreshTick, setRefreshTick] = useState(0);

  // Files state
  const [treeData, setTreeData] = useState<TreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());

  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileData, setFileData] = useState<FileResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  // Changes state
  const [changesData, setChangesData] = useState<ChangesResponse | null>(null);
  const [changesLoading, setChangesLoading] = useState(false);
  const [changesError, setChangesError] = useState<string | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);

  const treeReqId = useRef(0);
  const fileReqId = useRef(0);
  const changesReqId = useRef(0);

  // Reset all workspace-scoped state when switching session or cwd
  useEffect(() => {
    setTreeData(null);
    setTreeError(null);
    setChangesData(null);
    setChangesError(null);
    setSelectedFile(null);
    setFileData(null);
    setFileError(null);
    setSelectedDiffPath(null);
    setExpandedDirs(new Set());
  }, [sessionId, cwd]);

  const baseQuery = useCallback(
    (extra?: Record<string, string | undefined>) => {
      const params = new URLSearchParams({ sessionId, cwd });
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          if (v !== undefined && v !== "") params.set(k, v);
        }
      }
      return params.toString();
    },
    [sessionId, cwd],
  );

  // Load workspace tree
  useEffect(() => {
    if (mode !== "files") return;
    const reqId = ++treeReqId.current;
    const controller = new AbortController();
    setTreeLoading(true);
    setTreeError(null);

    fetch(`/api/ext/workspace-artifacts/tree?${baseQuery()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          if (res.status === 404) {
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

    fetch(`/api/ext/workspace-artifacts/file?${baseQuery({ path: selectedFile })}`, {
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
    if (mode !== "changes") return;
    const reqId = ++changesReqId.current;
    const controller = new AbortController();
    setChangesLoading(true);
    setChangesError(null);

    fetch(
      `/api/ext/workspace-artifacts/changes?${baseQuery({ path: selectedDiffPath ?? undefined })}`,
      { signal: controller.signal },
    )
      .then(async (res) => {
        if (!res.ok) {
          if (res.status === 404) {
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

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderTree = (entries: ArtifactTreeEntry[], depth = 0) =>
    entries.map((entry) => {
      if (entry.kind === "dir") {
        const expanded = expandedDirs.has(entry.path);
        return (
          <div key={entry.path} className="artifact-tree-group">
            <button
              type="button"
              className="artifact-tree-row artifact-tree-dir"
              style={{ paddingLeft: 10 + depth * 14 }}
              onClick={() => toggleDir(entry.path)}
              aria-expanded={expanded}
            >
              <span className="artifact-caret">{expanded ? "▾" : "▸"}</span>
              <span className="artifact-name">{entry.name}/</span>
            </button>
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
            className="btn artifact-mention-btn"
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
    <aside className="artifact-panel" aria-label="Workspace Artifacts">
      <div className="artifact-header">
        <div className="artifact-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "files"}
            className={`artifact-subtab${mode === "files" ? " active" : ""}`}
            data-artifact-tab="files"
            onClick={() => setMode("files")}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "changes"}
            className={`artifact-subtab${mode === "changes" ? " active" : ""}`}
            data-artifact-tab="changes"
            onClick={() => setMode("changes")}
          >
            Changes
            {changesData?.isGitRepo && changesData.files.length > 0 && (
              <span className="artifact-count">{changesData.files.length}</span>
            )}
          </button>
        </div>
        <div className="artifact-header-actions">
          <button
            type="button"
            className="btn"
            title="刷新工作区"
            onClick={() => {
              onRefresh?.();
              setRefreshTick((t) => t + 1);
            }}
          >
            刷新
          </button>
          <button type="button" className="icon-btn" aria-label="关闭 Artifacts" onClick={onClose}>
            ×
          </button>
        </div>
      </div>

      {mode === "files" ? (
        <div className="artifact-body">
          {treeError ? (
            <div className="artifact-error" role="alert">
              {treeError}
            </div>
          ) : treeLoading && !treeData ? (
            <div className="artifact-empty">读取工作区文件树中…</div>
          ) : treeData ? (
            <>
              <div className="artifact-meta">
                <span>{treeData.totalFiles} 个文件</span>
                {treeData.truncated && <span className="badge">已截断</span>}
              </div>
              <div className="artifact-tree">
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
                <button
                  type="button"
                  className="btn"
                  data-action="mention-preview"
                  onClick={() => onMentionFile(selectedFile)}
                >
                  引用 @file
                </button>
              </div>
              {fileError ? (
                <div className="artifact-error" role="alert">
                  {fileError}
                </div>
              ) : fileLoading ? (
                <div className="artifact-empty">读取文件内容中…</div>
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
                    <CodeBlock language={languageForPath(fileData.path)} text={fileData.content} />
                  </>
                )
              ) : null}
            </div>
          )}
        </div>
      ) : (
        <div className="artifact-body">
          {changesError ? (
            <div className="artifact-error" role="alert">
              {changesError}
            </div>
          ) : changesLoading && !changesData ? (
            <div className="artifact-empty">读取 Git 变更中…</div>
          ) : changesData ? (
            !changesData.isGitRepo ? (
              <div className="artifact-empty">当前工作目录不是 Git 仓库。</div>
            ) : (
              <>
                <div className="artifact-meta">
                  <span>分支：{changesData.branch ?? "(unborn HEAD)"}</span>
                  <span>{changesData.files.length} 个变更</span>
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
                  <div className="artifact-changes-list">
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
                            <span className="artifact-name" title={item.path}>
                              {item.path}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn artifact-mention-btn"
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
                      <span>Diff 超过上限，已截断显示</span>
                    </div>
                  )}
                  {changesData.diff ? (
                    <CodeBlock language="diff" text={changesData.diff} />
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
    </aside>
  );
}
