import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import type { SessionSearchHit } from "../core/types";

export type CommandPaletteGroup = "action" | "remote" | "session" | "message" | "command" | "backend" | "preset";

export interface CommandPaletteItem {
  id: string;
  group: CommandPaletteGroup;
  label: string;
  description?: string;
  keywords?: string;
  badge?: string;
  active?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onSelect: () => void | Promise<void>;
}

export interface CommandPaletteProps {
  open: boolean;
  items: CommandPaletteItem[];
  onClose: () => void;
  onSearchMessages?: (query: string, signal: AbortSignal) => Promise<SessionSearchHit[]>;
  onSelectSearchHit?: (hit: SessionSearchHit) => void | Promise<void>;
  activeSessionId?: string | null;
  sessionBusy?: boolean;
}

const groups: Record<CommandPaletteGroup, string> = {
  action:"快捷操作", remote:"远程主机", session:"会话跳转", message:"历史消息", command:"斜杠命令", backend:"切换订阅", preset:"Agent 预设",
};

const MAX_SEARCH_QUERY_LEN = 200;

export function renderHighlightedSnippet(snippet: string, query: string): ReactNode {
  const term = query.replace(/\s+/g, " ").trim();
  if (!term || !snippet) return snippet;
  const lowerSnippet = snippet.toLowerCase();
  const lowerTerm = term.toLowerCase();
  if (lowerSnippet.length !== snippet.length || lowerTerm.length !== term.length) {
    return snippet;
  }
  const nodes: ReactNode[] = [];
  let pos = 0;
  let key = 0;
  while (pos < snippet.length) {
    const idx = lowerSnippet.indexOf(lowerTerm, pos);
    if (idx < 0) {
      nodes.push(snippet.slice(pos));
      break;
    }
    if (idx > pos) nodes.push(snippet.slice(pos, idx));
    nodes.push(<mark key={key++} className="search-highlight">{snippet.slice(idx, idx + term.length)}</mark>);
    pos = idx + term.length;
  }
  return nodes.length ? nodes : snippet;
}

export function filterPaletteItems(items: CommandPaletteItem[], query: string): CommandPaletteItem[] {
  const term = query.trim().toLowerCase();
  return Object.keys(groups).flatMap(group => items.filter(item => item.group === group && (
    !term || [item.label, item.description, item.keywords, item.badge].some(s => s?.toLowerCase().includes(term))
  )));
}

export function CommandPalette({open, items, onClose, onSearchMessages, onSelectSearchHit, activeSessionId, sessionBusy}: CommandPaletteProps) {
  return open ? <PaletteDialog items={items} onClose={onClose} onSearchMessages={onSearchMessages}
    onSelectSearchHit={onSelectSearchHit} activeSessionId={activeSessionId} sessionBusy={sessionBusy} /> : null;
}

function PaletteDialog({items, onClose, onSearchMessages, onSelectSearchHit, activeSessionId, sessionBusy}: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [remoteHits, setRemoteHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLButtonElement>(null);

  const trimmedQuery = query.trim();
  const queryTooLong = trimmedQuery.length > MAX_SEARCH_QUERY_LEN;

  useEffect(() => {
    setRemoteHits([]);
    if (!trimmedQuery || queryTooLong || !onSearchMessages) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void onSearchMessages(trimmedQuery, controller.signal)
        .then(hits => {
          if (!controller.signal.aborted) {
            setRemoteHits(hits);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteHits([]);
            setSearching(false);
          }
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedQuery, queryTooLong, onSearchMessages]);

  const localFiltered = filterPaletteItems(items, query);
  const localSessionIds = new Set(
    localFiltered.filter(i => i.group === "session" && i.id.startsWith("session:")).map(i => i.id.slice("session:".length)),
  );
  const messageItems: CommandPaletteItem[] = query.trim()
    ? remoteHits
        .filter(hit => !(hit.matchKind === "title" && localSessionIds.has(hit.sessionId)))
        .map((hit): CommandPaletteItem => ({
          id: "message:" + hit.sessionId + (hit.messageId ? ":" + hit.messageId : ""),
          group: "message",
          label: hit.sessionTitle,
          description: hit.snippet,
          badge: [hit.role, hit.archivedAt ? "已归档" : undefined].filter(Boolean).join(" · ") || (hit.matchKind === "title" ? "标题" : undefined),
          active: hit.sessionId === activeSessionId,
          disabled: sessionBusy,
          onSelect: () => onSelectSearchHit?.(hit),
        }))
    : [];
  const filtered = (Object.keys(groups) as CommandPaletteGroup[]).flatMap(group =>
    group === "message" ? messageItems : localFiltered.filter(item => item.group === group),
  );
  const activeIndex = Math.max(0, Math.min(index, filtered.length - 1));
  const selected = filtered[activeIndex];

  useLayoutEffect(() => {
    const previous = document.activeElement;
    input.current!.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  useLayoutEffect(() => {
    current.current?.scrollIntoView({block:"nearest"});
  }, [activeIndex, selected?.id, query]);

  function select(item: CommandPaletteItem | undefined) {
    if (!item || item.disabled) return;
    onClose();
    void item.onSelect();
  }

  return <div className="command-palette-backdrop" onClick={e => {
    if (e.target === e.currentTarget) onClose();
  }}>
    <div className="command-palette" role="dialog" aria-modal="true" aria-label="命令面板"
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        const ctrl = e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
        const down = e.key === "ArrowDown" || (ctrl && e.key.toLowerCase() === "n");
        if (!query && (e.key === "Home" || e.key === "End")) {
          e.preventDefault();
          setIndex(e.key === "Home" ? 0 : Math.max(0, filtered.length - 1));
        } else if (down || e.key === "ArrowUp" || (ctrl && e.key.toLowerCase() === "p")) {
          e.preventDefault();
          const count = filtered.length;
          if (count) setIndex((activeIndex + (down ? 1 : -1) + count) % count);
        } else if (e.key === "Enter") {
          e.preventDefault();
          select(selected);
        } else if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        } else if (e.key === "Tab") {
          e.preventDefault();
          input.current!.focus();
        }
      }}>
      <div className="command-palette-search">
        <Icon name="search" />
        <input ref={input} className="command-palette-input" placeholder="搜索操作、主机、会话、历史消息、命令、订阅或预设"
          role="combobox" aria-label="搜索命令" aria-expanded="true" aria-controls="palette-options"
          aria-activedescendant={selected && "palette-option-" + activeIndex} value={query}
          onChange={e => { setQuery(e.target.value); setIndex(0); }} />
        {query && <button type="button" className="icon-btn" aria-label="清空搜索" data-action="clear-palette-query"
          onClick={() => { setQuery(""); setIndex(0); input.current!.focus(); }}><Icon name="close" /></button>}
      </div>
      <div className="command-palette-list" id="palette-options" role="listbox" aria-label="搜索结果">
        {searching && <div className="command-palette-status">正在检索历史消息…</div>}
        {queryTooLong && <div className="command-palette-status">跨会话搜索关键词最多支持 {MAX_SEARCH_QUERY_LEN} 个字符</div>}
        {!selected && !searching && !queryTooLong && <div className="command-palette-empty">没有匹配项</div>}
        {filtered.map((item, i) => <Fragment key={item.id}>
          {item.group !== filtered[i-1]?.group && <div className="command-palette-group">{groups[item.group]}</div>}
          <button type="button" role="option" tabIndex={-1} className="command-palette-item"
            id={"palette-option-" + i} data-item-id={item.id} data-active={i === activeIndex}
            aria-selected={i === activeIndex} ref={i === activeIndex ? current : null}
            disabled={item.disabled} onClick={() => select(item)}>
            <span>
              {item.group === "message" ? renderHighlightedSnippet(item.label, query) : item.label}
              {item.description && (
                item.group === "message"
                  ? <small className="command-palette-snippet">{renderHighlightedSnippet(item.description, query)}</small>
                  : <small>{item.description}</small>
              )}
            </span>
            {item.active && <span className="command-palette-current">当前</span>}
            {item.badge && <span className="badge">{item.badge}</span>}
            {item.disabled && item.disabledReason && <small>{item.disabledReason}</small>}
          </button>
        </Fragment>)}
      </div>
      <div className="command-palette-hints">
        <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 执行</span>
        <span><kbd>Esc</kbd> 关闭</span>
        <span><kbd>⌘⇧F</kbd> 跨会话搜索</span>
      </div>
    </div>
  </div>;
}
