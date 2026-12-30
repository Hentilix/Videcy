import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement as h } from "react";
import type { Root } from "react-dom/client";
import { CodeBlock } from "../src/web/Markdown";

const domino = require(process.env.DOMINO_PATH || require.resolve("@mixmark-io/domino", {
  paths: [process.cwd(), "/usr/lib/node_modules/@deepseek-ai/dsh"],
}));
let root: Root;
let container: HTMLElement;
const originals = new Map<string, PropertyDescriptor | undefined>();
function install(target: object, name: string, value: unknown) {
  originals.set(name, Object.getOwnPropertyDescriptor(target, name));
  Object.defineProperty(target, name, { configurable: true, value });
}

beforeEach(async () => {
  const window = domino.createWindow('<div id="root"></div>');
  install(globalThis, "window", window);
  install(globalThis, "document", window.document);
  install(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  container = document.getElementById("root")!;
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container, { onCaughtError: error => expect(error).toEqual(new Error("offline")) });
});

afterEach(async () => {
  await act(() => root.unmount());
  for (const [name, descriptor] of originals) {
    const target = name === "clipboard" ? navigator : globalThis;
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  }
  originals.clear();
});

test("lazy modal reports a rejected import and retries with a fresh lazy component", async () => {
  const { createLazy, LazyPanelBoundary } = await import("../src/web/LazyPanel");
  let attempts = 0;
  let reject!: (error: Error) => void;
  const pending = new Promise<never>((_, fail) => { reject = fail; });
  const panel = createLazy(async () => {
    if (++attempts === 1) return pending;
    return { default: () => h("div", null, "loaded") };
  });
  await act(() => root.render(h(LazyPanelBoundary, {
    label: "loading", variant: "modal", onRetry: panel.reset, children: h(panel.Component),
  })));
  expect(container.querySelector('.lazy-modal-loading[role="status"][aria-busy="true"]')).toBeTruthy();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => reject(new Error("offline")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-action="retry-lazy"]')!.click());
  expect(attempts).toBe(2);
  expect(container.textContent).toBe("loaded");
});

test("CodeBlock resets copy feedback after two seconds and on text changes", async () => {
  const writes: string[] = [];
  install(navigator, "clipboard", { writeText: async (text: string) => { writes.push(text); } });
  const render = (text: string) => act(() => root.render(h(CodeBlock, { language: "ts", text })));
  await render("first");
  const button = container.querySelector("button")!;
  await act(async () => button.click());
  expect(button.textContent).toBe("已复制");
  await render("next");
  expect(button.textContent).toBe("复制");
  await act(async () => button.click());
  await act(async () => { await Bun.sleep(1100); });
  await act(async () => button.click());
  await act(async () => { await Bun.sleep(1100); });
  expect(button.textContent).toBe("已复制");
  await act(async () => { await Bun.sleep(1000); });
  expect(button.textContent).toBe("复制");
  expect(writes).toEqual(["first", "next", "next"]);
});
