import { KeybindingRegistry, keyPattern, physical, type Overrides } from "../core/keybinding-registry";
export { KeybindingRegistry, conflict, validOverrides, display } from "../core/keybinding-registry";

export function recordBinding(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || (e.metaKey && e.ctrlKey)) return;
  const key =
    e.code?.match(/^(?:Key|Digit)(\w)$/)?.[1] ??
    (e.code === "Comma"
      ? ","
      : e.key === "ß"
        ? "S"
        : e.key === "Å"
          ? "A"
          : e.key === " "
            ? "Space"
            : e.key?.length === 1
              ? e.key.toUpperCase()
              : e.key);
  const value = [
    e.metaKey ? "Mod" : e.ctrlKey ? (key === "Tab" || /Mac/.test(globalThis.navigator?.platform) ? "Ctrl" : "Mod") : "",
    e.altKey && "Alt",
    e.shiftKey && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
  if (keyPattern.test(value)) return value;
}
export function matchBinding(e: KeyboardEvent, overrides: Overrides = {}) {
  const key = recordBinding(e);
  if (!key) return;
  const el = e.target as HTMLElement | null;
  if (
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    (/^(INPUT|TEXTAREA|SELECT)$/i.test(el?.tagName ?? "") ||
      el?.isContentEditable ||
      el?.closest?.("[contenteditable]:not([contenteditable=false])"))
  )
    return;
  return KeybindingRegistry.find(([id, def]) => {
    const binding = overrides[id] ?? def;
    return (
      binding === key ||
      (e.ctrlKey && !/Mac/.test(globalThis.navigator?.platform) && physical(binding) === physical(key))
    );
  })?.[0];
}
