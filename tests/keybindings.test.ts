import { test, expect } from "bun:test";
import { KeybindingRegistry, validOverrides, matchBinding } from "../src/web/keybindings";
test("43 unique actions, scoped recording and physical keys", () => {
  expect(new Set(KeybindingRegistry.map((x) => x[0])).size).toBe(43);
  expect(new Set(KeybindingRegistry.map((x) => x[2])).size).toBe(5);
  expect(validOverrides({})).toBe(true);
  for (const key of ["Mod+N", "Escape", "Enter", "Ctrl+K", "bad"])
    expect(validOverrides({ openSettings: key })).toBe(false);
  const match = (event: Partial<KeyboardEvent>, overrides = {}) => matchBinding(event as KeyboardEvent, overrides);
  expect(match({ key: "Å", code: "KeyA", altKey: true, metaKey: true, shiftKey: true })).toBe("cycleTheme");
  expect(match({ key: "ß", altKey: true, metaKey: true })).toBe("toggleSideChat");
  expect(match({ key: "n", ctrlKey: true, isComposing: true })).toBeUndefined();
  expect(match({ key: "n", ctrlKey: true }, { newChat: "" })).toBeUndefined();
  expect(
    match({ key: "a", target: { tagName: "INPUT" } as unknown as EventTarget }, { openSettings: "A" }),
  ).toBeUndefined();
});

test("all default keys dispatch and malformed mixed maps are rejected without throwing", () => {
  expect(new Set(KeybindingRegistry.map(([,key])=>key)).size).toBe(43);
  for(const [id,value] of KeybindingRegistry){
    const keys=value.split("+");
    const event={key:keys.at(-1),metaKey:keys.includes("Mod"),ctrlKey:keys.includes("Ctrl"),shiftKey:keys.includes("Shift"),altKey:keys.includes("Alt")};
    expect(matchBinding(event as KeyboardEvent)).toBe(id);
  }
  expect(validOverrides({newChat:"Mod+H",openSettings:42})).toBe(false);
});
