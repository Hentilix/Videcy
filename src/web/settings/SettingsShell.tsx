import { useLayoutEffect, useRef, useState } from "react";
import type { PromptTemplate, SettingsNamespace, SettingsResetRequest } from "../../core/types";
import { searchSettingItems, SETTINGS_ITEM_REGISTRY, type SettingsTab } from "../../core/settings-schema";
import type { SettingsModalProps } from "../SettingsModal";
import { InlineConfirm, PreferenceContext } from "./controls";
import { GeneralSection } from "./sections/GeneralSection";
import { ChatSection } from "./sections/ChatSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { PromptsSection } from "./sections/PromptsSection";
import { SecretsSection } from "./sections/SecretsSection";
import { AboutSection } from "./sections/AboutSection";
import { ProviderCard, MemorySettings, HookSettings, KeybindingsSection } from "./sections/LegacySections";

const tabs: Record<SettingsTab, string> = {
  general: "通用",
  chat: "聊天",
  appearance: "外观",
  providers: "提供商",
  prompts: "提示词模板",
  secrets: "密钥",
  memory: "记忆",
  hooks: "钩子",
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
  const [tab, setTab] = useState<SettingsTab>("general");
  const [detail, setDetail] = useState(false);
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [template, setTemplate] = useState<PromptTemplate>();
  const [confirm, setConfirm] = useState<"page" | "all">();
  const [focusItem, setFocusItem] = useState("");
  const searching = !!query.trim();
  const results = searching ? searchSettingItems(query) : [];
  const matchesMore = results.some((item) => names.indexOf(item.tab) >= 3);
  useLayoutEffect(() => {
    if (names.indexOf(tab) >= 3 || matchesMore) setMoreOpen(true);
  }, [tab, query, matchesMore]);
  const targets =
    tab === "keybindings"
      ? [{ namespace: "chat" as const, field: "sendShortcut" }]
      : SETTINGS_ITEM_REGISTRY.filter((item) => item.tab === tab && item.id.includes(".")).map((item) => {
          const [namespace, field] = item.id.split(".");
          return { namespace: namespace as SettingsNamespace, field };
        });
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
    void submit(() => onResetSettings(request));
  }
  useLayoutEffect(() => {
    escapeHandlerRef.current = () => {
      if (confirm) setConfirm(undefined);
      else if (template) setTemplate(undefined);
      else if (query) setQuery("");
      else return false;
      return true;
    };
    return () => {
      escapeHandlerRef.current = null;
    };
  }, [confirm, template, query, escapeHandlerRef]);
  useLayoutEffect(() => {
    if (focusItem) {
      const row = dialog.current?.querySelector<HTMLElement>('[data-setting="' + focusItem + '"]');
      row?.scrollIntoView({ block: "center" });
      row?.querySelector<HTMLElement>("input,select")?.focus();
    }
  }, [focusItem]);

  const nav = (name: SettingsTab) => (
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
          {item.label}
          <small>{tabs[item.tab]} ›</small>
        </button>
      ))}
      {!results.length && <p>未找到匹配的设置</p>}
    </>
  );
  const close = (
    <button className="icon-btn" aria-label="关闭设置" onClick={onClose}>
      ×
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
        aria-label="设置中心"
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
        <nav className="settings-nav" aria-label="设置分区">
          <div className="settings-nav-search">
            <h2>设置中心{close}</h2>
            <input
              data-action="settings-search"
              aria-label="搜索设置"
              placeholder="搜索设置"
              value={query}
              disabled={busy}
              onChange={(e) => {
                setQuery(e.target.value);
                setConfirm(undefined);
                setTemplate(undefined);
                setFocusItem("");
              }}
            />
          </div>
          {names.slice(0, 3).map(nav)}
          <details
            className="settings-nav-more"
            open={moreOpen}
            onToggle={(e) => setMoreOpen(e.currentTarget.open)}
          >
            <summary>更多</summary>
            {names.slice(3).map(nav)}
          </details>
        </nav>
        <div className="settings-content">
          <header>
            <button
              className="btn settings-back"
              onClick={() => {
                if (template) setTemplate(undefined);
                else {
                  setDetail(false);
                  setConfirm(undefined);
                }
              }}
            >
              ‹ 返回
            </button>
            <h2>
              {searching ? (
                "搜索结果"
              ) : template ? (
                <>
                  <button className="btn" onClick={() => setTemplate(undefined)}>
                    {tabs[tab]}
                  </button>{" "}
                  › 填写变量
                </>
              ) : (
                tabs[tab]
              )}
            </h2>
            {settings && !searching && targets.length > 0 && (
              <button
                className="btn"
                disabled={busy || !!confirm}
                data-action="reset-page"
                onClick={() => setConfirm("page")}
              >
                恢复本页默认
              </button>
            )}
            {close}
          </header>
          {confirm && (
            <InlineConfirm
              message={confirm === "all" ? "恢复全部偏好？将保留密钥、提供商、模板和会话。" : "恢复本页所有默认设置？"}
              onCancel={() => setConfirm(undefined)}
              onConfirm={() => reset(confirm === "all" ? { scope: "all" } : { targets })}
            />
          )}
          <fieldset key={tab} className="settings-body" data-section={tab} aria-busy={busy} disabled={busy}>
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
                  {tab === "general" && <GeneralSection backends={backends} resetAll={() => setConfirm("all")} />}
                  {tab === "chat" && <ChatSection backends={backends} />}
                  {tab === "appearance" && <AppearanceSection />}
                  {tab === "providers" && (
                    <>
                      <p>设置优先于环境变量。清除覆盖后将使用环境变量或内置默认值。仅使用可信的 API 地址。</p>
                      {settings.providers.map((p) => (
                        <ProviderCard
                          key={p.id + p.updatedAt + p.baseUrl}
                          provider={p}
                          saving={savingProviders.includes(p.id)}
                          save={(patch) => void submit(() => onSectionChange("providers", "PUT", p.id, patch))}
                        />
                      ))}
                    </>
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
                    <MemorySettings
                      setLoaded={setLoaded}
                      revision={resourceVersions.memories}
                      onResourceWrite={onResourceWrite}
                      activeWorkspace={activeWorkspace}
                      submit={submit}
                    />
                  )}
                  {tab === "hooks" && (
                    <HookSettings
                      setLoaded={setLoaded}
                      revision={resourceVersions.hooks}
                      onResourceWrite={onResourceWrite}
                      activeWorkspace={activeWorkspace}
                      activeSessionId={activeSessionId}
                      submit={submit}
                    />
                  )}
                  {tab === "keybindings" && <KeybindingsSection shortcut={settings.chat.sendShortcut} />}
                  {tab === "about" && <AboutSection shortcuts={() => navigate("keybindings")} />}
                </PreferenceContext.Provider>
              ))}
          </fieldset>
        </div>
      </div>
    </div>
  );
}
