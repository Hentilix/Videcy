import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  AgentPreset, PluginHookSummary, PluginStatus, PluginVerifyResult, PluginWidgetSummary, RegisteredPluginRoute, ToolMetadata,
} from "../core/types";
import type { SettingsTab } from "../core/settings-schema";
import { Markdown, sanitizeLinkUrl } from "./Markdown";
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
  viewMode: "detail" | "developer";
  selectedPluginName: string;
  detailTab: "overview" | "config";
  configDrafts: Map<string, { text: string }>;
  editorTab: "code" | "config";
  editor: { selectedFile: string; editorSource: string; dirty: boolean; stale?: boolean; deletedFile?: string };
  reloadingFile?: string;
  onReloaded?: () => void;
  onDeleted?: (filename: string, cleared: boolean) => void;
  newFilename: string;
  template: keyof typeof PLUGIN_TEMPLATES;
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
  pluginHooks: PluginHookSummary[];
  appVersion: string;
  onOpenSettings: (tab: SettingsTab) => void;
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

const managedSettings = new Map<string, SettingsTab>([
  ["user:personal-agent", "personalAgent"], ["user:channel-bridge", "channels"],
  ["user:people-notes", "people"], ["user:image-gen", "imageGen"], ["user:memory-maintenance", "memory"],
]);
const statusLabel = { loaded: "已启用", disabled: "已禁用", error: "错误" };
const sourceLabel = { core: "核心引擎", builtin: "官方内置", "user-file": "本地单文件", "user-directory": "本地目录" };
const linkLabel = { homepage: "主页", repository: "代码仓库", docs: "文档", issues: "问题反馈" };

function PluginIcon({ plugin }: { plugin: PluginStatus }) {
  if (plugin.icon) return <span aria-hidden="true">{plugin.icon}</span>;
  return <Icon name={plugin.sourceType === "core" ? "artifacts" : plugin.directorySlug ? "files" : "plugin"} />;
}

function StatusBadge({ status }: { status: PluginStatus["status"] }) {
  return <span className={"badge" + (status === "error" ? " badge-err" : status === "disabled" ? " badge-disabled" : "")}>
    {statusLabel[status]}
  </span>;
}

function PluginConfig({ plugin, text, change, save, busy, onOpenSettings }: {
  plugin: PluginStatus; text: string; change: (text: string) => void;
  save: (config: object) => void; busy: boolean; onOpenSettings: Props["onOpenSettings"];
}) {
  const [raw, setRaw] = useState(false);
  const tab = managedSettings.get(plugin.name);
  if (tab) return <section><p>此插件由设置中心统一管理，修改后会同步生效。</p>
    <button className="btn" onClick={() => onOpenSettings(tab)}>前往设置中心</button></section>;

  let config: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) config = value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const form = !!plugin.configSchema?.length && !raw && !!config;
  return <form className="plugin-config-form" onSubmit={e => { e.preventDefault(); if (config) save(config); }}>
    {!!plugin.configSchema?.length && <button className="btn" type="button" disabled={!config}
      onClick={() => setRaw(form)}>{form ? "原始 JSON" : "表单配置"}</button>}
    {form ? plugin.configSchema!.map(field => {
      const value = config![field.key] ?? field.default;
      const update = (next: unknown) => change(JSON.stringify({ ...config, [field.key]: next }, null, 2));
      return <label key={field.key}>
        <span>{field.label}{field.description && <small>{field.description}</small>}</span>
        {field.type === "boolean" ? <input type="checkbox" checked={!!value} onChange={e => update(e.target.checked)} />
          : field.type === "select" ? <select value={String(value ?? "")} onChange={e => update(e.target.value)}>
            {field.options?.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          : field.type === "string[]" ? <textarea value={Array.isArray(value) ? value.join("\n") : ""}
            onChange={e => update(e.target.value.split("\n"))} />
          : <input type={field.type === "number" ? "number" : "text"} required={field.type === "number" && value === ""} value={String(value ?? "")}
              min={field.min} max={field.max} step="any" onChange={e =>
                update(field.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value)} />}
      </label>;
    }) : <textarea aria-label="配置 JSON" spellCheck={false} rows={14} value={text} onChange={e => change(e.target.value)} />}
    {!config && <div role="alert" className="plugin-err">配置必须是有效的 JSON 对象</div>}
    <button className="btn btn-primary" type="submit" data-action="save-detail-config" disabled={busy || !config}>保存配置</button>
  </form>;
}

function PluginOverview({ plugin, catalog }: { plugin: PluginStatus; catalog: Props }) {
  const { name, loadedAt, hasReadme } = plugin;
  const { request } = catalog;
  const [readme, setReadme] = useState<string | null>();
  const [error, setError] = useState("");
  const readId = useRef(0);
  useEffect(() => {
    const id = ++readId.current;
    setError("");
    setReadme(undefined);
    if (hasReadme) {
      void request("/api/plugins/" + encodeURIComponent(name) + "/readme")
        .then(res => res.json()).then(data => {
          if (id === readId.current) setReadme(data.source === "none" ? null : data.readme);
        }, err => { if (id === readId.current) setError(String(err)); });
    }
    return () => { readId.current++; };
  }, [request, name, loadedAt, hasReadme]);
  const owned = (item: { pluginName?: string }) => plugin.status === "loaded" && item.pluginName === name;
  const tools = catalog.pluginTools.filter(owned);
  const commands = catalog.commands.filter(owned);
  const presets = catalog.presets.filter(owned);
  const routes = catalog.pluginRoutes.filter(owned);
  const widgets = catalog.pluginWidgets.filter(owned);
  const hooks = catalog.pluginHooks.filter(owned);
  const groups = [
    ["工具", tools.map(t => <div data-cap-kind="tool" key={t.name}>
      <code>{t.name}</code><span>{t.description}</span>
      <small>参数 · {summarizeToolParams(t.parameters)}{Array.isArray(t.parameters.required) && t.parameters.required.length > 0 && "（* 必填）"}</small>
    </div>)],
    ["命令", commands.map(c => <div data-cap-kind="command" key={c.name}><code>/{c.name}</code><span>{c.description}</span></div>)],
    ["预设", presets.map(p => <div data-cap-kind="preset" key={p.id}>
      <strong>{p.name}</strong><span>{p.description}</span>{p.goodAt && <small>擅长 · {p.goodAt}</small>}
    </div>)],
    ["路由", routes.map(r => <div data-cap-kind="route" key={r.method + r.fullPath}><code>{r.method} {r.fullPath}</code></div>)],
    ["挂件", widgets.map(w => <div data-cap-kind="widget" key={w.id}>{w.title} [{w.slot}]</div>)],
    ["运行钩子", hooks.map((h, i) => <div data-cap-kind="hook" key={i}>
      {h.stage === "beforeRun" ? "对话前拦截" : "回复后处理"} · 优先级 {h.priority}
    </div>)],
  ] as const;
  const links = (Object.keys(linkLabel) as (keyof typeof linkLabel)[]).flatMap(key => {
    const value = plugin.links?.[key];
    const href = value && sanitizeLinkUrl(value);
    return href ? [<a key={key} href={href} target="_blank" rel="noopener noreferrer">{linkLabel[key]}</a>] : [];
  });
  return <>
    <section><h3>核心能力</h3>
      {groups.some(([, items]) => items.length) ? <div className="plugin-cap-grid">
        {groups.map(([title, items]) => items.length > 0 && <div key={title}><h4>{title}</h4>{items}</div>)}
      </div> : <p>{plugin.status === "disabled" ? "启用后查看激活能力" : plugin.status === "error"
        ? "加载失败，请检查错误信息后重载。" : "插件已启用，当前没有可展示的注册项。"}</p>}
    </section>
    <section className="plugin-readme"><h3>使用说明</h3>
      {error ? <p className="plugin-err">{error}</p> : hasReadme && readme === undefined ? <p>正在读取说明…</p>
        : readme ? <Markdown text={readme} /> : <div className="plugin-guide">
          <p>{plugin.description || "此插件未提供 README。"}</p>
          {plugin.status === "disabled" && <p>启用插件后即可查看可用功能。</p>}
          {!!commands.length && <p>在对话输入框中输入 <code>/{commands[0].name}</code> 调用命令。</p>}
          {!!tools.length && <p>可在对话中请求助手使用 <code>{tools[0].name}</code>，并提供上方标注的必填参数。</p>}
          {!!presets.length && <p>在会话预设中选择「{presets[0].name}」。</p>}
          {!!hooks.length && <p>运行钩子随对话自动执行。</p>}
          {!!widgets.length && <p>在 {widgets[0].slot} 插槽查看「{widgets[0].title}」。</p>}
          {!!routes.length && <p>通过上方列出的 HTTP 方法与路径访问插件路由。</p>}
        </div>}
    </section>
    <section><h3>插件信息</h3><dl className="plugin-meta-grid">
      <dt>来源</dt><dd>{sourceLabel[plugin.sourceType!]} {plugin.filename ?? plugin.directorySlug}</dd>
      {plugin.category && <><dt>分类</dt><dd>{plugin.category}</dd></>}
      {!!plugin.dependencies?.length && <><dt>依赖</dt><dd>{plugin.dependencies.map(dep => {
        const dependency = catalog.plugins.find(p => p.name === dep);
        return <span key={dep}>{dep} · {dependency ? statusLabel[dependency.status] : "未安装"}</span>;
      })}</dd></>}
      {!!links.length && <><dt>相关链接</dt><dd>{links}</dd></>}
    </dl></section>
  </>;
}

export function PluginStudio(props: Props) {
  const { draftRef, plugins, pluginFiles, configs, refreshMetadata, request, onOpenSettings } = props;
  const [viewMode, setViewMode] = useState<StudioDraft["viewMode"]>(() => draftRef.current?.viewMode ?? "detail");
  const [selectedPluginName, setSelectedPluginName] = useState(() => draftRef.current?.selectedPluginName ?? "");
  const [detailTab, setDetailTab] = useState<StudioDraft["detailTab"]>(() => draftRef.current?.detailTab ?? "overview");
  const [configDrafts, setConfigDrafts] = useState<StudioDraft["configDrafts"]>(() => draftRef.current?.configDrafts ?? new Map());
  const [editor, setEditor] = useState<StudioDraft["editor"]>(() => draftRef.current?.editor ?? {
    selectedFile: "", editorSource: "", dirty: false,
  });
  const { selectedFile, editorSource, dirty } = editor;
  const [reloadingFile, setReloadingFile] = useState(() => draftRef.current?.reloadingFile);
  const reloading = reloadingFile === selectedFile;
  const [newFilename, setNewFilename] = useState(() => draftRef.current?.newFilename ?? "");
  const [template, setTemplate] = useState<StudioDraft["template"]>(() => draftRef.current?.template ?? "command");
  const [updatingPlugin, setUpdatingPlugin] = useState(false);
  const [verifyingPlugin, setVerifyingPlugin] = useState(false);
  const verifyReqId = useRef(0);
  const pendingReadFileRef = useRef<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState(false);
  const selectedPlugin = pluginFiles.find(f => f.filename === selectedFile)?.pluginName;
  const selectedStatus = plugins.find(p => p.name === selectedPlugin);
  const protectedFile = selectedStatus?.protected;
  const configFor = (name: string) => configDrafts.get(name)?.text ??
    JSON.stringify(Object.hasOwn(configs, name) ? configs[name] : {}, null, 2);
  const configText = selectedPlugin ? configFor(selectedPlugin) : "{}";
  const [rollbackOnError, setRollbackOnError] = useState(() => draftRef.current?.rollbackOnError ?? true);
  const [pluginNotice, setPluginNotice] = useState(() => draftRef.current?.pluginNotice ?? null);
  const [editorTab, setEditorTab] = useState<StudioDraft["editorTab"]>(() => draftRef.current?.editorTab ?? "code");
  const hasConfig = Boolean(selectedPlugin && !selectedPlugin.startsWith("core:"));
  const activeTab = hasConfig ? editorTab : "code";

  useLayoutEffect(() => () => { verifyReqId.current++; pendingReadFileRef.current = null; }, []);

  const pluginError = (error: unknown) => setPluginNotice({ ok: false, text: error instanceof Error ? error.message : String(error) });

  const resetVerification = (filename: string | null = null, automatic = false) => {
    verifyReqId.current++;
    pendingReadFileRef.current = filename;
    setPendingSelection(filename !== null && !automatic);
    setVerifyingPlugin(false);
    setPluginNotice(null);
  };

  // Reload and DELETE can outlive this mount. Notify only the current editor.
  useLayoutEffect(() => {
    const draft: StudioDraft = {
      revision: draftRef.current?.revision ?? 0,
      viewMode, selectedPluginName, detailTab, configDrafts, editorTab,
      editor, reloadingFile, newFilename, template, rollbackOnError, pluginNotice,
      onReloaded() { setReloadingFile(undefined); },
      onDeleted(filename, cleared) {
        const reading = pendingReadFileRef.current;
        if (reading === filename || (cleared && !reading)) resetVerification();
        if (!cleared) return;
        setEditor(draft.editor);
        setConfigDrafts(draft.configDrafts);
        setPluginNotice(draft.pluginNotice);
      },
    };
    draftRef.current = draft;
    return () => { delete draft.onDeleted; delete draft.onReloaded; };
  }, [draftRef, viewMode, selectedPluginName, detailTab, configDrafts, editorTab, editor, reloadingFile, newFilename, template, rollbackOnError, pluginNotice]);

  const beginEdit = () => {
    draftRef.current!.revision++;
    resetVerification();
  };

  // Each edit has a distinct identity, even if the user types the same JSON again.
  const editConfig = (name: string, text: string) => {
    draftRef.current!.revision++;
    // Reading source no longer replaces config, so let a pending reread finish.
    if (pendingReadFileRef.current !== selectedFile) resetVerification();
    setConfigDrafts(prev => new Map(prev).set(name, { text }));
  };

  const clearSubmittedConfig = (name: string) => {
    setConfigDrafts(prev => {
      if (!prev.has(name) || prev.get(name) !== configDrafts.get(name)) return prev;
      const next = new Map(prev);
      next.delete(name);
      return next;
    });
  };

  const openPluginFile = async (filename: string, automatic = false) => {
    // A file-list click or direct editor entry must wait for the same POST as automatic reads.
    if (filename === reloadingFile) {
      if (filename !== selectedFile) {
        beginEdit();
        setEditor({ selectedFile: filename, editorSource: "", dirty: false, stale: true });
      }
      return;
    }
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
      setEditor(next);
    } catch (error) {
      if (requestId !== verifyReqId.current) return;
      pendingReadFileRef.current = null;
      setPendingSelection(false);
      pluginError(error);
    }
  };

  useLayoutEffect(() => {
    if (viewMode !== "developer" || selectedFile || dirty || pendingSelection || pendingReadFileRef.current) return;
    // The DELETE response can arrive before the refreshed file list.
    const first = pluginFiles.find(file => file.filename !== editor.deletedFile);
    if (first) void openPluginFile(first.filename, true);
  }, [viewMode, selectedFile, dirty, editor.deletedFile, pluginFiles, pendingSelection]);

  useLayoutEffect(() => {
    if (viewMode === "developer" && editor.stale && !reloading && !dirty && !pendingReadFileRef.current)
      void openPluginFile(selectedFile, true);
  }, [viewMode, editor, reloading]);

  const updatePlugin = async (name: string, field: "enabled" | "config", value: unknown) => {
    setUpdatingPlugin(true);
    if (pendingReadFileRef.current !== selectedFile) resetVerification();
    try {
      await request(`/api/plugins/${encodeURIComponent(name)}/${field}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: value }),
      });
      if (field === "config") {
        if (draftRef.current?.configDrafts.get(name) !== configDrafts.get(name)) return;
        clearSubmittedConfig(name);
      }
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

  const handleSavePlugin = async (overwrite = false) => {
    const filename = selectedFile.trim();
    if (!filename || draftRef.current!.reloadingFile === filename || (editor.stale && !overwrite)) return;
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
        setEditor(current => current === editor ? { ...current, dirty: false, stale: false } : current);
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
    setPluginNotice({
      ok: true,
      text: `已预填最小插件模板 ${filename}，可直接点击 "Verify" → "Save & Hot-Reload"。`,
    });
  };

  const handleDeletePlugin = async (filename: string) => {
    const { revision } = draftRef.current!;
    const name = pluginFiles.find(file => file.filename === filename)?.pluginName;
    resetVerification();
    try {
      await request(`/api/plugins/file/${encodeURIComponent(filename)}`, { method: "DELETE" });
    } catch (error) {
      if (viewMode === "detail") throw error;
      if (draftRef.current?.revision === revision) pluginError(error);
      return;
    }
    const draft = draftRef.current;
    // A newer revision can be a clean reread. Only unsaved source or config edits survive.
    const cleared = draft?.editor.selectedFile === filename &&
      (draft.revision === revision || (!draft.editor.dirty && !(name && draft.configDrafts.has(name))));
    if (cleared) {
      draft.revision++;
      draft.editor = { selectedFile: "", editorSource: "", dirty: false, deletedFile: filename };
      if (name) {
        draft.configDrafts = new Map(draft.configDrafts);
        draft.configDrafts.delete(name);
      }
      draft.pluginNotice = { ok: true, text: `Unmounted and deleted ${filename}.` };
    }
    draft?.onDeleted?.(filename, cleared);
    if (viewMode === "developer") await refreshMetadata();
  };

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const filtered = plugins.filter(p =>
    (filter === "all" || p.status === filter || p.sourceType === filter ||
      (filter === "local" && p.sourceType?.startsWith("user-"))) &&
    [p.name, p.displayName, p.description, p.author, p.category].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
  const current = filtered.find(p => p.name === selectedPluginName) ??
    filtered.find(p => p.sourceType !== "core" && p.status === "loaded") ?? filtered[0];
  useLayoutEffect(() => {
    if (viewMode === "detail" && current && current.name !== selectedPluginName) {
      setSelectedPluginName(current.name);
      setDetailTab("overview");
    }
  }, [current, selectedPluginName, viewMode]);

  function enterDeveloper(filename?: string) {
    setViewMode("developer");
    setConfirmDelete(undefined);
    setPluginNotice(null);
    if (filename) {
      setEditorTab("code");
      if (filename !== selectedFile || !dirty) void openPluginFile(filename);
    }
  }

  async function manage(plugin: PluginStatus, action: "delete" | "reload" | "open") {
    setUpdatingPlugin(true);
    setConfirmDelete(undefined);
    resetVerification();
    try {
      if (action === "open") {
        await request("/api/system/open-editor", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pluginName: plugin.name }) });
      } else if (action === "reload") {
        // Disk can already differ, even when setup fails and the POST returns 422.
        const draft = draftRef.current!;
        draft.reloadingFile = plugin.filename;
        setReloadingFile(plugin.filename);
        if (plugin.filename === draft.editor.selectedFile) {
          draft.editor = { ...draft.editor, stale: true, editorSource: draft.editor.dirty ? draft.editor.editorSource : "" };
          setEditor(draft.editor);
        }
        await request("/api/plugins/" + encodeURIComponent(plugin.name) + "/reload", { method: "POST" });
        setPluginNotice({ ok: true, text: plugin.name + " 已重载" });
      } else {
        if (plugin.filename) await handleDeletePlugin(plugin.filename);
        else await request("/api/plugins/dir/" + encodeURIComponent(plugin.directorySlug!), { method: "DELETE" });
        clearSubmittedConfig(plugin.name);
      }
    } catch (error) {
      pluginError(error);
    } finally {
      if (action === "reload" && plugin.filename) {
        const draft = draftRef.current!;
        delete draft.reloadingFile;
        draft.onReloaded?.();
      }
      if (action !== "open") await refreshMetadata();
      setUpdatingPlugin(false);
    }
  }

  if (viewMode === "detail") {
    const p = current;
    const local = p && p.sourceType !== "core";
    const toggle = (plugin: PluginStatus) => <button className="btn" data-action="toggle-plugin"
      disabled={updatingPlugin} onClick={() => void updatePlugin(plugin.name, "enabled", plugin.status === "disabled")}>
      {plugin.status === "disabled" ? "启用" : "禁用"}
    </button>;
    const overview = !local || detailTab === "overview";
    return <div className="plugins-pane plugin-center">
      <div className="plugins-list">
        <div className="plugin-catalog-tools">
          <div><h2>插件中心</h2><button className="btn" data-action="toggle-dev-mode"
            onClick={() => enterDeveloper()}><Icon name="terminal" />开发者工作台</button></div>
          <div><input type="search" aria-label="搜索插件" placeholder="搜索插件" value={query}
            onChange={e => { setQuery(e.target.value); setConfirmDelete(undefined); }} />
            <select aria-label="筛选插件" value={filter} onChange={e => { setFilter(e.target.value); setConfirmDelete(undefined); }}>
              <option value="all">全部</option><option value="loaded">已启用</option><option value="disabled">已禁用</option>
              <option value="builtin">官方内置</option><option value="local">本地用户</option>
            </select></div>
        </div>
        {!filtered.length && <p>没有匹配的插件</p>}
        {filtered.map(item => <div key={item.name} className={`plugin-card ${item.status}${item === p ? " active" : ""}`}>
          <button className="plugin-select" aria-pressed={item === p} onClick={() => {
            setSelectedPluginName(item.name);
            setConfirmDelete(undefined);
            setDetailTab("overview");
            setPluginNotice(null);
          }}>
            <span className="plugin-card-head"><PluginIcon plugin={item} /><strong>{item.name}</strong></span>
            {item.displayName && <span>{item.displayName}</span>}
            <span className="plugin-badges">{item.sourceType?.startsWith("user-") ? "本地插件" : sourceLabel[item.sourceType!]}
              <StatusBadge status={item.status} /></span>
            {item.description && <span className="plugin-desc">{item.description}</span>}
          </button>
          {item.sourceType !== "core" && item.filePath && toggle(item)}
        </div>)}
      </div>
      {p ? <div className="plugin-detail" key={p.name}>
        <header className="plugin-detail-header">
          <div className="plugin-detail-icon"><PluginIcon plugin={p} /></div>
          <div><h2>{p.displayName || p.name}</h2>
            {p.displayName && <code>{p.name}</code>}
            <div className="plugin-badges"><StatusBadge status={p.status} />
              <span>{p.version || "未标注版本"}</span><span>{sourceLabel[p.sourceType!]}</span>
              {p.author && <span>{p.author}</span>}
            </div>
          </div>
        </header>
        {p.description && <p>{p.description}</p>}
        {p.error && <div className="notice notice-err" role="alert">{p.error}</div>}
        {local && p.filePath && <div className="plugin-detail-actions">
          {toggle(p)}
          {p.status !== "disabled" && <button className="btn" data-action="reload-plugin" disabled={updatingPlugin || !!reloadingFile}
            onClick={() => void manage(p, "reload")}><Icon name="reload" />重载</button>}
          {p.filename && <button className="btn" data-action="enter-dev-studio" onClick={() => enterDeveloper(p.filename)}>
            <Icon name="edit" />编辑源码</button>}
          <button className="btn" data-action="open-external-editor" disabled={updatingPlugin}
            onClick={() => void manage(p, "open")}><Icon name="expand" />在外部编辑器打开</button>
          {!p.protected && p.sourceType?.startsWith("user-") && (confirmDelete === p.name ?
            <div data-confirm-delete-plugin={p.name}>删除此插件及其配置？
              <button className="btn" onClick={() => setConfirmDelete(undefined)}>取消</button>
              <button className="btn btn-danger" disabled={updatingPlugin} onClick={() => void manage(p, "delete")}>确认删除</button>
            </div> : <button className="btn btn-danger" data-action="delete-plugin" disabled={updatingPlugin}
              onClick={() => setConfirmDelete(p.name)}>删除</button>)}
        </div>}
        {pluginNotice && <div className={"notice " + (pluginNotice.ok ? "notice-ok" : "notice-err")}>{pluginNotice.text}</div>}
        <div className="plugin-detail-tabs">
          <button aria-pressed={overview} onClick={() => setDetailTab("overview")}>概览与说明</button>
          {local && <button aria-pressed={!overview} onClick={() => setDetailTab("config")}>配置管理</button>}
        </div>
        {overview ? <PluginOverview plugin={p} catalog={props} /> :
          <PluginConfig plugin={p} text={configFor(p.name)} busy={updatingPlugin} onOpenSettings={onOpenSettings}
            change={value => editConfig(p.name, value)}
            save={value => void updatePlugin(p.name, "config", value)} />}
      </div> : <div className="plugin-detail">请选择插件</div>}
    </div>;
  }

  return (
    <div className="plugins-pane">
      <div className="plugins-list">
        <button className="btn" data-action="exit-dev-studio" onClick={() => {
          resetVerification();
          if (selectedPlugin) setSelectedPluginName(selectedPlugin);
          setFilter("all");
          setQuery("");
          setDetailTab("overview");
          setViewMode("detail");
        }}><Icon name="back" />返回插件详情</button>
        <div className="section-label">
          本地文件 · Videcy {props.appVersion}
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
              disabled={!selectedFile || verifyingPlugin || (editor.stale && !dirty)}
              onClick={() => void handleVerifyPlugin()}
            >
              <Icon name="verify" />
              <span>{verifyingPlugin ? "Verifying..." : "Verify"}</span>
            </button>
            <button
              className="toolbar-btn toolbar-btn-primary btn-primary btn-curtain"
              hidden={activeTab !== "code"}
              title="Save & Hot-Reload"
              disabled={!selectedFile || protectedFile || editor.stale || reloading}
              onClick={() => void handleSavePlugin()}
            >
              <Icon name="reload" />
              <span>Save &amp; Hot-Reload</span>
            </button>
            {hasConfig && selectedPlugin && (
              <button
                className="toolbar-btn toolbar-btn-primary btn-curtain"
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
              onClick={() => void handleDeletePlugin(selectedFile)}
            >
              <Icon name="delete" />
            </button>
          </div>
        </div>

        {reloading && <div className="notice" role="status">正在重载插件…</div>}
        {!reloading && editor.stale && dirty && (
          <div className="notice notice-err" role="alert">
            当前显示的是重载前的本地草稿，磁盘源码可能已更改。
            <button className="btn" onClick={() => void openPluginFile(selectedFile)}>丢弃草稿并读取磁盘</button>
            {!protectedFile && <button className="btn btn-danger" onClick={() => void handleSavePlugin(true)}>用草稿覆盖磁盘</button>}
          </div>
        )}

        {!pluginNotice && selectedStatus?.error && <div className="notice notice-err" role="alert">{selectedStatus.error}</div>}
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
              onChange={e => editConfig(selectedPlugin, e.target.value)}
            />
          </div>
        )}
        <HighlightedEditor
          className="code-editor"
          wrapClassName={`code-editor-wrap${activeTab !== "code" ? " is-hidden" : ""}`}
          language={inferLanguageFromFilename(selectedFile)}
          readOnly={protectedFile || (editor.stale && !dirty)}
          value={editorSource}
          onChange={(e) => { beginEdit(); setEditor({ ...editor, editorSource: e.target.value, dirty: true }); }}
          spellCheck={false}
          placeholder="Select a plugin file on the left to inspect or live-edit..."
        />
      </div>
    </div>
  );
}
