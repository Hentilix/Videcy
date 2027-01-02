import {DataSection} from "./sections/DataSection";
import {NetworkSection} from "./sections/NetworkSection";
import {VoiceSection} from "./sections/VoiceSection";
import {Icon} from "../icons";
import {t} from "../i18n";
import {ThemesSection} from "./sections/ThemesSection";
import {TokenSavingsSection} from "./sections/TokenSavingsSection";
import { useLayoutEffect, useRef, useState } from "react";
import type { PromptTemplate, SettingsNamespace, SettingsResetRequest } from "../../core/types";
import { searchSettingItems, SETTINGS_ITEM_REGISTRY, type SettingsTab } from "../../core/settings-schema";
import type { SettingsModalProps } from "../SettingsModal";
import {createLazy, LazyPanelBoundary} from "../LazyPanel";
import { resource, InlineConfirm, PreferenceContext } from "./controls";
import { GeneralSection } from "./sections/GeneralSection";
import { ChatSection } from "./sections/ChatSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { PromptsSection } from "./sections/PromptsSection";
import { SecretsSection } from "./sections/SecretsSection";
import { AboutSection } from "./sections/AboutSection";
import { ProvidersSection } from "./sections/ProvidersSection";
import { ProviderDetailView } from "./sections/ProviderDetailView";
import { HooksSection } from "./sections/HooksSection";
import { MemorySection } from "./sections/MemorySection";
import { UsageSection } from "./sections/UsageSection";
import { KeybindingsSection } from "./sections/KeybindingsSection";

import { SkillsSection } from "./sections/SkillsSection";
import { PluginsSection } from "./sections/PluginsSection";
import { SchedulerSection } from "./sections/SchedulerSection";
import { McpSection } from "./sections/McpSection";
import { WebSearchSection } from "./sections/WebSearchSection";
import { GitSection } from "./sections/GitSection";
import { RemoteHostsSection } from "./sections/RemoteHostsSection";
import { ProjectsSection } from "./sections/ProjectsSection";
import { AgentsSection } from "./sections/AgentsSection";
const Channels = createLazy(()=>import("./sections/ChannelsSection"));
const PersonalAgent = createLazy(()=>import("./sections/PersonalAgentSection"));
const ImageGen = createLazy(()=>import("./sections/ImageGenSection"));
const People = createLazy(()=>import("./sections/PeopleSection"));
function PluginGateCard({name,enable}:{name:string;enable:()=>void}){
  return <div className="setting-row"><span>{name} 插件未启用</span>
    <button className="btn" data-enable-plugin={name} onClick={enable}>启用插件</button></div>
}
const MORE_TABS = new Set<SettingsTab>([
  "channels",
  "personalAgent",
  "imageGen","people","network","data",
  "prompts",
  "memory",
  "plugins",
  "hooks",
  "webSearch",
  "git",
  "tokenSavings",
  "secrets",
  "usage",
]);
const tabs: Record<SettingsTab, string> = {
  channels:"渠道桥",
  personalAgent:"个人代理",
  people:"联系人", imageGen:"图像生成",
  network:"网络",data:"数据",
  general: "通用",
  chat: "聊天",
  appearance: "外观",
  themes:"配色方案", voice:"语音", tokenSavings:"Token 节省",
  providers: "提供商",
  agents: "智能体团队",
  projects: "项目",
  remoteHosts: "远程主机",
  skills: "技能",
  mcp: "MCP",
  scheduler: "定时任务",
  plugins: "插件",
  webSearch: "网络搜索",
  git: "Git",
  prompts: "提示词模板",
  secrets: "密钥",
  memory: "记忆",
  hooks: "钩子",
  usage: "使用量",
  keybindings: "快捷键",
  about: "关于 Videcy",
};
const names = Object.keys(tabs) as SettingsTab[];
export type Submit = (write: () => Promise<void>) => Promise<void>;

export function SettingsShell(props: SettingsModalProps) {
  const {
    activeSessionId,
    activeWorkspace,
    resourceVersions,
    onResourceWrite,
    settings,
    loadError,
    onRetry,
    savingProviders,
    backends,
    onClose,
    onNamespaceChange,
    onResetSettings,
    onSectionChange,
    escapeHandlerRef,
  } = props;
  const [tab, setTab] = useState<SettingsTab>(props.initialTab??"general");
  const [path, setPath] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [danger, setDanger] = useState<{ message: string; action: () => void }>();
  const ask = (message: string, action: () => void) => setDanger({ message, action });
  function open(...next: string[]) {
    setPath(next);
    setDanger(undefined);
    setError("");
  }
  const provider = [...(settings?.providers ?? []), ...(settings?.acpProviders ?? [])].find((p) => p.id === path[0]);
  const readOnly = settings?.secretStorage?.ready === false;
  const lang=settings?.general.language??"zh-CN";
  const [detail, setDetail] = useState(!!props.initialTab);
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [template, setTemplate] = useState<PromptTemplate>();
  const [confirm, setConfirm] = useState<"page" | "all">();
  const [focusItem, setFocusItem] = useState("");
  const [resetEpoch, setResetEpoch] = useState(0);
  const searching = !!query.trim();
  const results = searching ? searchSettingItems(query) : [];
  const matchesMore = results.some((item) => MORE_TABS.has(item.tab));
  useLayoutEffect(() => {
    if (MORE_TABS.has(tab) || matchesMore) setMoreOpen(true);
  }, [tab, query, matchesMore]);
  const targets =
    tab === "keybindings"
      ? [{ namespace: "keybindings" as const }, { namespace: "chat" as const, field: "sendShortcut" }]
      : Array.from(
          new Map(
            SETTINGS_ITEM_REGISTRY.filter((item) => item.tab === tab && item.id.includes(".")).map((item) => {
              const [namespace, field] = item.id.split(".");
              return [namespace + "." + field, { namespace: namespace as SettingsNamespace, field }] as const;
            }),
          ).values(),
        );
  const [saving, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(resourceVersions);
  const busy =
    saving ||
    (tab === "memory" && loaded.memories !== resourceVersions.memories) ||
    (tab === "hooks" && loaded.hooks !== resourceVersions.hooks);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    dialog.current!.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  async function submit(write: () => Promise<void>) {
    if (!settings || busy) return;
    setBusy(true);
    setError("");
    try {
      await write();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function navigate(next: SettingsTab, focus = "") {
    open();
    setFilter("");
    setQuery("");
    setFocusItem(focus);
    setTab(next);
    setDetail(true);
    setError("");
    setTemplate(undefined);
    setConfirm(undefined);
  }
  function reset(request: SettingsResetRequest) {
    setConfirm(undefined);
    const resetsProxy =
      ("scope" in request && request.scope === "all") ||
      ("namespace" in request && request.namespace === "network" && (!request.field || request.field === "proxy")) ||
      ("targets" in request && request.targets.some((t) => t.namespace === "network" && (!t.field || t.field === "proxy")));
    void submit(async () => {
      await onResetSettings(request);
      if (resetsProxy) setResetEpoch((n) => n + 1);
    });
  }
  useLayoutEffect(() => {
    escapeHandlerRef.current = () => {
      if (danger) setDanger(undefined);
      else if (confirm) setConfirm(undefined);
      else if (path.length && !query) open(...path.slice(0, -1));
      else if (filter && !query) setFilter("");
      else if (template) setTemplate(undefined);
      else if (query) setQuery("");
      else return false;
      return true;
    };
    return () => {
      escapeHandlerRef.current = null;
    };
  }, [danger, path, filter, confirm, template, query, escapeHandlerRef]);
  useLayoutEffect(() => {
    if (!focusItem) return;
    const find = (id: string) => dialog.current?.querySelector<HTMLElement>('[data-setting="' + id + '"]');
    let row = find(focusItem);
    if (!row && focusItem.startsWith("network.proxy.")) row = find("network.proxy.type") ?? find("network.proxy");
    if (!row) {
      for (let cut = focusItem.lastIndexOf("."); !row && cut > 0; cut = focusItem.lastIndexOf(".", cut - 1)) {
        row = find(focusItem.slice(0, cut));
      }
    }
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLElement>("input,select,textarea")?.focus();
  }, [focusItem]);

  const section = { path, open, submit, ask, sessionId: activeSessionId };
  const enabled = (name: string) => props.plugins.some((p) => p.name === "user:" + name && p.status === "loaded");
  const gate = (name: string, content: React.ReactNode) =>
    enabled(name) ? (
      content
    ) : (
      <PluginGateCard
        name={name}
        enable={() =>
          submit(async () => {
            await resource("plugins/user%3A" + name + "/enabled", {
              method: "PUT",
              body: JSON.stringify({ enabled: true }),
            });
            await props.refreshPlugins();
          })
        }
      />
    );
  const nav = (name: SettingsTab) => (name==="personalAgent"&&!enabled("personal-agent"))||(name==="channels"&&!enabled("channel-bridge"))||(name==="people"&&!enabled("people-notes"))||(name==="imageGen"&&!enabled("image-gen"))?null:(
    <button
      key={name}
      disabled={busy}
      data-settings-tab={name}
      aria-pressed={!searching && tab === name}
      onClick={() => navigate(name)}
    >
      {tabs[name]}
    </button>
  );
  const hits = (
    <>
      {results.map((item) => (
        <button
          key={item.id}
          data-setting-result={item.id}
          className="setting-row"
          onClick={() => navigate(item.tab, item.id)}
        >
          <span>{item.label}</span>
          <span className="settings-row-meta">{tabs[item.tab]}<Icon name="forward" /></span>
        </button>
      ))}
      {!results.length && <p className="settings-empty">{t(lang, "emptySearch")}</p>}
    </>
  );
  const close = (
    <button className="icon-btn" aria-label={t(lang, "closeSettings")} onClick={onClose}>
      <Icon name="close" />
    </button>
  );
  return (
    <div
      className="settings-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="settings-modal"
        data-detail={detail}
        data-searching={searching}
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t(lang,"settings")}
        onKeyDown={(e) => {
          if (e.key !== "Tab") return;
          const nodes = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              "button:enabled,input:enabled,textarea:enabled,select:enabled,summary,a[href]",
            ),
          ).filter((node) => node.getClientRects().length);
          const first = nodes[0],
            last = nodes.at(-1);
          if (
            (e.shiftKey && (e.target === first || e.target === dialog.current)) ||
            (!e.shiftKey && e.target === last)
          ) {
            e.preventDefault();
            (e.shiftKey ? last : first)?.focus();
          }
        }}
      >
        <nav className="settings-nav" aria-label={t(lang, "settingsSections")}>
          <div className="settings-nav-search">
            <h2>{t(lang,"settings")}{close}</h2>
            <input
              data-action="settings-search"
              aria-label={t(lang, "search")}
              placeholder={t(lang,"search")}
              value={query}
              disabled={busy}
              onChange={(e) => {
                open();
                setFilter("");
                setQuery(e.target.value);
                setConfirm(undefined);
                setTemplate(undefined);
                setFocusItem("");
              }}
            />
          </div>
          {names.filter((t) => !MORE_TABS.has(t)).map(nav)}
          <details className="settings-nav-more" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
            <summary>{t(lang, "more")}</summary>
            {names.filter((t) => MORE_TABS.has(t)).map(nav)}
          </details>
        </nav>
        <div className="settings-content">
          <header>
            <button
              className="btn btn-ghost settings-back"
              onClick={() => {
                if (path.length) open(...path.slice(0, -1));
                else if (template) setTemplate(undefined);
                else {
                  setDetail(false);
                  setConfirm(undefined);
                }
              }}
            >
              <Icon name="back" />{t(lang, "back")}
            </button>
            <h2>
              {searching ? (
                t(lang, "searchResults")
              ) : path.length ? (
                <span data-breadcrumb="">
                  <button className="btn btn-ghost" onClick={() => open()}>
                    {tabs[tab]}
                  </button>
                  <Icon name="forward" />
                  {path.length > 1 ? (
                    <>
                      <button className="btn btn-ghost" onClick={() => open(path[0])}>
                        {provider?.name}
                      </button>
                      <Icon name="forward" />
                      <code>{path[1]}</code>
                    </>
                  ) : tab !== "providers" ? (
                    path[0]
                  ) : (
                    (provider?.name ?? t(lang, "newProvider"))
                  )}
                </span>
              ) : template ? (
                <>
                  <button className="btn btn-ghost" onClick={() => setTemplate(undefined)}>
                    {tabs[tab]}
                  </button>
                  <Icon name="forward" />{t(lang, "fillVariables")}
                </>
              ) : (
                tabs[tab]
              )}
            </h2>
            {settings && !readOnly && !searching && targets.length > 0 && (
              <button
                className="btn btn-ghost"
                disabled={busy || !!confirm || !!danger}
                data-action="reset-page"
                onClick={() => setConfirm("page")}
              >
                {t(lang, "resetPage")}
              </button>
            )}
            {close}
          </header>
          {readOnly && <div role="alert" data-settings-locked="">
            <span>{t(lang, "readOnly", { error: settings.secretStorage.error ?? "" })}</span>
            <button className="btn" onClick={onRetry}>{t(lang, "reloadSettings")}</button>
          </div>}
          {danger && (
            <InlineConfirm
              lang={lang}
              label={t(lang, "confirm")}
              message={danger.message}
              onCancel={() => setDanger(undefined)}
              onConfirm={() => {
                setDanger(undefined);
                danger.action();
              }}
            />
          )}
          {confirm && (
            <InlineConfirm
              lang={lang}
              message={t(lang, confirm === "all" ? "resetAllPrompt" : "resetPagePrompt")}
              onCancel={() => setConfirm(undefined)}
              onConfirm={() => reset(confirm === "all" ? { scope: "all" } : { targets })}
            />
          )}
          <fieldset
            key={tab}
            className="settings-body"
            data-section={tab}
            aria-busy={busy}
            disabled={readOnly || busy || !!danger || !!confirm}
          >
            {error && <div role="alert">{error}</div>}
            {!settings &&
              (loadError ? (
                <div role="alert">
                  无法读取设置 · {loadError}
                  <button className="btn" data-action="retry-settings" onClick={onRetry}>
                    重试
                  </button>
                </div>
              ) : (
                <div className="skeleton" />
              ))}
            {settings &&
              (searching ? (
                hits
              ) : (
                <PreferenceContext.Provider
                  value={{
                    settings,
                    reset,
                    change: (ns, patch) => void submit(() => onNamespaceChange(ns, patch)),
                  }}
                >
                  <datalist id="utility-models">
                    {backends.filter(b => !b.id.startsWith("ssh:")).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                    {settings.providers.flatMap((p) =>
                      p.models
                        .filter((m) => m.enabled)
                        .map((m) => <option key={p.id + m.id} value={p.id + "::" + m.id} />),
                    )}
                  </datalist>
                  {tab==="network"&&<NetworkSection resetEpoch={resetEpoch}/>}
                  {tab==="data"&&<DataSection/>}
                  {tab === "general" && <GeneralSection backends={backends} resetAll={() => setConfirm("all")} />}
                  {tab==="channels"&&gate("channel-bridge",<LazyPanelBoundary variant="pane" label="加载渠道桥" onRetry={Channels.reset}>
                    <Channels.Component {...section}/>
                  </LazyPanelBoundary>)}
                  {tab==="personalAgent"&&gate("personal-agent",<LazyPanelBoundary variant="pane" label="加载个人代理" onRetry={PersonalAgent.reset}>
                    <PersonalAgent.Component {...section}/>
                  </LazyPanelBoundary>)}
                  {tab==="imageGen"&&gate("image-gen",<LazyPanelBoundary variant="pane" label="加载图像生成" onRetry={ImageGen.reset}>
                    <ImageGen.Component {...section}/>
                  </LazyPanelBoundary>)}
                  {tab==="people"&&gate("people-notes",<LazyPanelBoundary variant="pane" label="加载联系人" onRetry={People.reset}>
                    <People.Component {...section}/>
                  </LazyPanelBoundary>)}
                  {tab === "skills" && <SkillsSection {...section} />}
                  {tab === "plugins" && (
                    <PluginsSection
                      {...section}
                      studio={props.onOpenPlugins}
                      forge={
                        props.activeSessionReady
                          ? () => {
                              onClose();
                              props.onInsertPrompt("/forge ");
                            }
                          : undefined
                      }
                    />
                  )}
                  {tab === "scheduler" && <SchedulerSection {...section} jump={props.onJump} />}
                  {tab === "mcp" && <McpSection {...section} />}
                  {tab === "webSearch" && <WebSearchSection />}
                  {tab === "git" && <GitSection {...section} />}
                  {tab === "remoteHosts" && <RemoteHostsSection {...section} onChanged={props.onRemoteHostsChanged} />}
                  {tab === "projects" && <ProjectsSection {...section} />}
                  {tab === "agents" && <AgentsSection {...section} backends={backends} />}
                  {tab === "chat" && <ChatSection backends={backends} />}
                  {tab === "appearance" && <AppearanceSection {...section} refresh={props.refreshGroups}/>}
                  {tab==="voice"&&<VoiceSection/>}
                  {tab==="themes"&&<ThemesSection {...section} write={onSectionChange}/>}
                  {tab==="tokenSavings"&&<TokenSavingsSection {...section}/>}
                  {tab === "providers" &&
                    (!path.length ? (
                      <ProvidersSection
                        settings={settings}
                        query={filter}
                        setQuery={setFilter}
                        plugins={props.onOpenPlugins}
                        open={open}
                        onRefreshSettings={props.onRetry}
                      />
                    ) : provider || path[0].startsWith("new-") ? (
                      <ProviderDetailView
                        key={path[0] + provider?.updatedAt}
                        provider={provider}
                        page={path[0]}
                        model={path[1]}
                        open={open}
                        ask={ask}
                        submit={submit}
                        saving={savingProviders.includes(path[0])}
                        write={onSectionChange}
                      />
                    ) : (
                      <p>提供商已移除</p>
                    ))}
                  {tab === "usage" && (
                    <UsageSection
                      providers={settings.providers}
                      open={(id, model) => {
                        navigate("providers");
                        open(id, model);
                      }}
                    />
                  )}
                  {tab === "prompts" && (
                    <PromptsSection
                      {...props}
                      prompts={settings.prompts}
                      submit={submit}
                      template={template}
                      setTemplate={setTemplate}
                    />
                  )}
                  {tab === "secrets" && (
                    <SecretsSection secrets={settings.secrets} submit={submit} onSectionChange={onSectionChange} />
                  )}
                  {tab === "memory" && (
                    <MemorySection gate={gate}
                      ask={ask}
                      setLoaded={setLoaded}
                      revision={resourceVersions.memories}
                      onResourceWrite={onResourceWrite}
                      activeWorkspace={activeWorkspace}
                      submit={submit}
                    />
                  )}
                  {tab === "hooks" && (
                    <HooksSection
                      ask={ask}
                      editor={path[0]}
                      open={(name) => (name ? open(name) : open())}
                      setLoaded={setLoaded}
                      revision={resourceVersions.hooks}
                      onResourceWrite={onResourceWrite}
                      activeWorkspace={activeWorkspace}
                      activeSessionId={activeSessionId}
                      submit={submit}
                    />
                  )}
                  {tab === "keybindings" && <KeybindingsSection />}
                  {tab === "about" && <AboutSection shortcuts={() => navigate("keybindings")} />}
                </PreferenceContext.Provider>
              ))}
          </fieldset>
        </div>
      </div>
    </div>
  );
}
