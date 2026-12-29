import { Fragment, useLayoutEffect, useRef, useState } from "react";

export type CommandPaletteGroup = "action" | "session" | "command" | "backend" | "preset";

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
}

const groups: Record<CommandPaletteGroup, string> = {
  action:"快捷操作", session:"会话跳转", command:"斜杠命令", backend:"切换订阅", preset:"Agent 预设",
};

export function filterPaletteItems(items: CommandPaletteItem[], query: string): CommandPaletteItem[] {
  const term = query.trim().toLowerCase();
  return Object.keys(groups).flatMap(group => items.filter(item => item.group === group && (
    !term || [item.label, item.description, item.keywords, item.badge].some(s => s?.toLowerCase().includes(term))
  )));
}

export function CommandPalette({open, items, onClose}: CommandPaletteProps) {
  return open ? <PaletteDialog items={items} onClose={onClose} /> : null;
}

function PaletteDialog({items, onClose}: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const filtered = filterPaletteItems(items, query);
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
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const count = filtered.length;
          if (count) setIndex((activeIndex + (e.key === "ArrowDown" ? 1 : -1) + count) % count);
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
      <input ref={input} className="command-palette-input" placeholder="搜索操作、会话、命令、订阅或预设"
        role="combobox" aria-label="搜索命令" aria-expanded="true" aria-controls="palette-options"
        aria-activedescendant={selected && "palette-option-" + activeIndex} value={query}
        onChange={e => { setQuery(e.target.value); setIndex(0); }} />
      <div className="command-palette-list" id="palette-options" role="listbox" aria-label="搜索结果">
        {!selected && <div className="command-palette-empty">没有匹配项</div>}
        {filtered.map((item, i) => <Fragment key={item.id}>
          {item.group !== filtered[i-1]?.group && <div className="command-palette-group">{groups[item.group]}</div>}
          <button type="button" role="option" tabIndex={-1} className="command-palette-item"
            id={"palette-option-" + i} data-item-id={item.id} data-active={i === activeIndex}
            aria-selected={i === activeIndex} ref={i === activeIndex ? current : null}
            disabled={item.disabled} onClick={() => select(item)}>
            <span>{item.label}{item.description && <small>{item.description}</small>}</span>
            {item.active && <span className="command-palette-current">当前</span>}
            {item.badge && <span className="badge">{item.badge}</span>}
            {item.disabled && item.disabledReason && <small>{item.disabledReason}</small>}
          </button>
        </Fragment>)}
      </div>
      <div className="command-palette-hints">↑ ↓ 选择 · Enter 执行 · Esc 关闭</div>
    </div>
  </div>;
}
