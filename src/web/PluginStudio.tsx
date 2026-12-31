import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  AgentPreset, PluginStatus, PluginVerifyResult, PluginWidgetSummary, RegisteredPluginRoute, ToolMetadata,
} from "../core/types";
import { Icon } from "./icons";
import { HighlightedEditor, inferLanguageFromFilename } from "./syntaxHighlight";

export interface PluginFile {
  filename: string;
  path: string;
  pluginName?: string;
}

export interface CommandInfo {
  name: string;
  description: string;
  pluginName?: string;
}

export type PresetWithOwner = AgentPreset & { pluginName?: string };
export type RouteSummary = Omit<RegisteredPluginRoute, "handler">;

export interface StudioDraft {
  revision: number;
  editor: { selectedFile: string; editorSource: string; dirty: boolean; deletedFile?: string };
  onDeleted?: (filename: string, cleared: boolean) => void;
  newFilename: string;
  template: keyof typeof PLUGIN_TEMPLATES;
  configDraft: { name: string; text: string } | null;
  rollbackOnError: boolean;
  pluginNotice: { ok: boolean; text: string } | null;
}

interface Props {
  draftRef: RefObject<StudioDraft | null>;
  plugins: PluginStatus[];
  pluginFiles: PluginFile[];
  commands: CommandInfo[];
  pluginRoutes: RouteSummary[];
  pluginTools: ToolMetadata[];
  pluginWidgets: PluginWidgetSummary[];
  presets: PresetWithOwner[];
  configs: Record<string, Record<string, unknown>>;
  refreshMetadata: () => Promise<void>;
  request: (path: string, init?: RequestInit) => Promise<Response>;
}

function summarizeToolParams(parameters: Record<string, unknown>): string {
  const props = parameters.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "无参数";
  const keys = Object.keys(props as Record<string, unknown>);
  if (!keys.length) return "无参数";
  const required = new Set(
    Array.isArray(parameters.required)
      ? parameters.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  return keys.map((key) => (required.has(key) ? `${key}*` : key)).join(", ");
}

function buildStarterPluginTemplate(stem: string): string {
  const safeSlug = stem.replace(/[^a-zA-Z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "custom-plugin";
  const toolName = `${safeSlug.replace(/-/g, "_")}_echo`.slice(0, 64);
  const cmdName = `${safeSlug}-ping`;
  return `import type { VidecyPlugin } from "../src/core/types";

const plugin: VidecyPlugin = {
  name: "user:${safeSlug}",
  description: "Starter plugin with command, tool and HTTP route.",
  setup(ctx) {
    ctx.registerCommand({
      name: "${cmdName}",
      description: "Quick command check from user:${safeSlug}",
      run(args) {
        return \`pong: \${args || "ok"} (user:${safeSlug})\`;
      },
    });

    ctx.registerTool({
      name: "${toolName}",
      description: "Echo input text for quick tool-bus verification",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Text to echo" },
        },
        required: ["text"],
      },
      execute(args) {
        return String(args.text ?? "");
      },
    });

    ctx.registerRoute({
      method: "GET",
      path: "/ping",
      handler() {
        return Response.json({ ok: true, plugin: "user:${safeSlug}" });
      },
    });
  },
};

export default plugin;
`;
}

const NEW_PLUGIN_TEMPLATE = `import type { VidecyPlugin } from "../src/core/types";

const customPlugin: VidecyPlugin = {
  name: "user:custom-demo",
  description: "Personal hot-reloaded plugin created inside Videcy.",
  setup(ctx) {
    ctx.registerCommand({
      name: "ping",
      description: "Quick latency & plugin hot-reload check",
      run(args) {
        return \`pong! \${args ? \`(\${args})\` : ""} — live from user:custom-demo\`;
      },
    });
  },
};

export default customPlugin;
`;

const PLUGIN_TEMPLATES = {
  command: NEW_PLUGIN_TEMPLATE,
  routing: `import type { VidecyPlugin } from "../src/core/types";

export default {
  name: "user:custom-demo",
  description: "Route [local] prompts to the offline backend.",
  setup(ctx) {
    ctx.onBeforeRun(({ request }) => {
      if (request.prompt.startsWith("[local]")) {
        request.backendId = "local:harness";
        request.prompt = request.prompt.slice(7).trim();
      }
    });
  },
} satisfies VidecyPlugin;
`,
  widget: `import type { VidecyPlugin } from "../src/core/types";

export default {
  name: "user:custom-demo",
  description: "Show plugin status above the composer.",
  setup(ctx) {
    ctx.registerWidget({
      id: ctx.pluginName,
      title: "Workspace",
      slot: "composer",
      render: () => ({
        badge: String(ctx.kernel.listPlugins().length),
        actions: [{ label: "插件状态", command: "plugins" }],
      }),
    });
  },
} satisfies VidecyPlugin;
`,
};

export function PluginStudio({
  draftRef, plugins, pluginFiles, commands, pluginRoutes, pluginTools, pluginWidgets, presets, configs, refreshMetadata, request,
}: Props) {
  const [editor, setEditor] = useState<StudioDraft["editor"]>(() => draftRef.current?.editor ?? {
    selectedFile: "", editorSource: "", dirty: false,
  });
  const { selectedFile, editorSource, dirty } = editor;
  const [newFilename, setNewFilename] = useState(() => draftRef.current?.newFilename ?? "");
  const [template, setTemplate] = useState<StudioDraft["template"]>(() => draftRef.current?.template ?? "command");
  const [configDraft, setConfigDraft] = useState(() => draftRef.current?.configDraft ?? null);
  const [updatingPlugin, setUpdatingPlugin] = useState(false);
  const [verifyingPlugin, setVerifyingPlugin] = useState(false);
  const verifyReqId = useRef(0);
  const pendingReadFileRef = useRef<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState(false);
  const selectedPlugin = pluginFiles.find(f => f.filename === selectedFile)?.pluginName;
  const protectedFile = plugins.some(p => p.name === selectedPlugin && p.protected);
  useEffect(() => {
    if (configDraft && selectedPlugin && configDraft.name !== selectedPlugin) setConfigDraft(null);
  }, [selectedPlugin, configDraft]);
  const configText = configDraft && configDraft.name === selectedPlugin ? configDraft.text
    : JSON.stringify(selectedPlugin && Object.hasOwn(configs, selectedPlugin) ? configs[selectedPlugin] : {}, null, 2);
  const [rollbackOnError, setRollbackOnError] = useState(() => draftRef.current?.rollbackOnError ?? true);
  const [pluginNotice, setPluginNotice] = useState(() => draftRef.current?.pluginNotice ?? null);
  const [editorTab, setEditorTab] = useState<"code" | "config">("code");
  const hasConfig = Boolean(selectedPlugin && !selectedPlugin.startsWith("core:"));
  const activeTab = hasConfig ? editorTab : "code";

  useLayoutEffect(() => () => { verifyReqId.current++; }, []);

  const pluginError = (error: unknown) => setPluginNotice({ ok: false, text: error instanceof Error ? error.message : String(error) });

  const resetVerification = (filename: string | null = null, automatic = false) => {
    verifyReqId.current++;
    pendingReadFileRef.current = filename;
    setPendingSelection(filename !== null && !automatic);
    setVerifyingPlugin(false);
    setPluginNotice(null);
  };

  // A DELETE can outlive this mount. Only the currently mounted editor receives its result.
  useLayoutEffect(() => {
    const draft: StudioDraft = {
      revision: draftRef.current?.revision ?? 0,
      editor, newFilename, template, configDraft, rollbackOnError, pluginNotice,
      onDeleted(filename, cleared) {
        const reading = pendingReadFileRef.current;
        if (reading === filename || (cleared && !reading)) resetVerification();
        if (!cleared) return;
        setEditor(draft.editor);
        setConfigDraft(null);
        setPluginNotice(draft.pluginNotice);
      },
    };
    draftRef.current = draft;
    return () => { delete draft.onDeleted; };
  }, [draftRef, editor, newFilename, template, configDraft, rollbackOnError, pluginNotice]);

  const beginEdit = () => {
    draftRef.current!.revision++;
    resetVerification();
  };

  const openPluginFile = async (filename: string, automatic = false) => {
    // Only a successful, current read replaces the draft targeted by a pending DELETE.
    resetVerification(filename, automatic);
    const requestId = verifyReqId.current;
    try {
      const res = await request(`/api/plugins/file/${encodeURIComponent(filename)}`);
      const data = await res.json();
      if (requestId !== verifyReqId.current) return;
      beginEdit();
      const next = { selectedFile: filename, editorSource: data.source, dirty: false };
      // A DELETE can settle before React commits the new selection.
      draftRef.current!.editor = next;
      draftRef.current!.configDraft = null;
      setEditor(next);
      setConfigDraft(null);
    } catch (error) {
      if (requestId !== verifyReqId.current) return;
      pendingReadFileRef.current = null;
      setPendingSelection(false);
      pluginError(error);
    }
  };

  useEffect(() => {
    if (selectedFile || dirty || pendingSelection) return;
    // The DELETE response can arrive before the refreshed file list.
    const first = pluginFiles.find(file => file.filename !== editor.deletedFile);
    if (first) void openPluginFile(first.filename, true);
  }, [selectedFile, dirty, editor.deletedFile, pluginFiles, pendingSelection]);

  const updatePlugin = async (name: string, field: "enabled" | "config", value: unknown) => {
    setUpdatingPlugin(true);
    resetVerification();
    try {
      await request(`/api/plugins/${encodeURIComponent(name)}/${field}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: value }),
      });
      setPluginNotice({ ok: true, text: name + (field === "config" ? " 配置已保存" : value ? " 已启用" : " 已禁用") });
    } catch (error) {
      pluginError(error);
    } finally {
      await refreshMetadata();
      setUpdatingPlugin(false);
    }
  };

  const parseConfig = () => {
    const config: unknown = JSON.parse(configText);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("配置必须是 JSON 对象");
    return config;
  };

  const saveConfig = (name: string) => {
    try {
      void updatePlugin(name, "config", parseConfig());
    } catch (error) {
      pluginError(error);
    }
  };

  const handleVerifyPlugin = async () => {
    resetVerification();
    const id = verifyReqId.current;
    try {
      const config = selectedPlugin && !selectedPlugin.startsWith("core:") ? parseConfig() : undefined;
      setVerifyingPlugin(true);
      const res = await request("/api/plugins/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({filename: selectedFile.trim(), source: editorSource, config}),
      });
      const result: PluginVerifyResult = await res.json();
      if (id !== verifyReqId.current) return;
      const elapsed = `${result.durationMs.toFixed(1)} ms`;
      if (!result.ok) return pluginError(`Verify failed (${elapsed}) · ${result.error}`);
      const capabilities = Object.entries(result.capabilities)
        .filter(([, names]) => names.length)
        .map(([kind, names]) => `${kind}: ${names.join(", ")}`);
      const summary = [
        `Verified "${result.pluginName}" (${elapsed}, ${result.disposablesCount} disposables)`,
        capabilities.join(" · ") || "无注册能力",
      ];
      if (result.missingDependencies?.length) summary.push("缺失依赖 " + result.missingDependencies.join(", "));
      setPluginNotice({ok: true, text: summary.join(" · ")});
    } catch (error) {
      if (id === verifyReqId.current) pluginError(error);
    } finally {
      if (id === verifyReqId.current) setVerifyingPlugin(false);
    }
  };

  const handleSavePlugin = async () => {
    const filename = selectedFile.trim();
    if (!filename) return;
    resetVerification();
    try {
      const res = await request(`/api/plugins/file/${encodeURIComponent(filename)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: editorSource, rollbackOnError }),
      });
      const { status } = await res.json();
      if (status.error) pluginError(status.error);
      else {
        setEditor(current => current === editor ? { ...current, dirty: false } : current);
        setPluginNotice({
          ok: true,
          text: status.status === "disabled" ? `已保存 "${status.name}"，插件仍处于禁用状态。` : `Hot-reloaded "${status.name}" (${status.disposablesCount} disposables active).`,
        });
      }
    } catch (error) {
      pluginError(error);
    }
    await refreshMetadata();
  };

  const handleCreateNewPlugin = async () => {
    const raw = newFilename.trim();
    if (!raw) return;
    const filename = /\.m?[jt]s$/.test(raw) ? raw : `${raw}.ts`;
    const name = filename.replace(/\.m?[jt]s$/, "");
    let source = PLUGIN_TEMPLATES[template];
    if (/\.m?js$/.test(filename)) {
      source = source.replace(/^import type .*?;\n\n/, "").replace(/: VidecyPlugin| satisfies VidecyPlugin/g, "");
    }
    beginEdit();
    setEditor({
      selectedFile: filename,
      editorSource: source.replace(/user:custom-demo/g, () => `user:${name}`),
      dirty: true,
    });
    setConfigDraft(null);
    setNewFilename("");
    setPluginNotice({ ok: true, text: `Drafted ${filename}. Click "Save & Hot-Reload" to mount.` });
  };

  const handleNewPluginTemplate = () => {
    const existingFiles = new Set(pluginFiles.map((f) => f.filename));
    if (selectedFile) existingFiles.add(selectedFile);
    const existingPlugins = new Set(plugins.map((p) => p.name));
    let stem = "custom-plugin";
    let index = 2;
    while (existingFiles.has(`${stem}.ts`) || existingPlugins.has(`user:${stem}`)) {
      stem = `custom-plugin-${index++}`;
    }
    const filename = `${stem}.ts`;
    beginEdit();
    setEditor({ selectedFile: filename, editorSource: buildStarterPluginTemplate(stem), dirty: true });
    setConfigDraft(null);
    setPluginNotice({
      ok: true,
      text: `已预填最小插件模板 ${filename}，可直接点击 "Verify" → "Save & Hot-Reload"。`,
    });
  };

  const handleDeletePlugin = async () => {
    if (!selectedFile) return;
    const { revision } = draftRef.current!;
    resetVerification();
    try {
      await request(`/api/plugins/file/${encodeURIComponent(selectedFile)}`, { method: "DELETE" });
    } catch (error) {
      if (draftRef.current?.revision === revision) pluginError(error);
      return;
    }
    const draft = draftRef.current;
    // A newer revision can be a clean reread. Only unsaved source or config edits survive.
    const cleared = draft?.editor.selectedFile === selectedFile &&
      (draft.revision === revision || (!draft.editor.dirty && !draft.configDraft));
    if (cleared) {
      draft.revision++;
      draft.editor = { selectedFile: "", editorSource: "", dirty: false, deletedFile: selectedFile };
      draft.configDraft = null;
      draft.pluginNotice = { ok: true, text: `Unmounted and deleted ${selectedFile}.` };
    }
    draft?.onDeleted?.(selectedFile, cleared);
    await refreshMetadata();
  };

  return (
    <div className="plugins-pane">
      <div className="plugins-list">
        <div className="section-label">Mounted Kernel Plugins</div>
        {plugins.map((p) => {
          const pTools = p.status === "loaded" ? pluginTools.filter((t) => t.pluginName === p.name) : [];
          const pRoutes = p.status === "loaded" ? pluginRoutes.filter((r) => r.pluginName === p.name) : [];
          const pCommands = p.status === "loaded" ? commands.filter((c) => c.pluginName === p.name) : [];
          const pWidgets = p.status === "loaded" ? pluginWidgets.filter((w) => w.pluginName === p.name) : [];
          const pPresets = p.status === "loaded" ? presets.filter((pr) => pr.pluginName === p.name) : [];
          const hasCapabilities = pTools.length + pRoutes.length + pCommands.length + pWidgets.length + pPresets.length > 0;
          return (
          <div key={p.name} className={`plugin-card ${p.status}`}>
            <div className="plugin-card-head">
              <strong>{p.name}</strong>
              <span className={`badge ${p.status === "error" ? "badge-err" : p.status === "disabled" ? "badge-disabled" : ""}`}>{p.status}</span>
            </div>
            {p.description && <div className="plugin-desc">{p.description}</div>}
            {!!p.dependencies?.length && <div className="plugin-meta">依赖 {p.dependencies.join(", ")}</div>}
            <div className="plugin-meta plugin-controls">
              <span>disposables: {p.disposablesCount}</span>
              {p.name.startsWith("core:") ? <span>内置核心</span> : p.filePath && (
                <button className="btn" data-action="toggle-plugin" disabled={updatingPlugin}
                  onClick={() => void updatePlugin(p.name, "enabled", p.status === "disabled")}>
                  {p.status === "disabled" ? "启用" : "禁用"}
                </button>
              )}
            </div>
            {hasCapabilities && (
              <div className="plugin-capabilities">
                {pTools.length > 0 && (
                  <div className="plugin-cap-group">
                    <span className="plugin-cap-label">Tools ({pTools.length})</span>
                    <div className="plugin-cap-list">
                      {pTools.map((t) => (
                        <div key={t.name} className="plugin-cap-pill plugin-cap-tool" data-cap-kind="tool" title={t.description}>
                          <code>{t.name}</code>
                          <span className="plugin-cap-desc">{t.description}</span>
                          <span className="plugin-cap-params">({summarizeToolParams(t.parameters)})</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {pRoutes.length > 0 && (
                  <div className="plugin-cap-group">
                    <span className="plugin-cap-label">Routes ({pRoutes.length})</span>
                    <div className="plugin-cap-list">
                      {pRoutes.map((r) => (
                        <span key={`${r.method} ${r.fullPath}`} className="plugin-cap-pill" data-cap-kind="route">
                          <code>{r.method} {r.fullPath}</code>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {pCommands.length > 0 && (
                  <div className="plugin-cap-group">
                    <span className="plugin-cap-label">Commands ({pCommands.length})</span>
                    <div className="plugin-cap-list">
                      {pCommands.map((c) => (
                        <span key={c.name} className="plugin-cap-pill" data-cap-kind="command" title={c.description}>
                          <code>/{c.name}</code>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {pWidgets.length > 0 && (
                  <div className="plugin-cap-group">
                    <span className="plugin-cap-label">Widgets ({pWidgets.length})</span>
                    <div className="plugin-cap-list">
                      {pWidgets.map((w) => (
                        <span key={w.id} className="plugin-cap-pill" data-cap-kind="widget">
                          {w.title} [{w.slot}]
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {pPresets.length > 0 && (
                  <div className="plugin-cap-group">
                    <span className="plugin-cap-label">Presets ({pPresets.length})</span>
                    <div className="plugin-cap-list">
                      {pPresets.map((pr) => (
                        <span key={pr.id} className="plugin-cap-pill" data-cap-kind="preset">
                          {pr.name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {p.error && <div className="plugin-err">{p.error}</div>}
          </div>
          );
        })}

        <div className="section-label" style={{ marginTop: 16 }}>
          Local Files (`plugins/`)
        </div>
        <div className="file-list">
          {pluginFiles.map((f) => (
            <button
              key={f.filename}
              className={`file-item ${selectedFile === f.filename ? "active" : ""}`}
              onClick={() => void openPluginFile(f.filename)}
            >
              {f.filename}
            </button>
          ))}
        </div>

        <div className="new-plugin-row">
          <select className="template-select" aria-label="插件模板" value={template}
            onChange={e => setTemplate(e.target.value as keyof typeof PLUGIN_TEMPLATES)}>
            <option value="command">自定义命令</option>
            <option value="routing">智能路由策略</option>
            <option value="widget">UI 插槽挂件</option>
          </select>
          <input
            value={newFilename}
            onChange={(e) => setNewFilename(e.target.value)}
            placeholder="my-plugin.ts"
          />
          <button className="btn" onClick={() => void handleCreateNewPlugin()}>
            + Draft
          </button>
        </div>
      </div>

      <div className="plugin-editor">
        <div className="editor-toolbar">
          <div className="editor-title-group">
            <strong className="editor-filename" title={selectedFile || undefined}>
              {selectedFile || "Select or draft a plugin"}
            </strong>
            {hasConfig && (
              <div className="editor-tabs" role="tablist" aria-label="编辑器视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "code"}
                  className={`editor-tab${activeTab === "code" ? " active" : ""}`}
                  onClick={() => setEditorTab("code")}
                >
                  源码
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "config"}
                  className={`editor-tab${activeTab === "config" ? " active" : ""}`}
                  onClick={() => setEditorTab("config")}
                >
                  JSON 配置
                </button>
              </div>
            )}
          </div>
          <div className="editor-actions">
            <button
              className="toolbar-btn"
              data-action="new-plugin-template"
              title="新建插件模板"
              onClick={handleNewPluginTemplate}
            >
              <Icon name="plus" />
              <span>模板</span>
            </button>
            <label className="checkbox-label" title="出错时自动回滚 (Rollback on error)">
              <input
                type="checkbox"
                checked={rollbackOnError}
                onChange={(e) => setRollbackOnError(e.target.checked)}
              />
              <span>Rollback</span>
            </label>
            <span className="toolbar-sep" aria-hidden="true" />
            <button
              className="toolbar-btn"
              data-action="verify-plugin"
              title="Verify plugin"
              disabled={!selectedFile || verifyingPlugin}
              onClick={() => void handleVerifyPlugin()}
            >
              <Icon name="verify" />
              <span>{verifyingPlugin ? "Verifying..." : "Verify"}</span>
            </button>
            <button
              className="toolbar-btn toolbar-btn-primary btn-primary"
              hidden={activeTab !== "code"}
              title="Save & Hot-Reload"
              disabled={!selectedFile || protectedFile}
              onClick={() => void handleSavePlugin()}
            >
              <Icon name="reload" />
              <span>Save &amp; Hot-Reload</span>
            </button>
            {hasConfig && selectedPlugin && (
              <button
                className="toolbar-btn toolbar-btn-primary"
                data-action="save-config"
                hidden={activeTab !== "config"}
                title="保存 JSON 配置"
                disabled={updatingPlugin}
                onClick={() => saveConfig(selectedPlugin)}
              >
                <Icon name="save" />
                <span>保存配置</span>
              </button>
            )}
            <button
              className="toolbar-btn toolbar-btn-danger btn-danger"
              title="Delete plugin"
              aria-label="Delete"
              disabled={!selectedFile}
              onClick={() => void handleDeletePlugin()}
            >
              <Icon name="delete" />
            </button>
          </div>
        </div>

        {pluginNotice && (
          <div className={`notice ${pluginNotice.ok ? "notice-ok" : "notice-err"}`}>
            {pluginNotice.text}
          </div>
        )}

        {hasConfig && selectedPlugin && (
          <div className={`plugin-config-box${activeTab !== "config" ? " is-hidden" : ""}`}>
            <label htmlFor="plugin-config">JSON 配置 · {selectedPlugin}</label>
            <HighlightedEditor
              id="plugin-config"
              className="config-editor"
              wrapClassName="config-editor-wrap"
              language="json"
              spellCheck={false}
              rows={8}
              value={configText}
              onChange={e => { beginEdit(); setConfigDraft({name: selectedPlugin, text: e.target.value}); }}
            />
          </div>
        )}
        <HighlightedEditor
          className="code-editor"
          wrapClassName={`code-editor-wrap${activeTab !== "code" ? " is-hidden" : ""}`}
          language={inferLanguageFromFilename(selectedFile)}
          readOnly={protectedFile}
          value={editorSource}
          onChange={(e) => { beginEdit(); setEditor({ selectedFile, editorSource: e.target.value, dirty: true }); }}
          spellCheck={false}
          placeholder="Select a plugin file on the left to inspect or live-edit..."
        />
      </div>
    </div>
  );
}
