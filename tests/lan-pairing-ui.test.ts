import { afterEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

const domino = require(process.env.DOMINO_PATH || require.resolve("@mixmark-io/domino", {
  paths: [process.cwd(), "/usr/lib/node_modules/@deepseek-ai/dsh"],
}));
const originals = new Map<string, PropertyDescriptor | undefined>();
let app: VidecyApp;
let root: Root;
const local = "127.0.0.1";
const post = (path: string) => app.fetch(new Request("http://localhost/api/auth/" + path, { method: "POST" }), local);

async function mount(width: number, onRemoteResponse?: (response: Response, path: string) => void | Promise<void>) {
  app = await createVidecyApp({ cwd: process.cwd(), pluginsDir: "plugins", dbPath: ":memory:", bindHost: "0.0.0.0" });
  app.store.createSession({ title: "Drawer test", backendId: "local:harness", cwd: process.cwd() });
  const win = domino.createWindow('<div id="root"></div>', "http://localhost/");
  win.innerWidth = width;
  const storage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v),
      removeItem: (k: string) => map.delete(k) };
  };
  let cookie = "";
  async function request(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set("cookie", cookie);
    const res = await app.fetch(new Request("http://localhost" + path, { ...init, headers }), onRemoteResponse ? "100.64.0.9" : local);
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    if (onRemoteResponse) await onRemoteResponse(res, path);
    return res;
  }
  for (const [name, value] of Object.entries({
    window: win, document: win.document, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: storage(), sessionStorage: storage(), EventSource: undefined, fetch: request,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { App } = await import("../src/web/App");
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(createElement(App)));
}

afterEach(async () => {
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals.clear();
  await app.close();
});

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = (selector: string) => act(async () => find(selector)!.click());
const input = (selector: string, value: string) => act(async () => {
  const field = find(selector)!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const key = (key: string, modifiers = {}) => act(async () => {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  document.dispatchEvent(Object.assign(event, { key, ...modifiers }));
});
const backdrop = "[data-drawer-backdrop]";
const sidebar = ".topbar .sidebar-toggle";

test("a delayed pre-pair 401 cannot relock the workbench, a new 401 still does", async () => {
  const release = Promise.withResolvers<void>();
  let stale: Response | undefined;
  await mount(1024, async (response, path) => {
    if (path === "/api/health" && response.status === 401) { stale = response; await release.promise; }
  });
  expect(stale?.status).toBe(401);
  const { code } = await (await post("pairing-code")).json();
  await input(".pairing-gate input", code);
  await act(async () => {
    find(".pairing-gate form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(find(".session-item.active")).toBeTruthy();
  await act(async () => release.resolve());
  expect(stale?.bodyUsed).toBe(true);
  expect(!!find(".pairing-gate")).toBe(false);
  expect(find(".session-item.active")).toBeTruthy();
  expect((await post("devices/revoke-all")).status).toBe(200);
  await click(sidebar);
  await click(".session-item.active");
  expect(find(".pairing-gate")).toBeTruthy();
});

test("a revoked LAN device returns to pairing when an open merge is submitted", async () => {
  const statuses: number[] = [];
  await mount(1280, (response, path) => {
    if (path.endsWith("/merge-back")) statuses.push(response.status);
  });
  const [parent] = app.store.listSessions();
  const point = app.store.appendMessage({ sessionId: parent.id, role: "assistant", content: "fork" });
  const child = app.store.branchSession(parent.id, point.id, "local:harness");
  if (typeof child === "string") throw new Error(child);
  app.store.appendMessage({ sessionId: child.id, role: "assistant", content: "ready to merge" });
  const { code } = await (await post("pairing-code")).json();
  await input(".pairing-gate input", code);
  await act(async () => {
    find(".pairing-gate form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await click(`.session-item[data-session-id="${child.id}"]`);
  await click(".branch-origin [data-action=open-merge-back]");
  expect(document.querySelector<HTMLTextAreaElement>("[data-merge-summary]")?.value).toBe("ready to merge");
  expect((await post("devices/revoke-all")).status).toBe(200);
  expect(find(".pairing-gate")).toBeNull();
  await click(".branch-merge-box .btn-primary");
  expect(statuses).toEqual([401]);
  expect(find(".pairing-gate")).toBeTruthy();
  expect(find(".branch-tree-modal")).toBeNull();
  expect(app.store.listMessages(parent.id)).toHaveLength(1);
});

test("dismissing a sidebar rename leaves Escape available to Outline", async () => {
  await mount(1024);
  await click(sidebar);
  await click(".session-item.active [data-action=rename]");
  expect(find(".session-edit")).toBeTruthy();
  await click(backdrop);
  await click(".topbar .outline-toggle");
  expect(find(".outline-panel")).toBeTruthy();
  await key("Escape");
  expect(!!find(".outline-panel")).toBe(false);
  expect(!!find(backdrop)).toBe(false);
});

for (const width of [768, 1024]) {
  test(`session menu flips and closes before the ${width}px drawer`, async () => {
    await mount(width);
    await click(sidebar);
    const trigger = ".session-item.active .session-more-btn";
    const menu = ".session-item.active .session-actions";
    window.innerHeight = 600;
    find(trigger)!.getBoundingClientRect = () => ({ top: 540, bottom: 568, right: 208 } as DOMRect);
    find(menu)!.getBoundingClientRect = () => ({ width: 148, height: 200 } as DOMRect);
    await click(trigger);
    expect(find(menu + ".is-open")?.style.top).toBe("336px");
    expect(find(trigger)?.getAttribute("aria-expanded")).toBe("true");
    for (const [target, type] of [[".session-list", "scroll"], [".group-heading", "pointerdown"]]) {
      await act(async () => { find(target)!.dispatchEvent(new window.Event(type, { bubbles: true })); });
      expect(find(menu + ".is-open")).toBeNull();
      await click(trigger);
    }
    await key("Escape");
    expect(find(menu + ".is-open")).toBeNull();
    expect(find(backdrop)).toBeTruthy();
    await key("Escape");
    expect(find(backdrop)).toBeNull();
    await click(sidebar);
    await click(trigger);
    await click(menu + " [data-action=rename]");
    expect(find(menu + ".is-open")).toBeNull();
    expect(find(".session-edit")).toBeTruthy();
  });

  test(`Escape closes the ${width}px drawer after collapsing a project during rename`, async () => {
    await mount(width);
    const group = ".group-heading button[aria-expanded]";
    await click(sidebar);
    await click(".session-item.active [data-action=rename]");
    await act(async () => {
      find(".session-edit-input")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(!!find(".session-edit-input")).toBe(false);
    expect(find(backdrop)).toBeTruthy();
    for (const dismiss of ["Escape", "backdrop"]) {
      await click(".session-item.active [data-action=rename]");
      expect(find(".session-edit-input")).toBeTruthy();
      await click(group);
      expect(find(group)?.getAttribute("aria-expanded")).toBe("false");
      expect(!!find(".session-edit-input")).toBe(false);
      expect(find(backdrop)).toBeTruthy();
      if (dismiss === "Escape") await key("Escape");
      else await click(backdrop);
      expect(find(".sidebar-collapsed")).toBeTruthy();
      expect(!!find(backdrop)).toBe(false);
      await click(sidebar);
      await click(group);
      expect(find(".session-item.active")).toBeTruthy();
      expect(!!find(".session-edit-input")).toBe(false);
    }
    await key("Escape");
    expect(find(".sidebar-collapsed")).toBeTruthy();
    expect(!!find(backdrop)).toBe(false);
  });
}

test("search and favorites retain the mobile sidebar until an explicit session selection", async () => {
  await mount(768);
  await click(sidebar);
  await click("[data-action=search]");
  await input(".session-search", "missing-title");
  expect(find(".session-empty")).toBeTruthy();
  expect(!!find(".sidebar-collapsed")).toBe(false);
  await input(".session-search", "Drawer");
  expect(find(".session-item.active")).toBeTruthy();
  await click("[data-filter=favorite]");
  expect(find(".session-empty")).toBeTruthy();
  expect(find(backdrop)).toBeTruthy();
  await click("[data-filter=favorite]");
  expect(find(".session-item.active")).toBeTruthy();
  expect(find(backdrop)).toBeTruthy();
  await click(".session-item.active");
  expect(find(".sidebar-collapsed")).toBeTruthy();
  expect(!!find(backdrop)).toBe(false);
});

test("archiving the last session closes Inspector and its backdrop even after opening a new chat", async () => {
  await mount(1024);
  await click(".inspector-toggle");
  expect(find(".inspector-panel")).toBeTruthy();
  expect(find(backdrop)).toBeTruthy();
  await key("A", { ctrlKey: true, shiftKey: true });
  expect(app.store.countArchivedSessions()).toBe(1);
  expect(find(".session-empty")).toBeTruthy();
  expect(!!find(".inspector-panel")).toBe(false);
  expect(!!find(backdrop)).toBe(false);
  await click(sidebar);
  await click("[data-action=new-session]");
  expect(find(".session-item.active")).toBeTruthy();
  expect(!!find(".inspector-panel")).toBe(false);
  expect(!!find(backdrop)).toBe(false);
});

async function waitForLazyPanel() {
  for (let i = 0; i < 100 && find(".lazy-modal-loading, .lazy-pane-loading"); i++)
    await act(async () => { await Bun.sleep(10); });
}

test("revoked LAN plugin reload relocks the pairing gate without loading source", async () => {
  const statuses: number[] = [];
  const files: string[] = [];
  await mount(1280, (response, path) => {
    if (path.endsWith("/reload")) statuses.push(response.status);
    if (path.startsWith("/api/plugins/file/")) files.push(path);
  });
  const { code } = await (await post("pairing-code")).json();
  await input(".pairing-gate input", code);
  await act(async () => {
    find(".pairing-gate form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await click(".studio-toggle");
  await waitForLazyPanel();
  expect(find(".plugin-detail")).toBeTruthy();
  expect(find(".plugin-editor")).toBeNull();
  expect(find('.plugin-detail [data-action="delete-plugin"]')).toBeNull();
  expect((await post("devices/revoke-all")).status).toBe(200);
  await click('.plugin-detail [data-action="reload-plugin"]');
  expect(statuses).toEqual([401]);
  expect(files).toEqual([]);
  expect(find(".pairing-gate")).toBeTruthy();
});

test("managed plugins navigate to the matching setting instead of a JSON editor", async () => {
  await mount(1280);
  await click(".studio-toggle");
  await waitForLazyPanel();
  for (const [name, tab] of [["personal-agent", "personalAgent"], ["channel-bridge", "channels"],
    ["people-notes", "people"], ["image-gen", "imageGen"], ["memory-maintenance", "memory"]]) {
    await input(".plugin-catalog-tools input", "user:" + name);
    await click(".plugin-select");
    await click(".plugin-detail-tabs button:last-child");
    expect(find(".plugin-config-form")).toBeNull();
    await click(".plugin-detail section button");
    await waitForLazyPanel();
    expect(find(".settings-body")?.getAttribute("data-section")).toBe(tab);
    await key("Escape");
    expect(find(".settings-modal")).toBeNull();
  }
});
