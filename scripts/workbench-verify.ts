// Offline integration checks. Use the same DOMINO_PATH as workbench-smoke.ts.
import {DEFAULT_UI_SETTINGS} from "../src/core/settings-schema";
import { resolveObjectURL } from "node:buffer";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createVidecyApp } from "../src/server/app";

const domino = require(process.env.DOMINO_PATH || "@mixmark-io/domino");
const window = domino.createWindow('<div id="root"></div>', "http://localhost/");
const document: Document = window.document;
window.HTMLElement.prototype.scrollIntoView = () => {};
// Domino has no single-select behavior. React sets option.selected directly.
Object.defineProperty(window.HTMLOptionElement.prototype, "selected", {
  get(this: HTMLOptionElement) { return this.hasAttribute("selected"); },
  set(this: HTMLOptionElement, selected: boolean) {
    if (!selected) {
      this.removeAttribute("selected");
      return;
    }
    this.closest("select")!.querySelector("option[selected]")?.removeAttribute("selected");
    this.setAttribute("selected", "");
  },
});
Object.defineProperty(window.HTMLSelectElement.prototype, "value", {
  get(this: HTMLSelectElement) { return this.querySelector("option[selected]")?.getAttribute("value") ?? ""; },
});
const storage = new Map<string, string>();
const persistent = new Map<string, string>();
const app = await createVidecyApp({
  cwd: process.cwd(), pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
});
const request = (path: string, init?: RequestInit) =>
  app.fetch(new Request("http://localhost" + path, init));

// Consume the kernel's actual SSE stream without opening a TCP port.
let events!: LocalEvents;
class LocalEvents {
  onopen?: () => void;
  onerror?: () => void;
  controller = new AbortController();
  onmessage?: (event: { data: string }) => void;
  constructor(path: string) {
    events = this;
    void this.listen(path);
  }
  async listen(path: string) {
    const res = await request(path, { signal: this.controller.signal });
    this.onopen?.();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    while (!this.controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      const frame = decoder.decode(value);
      if (frame.startsWith("data:")) this.onmessage?.({ data: frame.slice(5) });
    }
  }
  close() { this.controller.abort(); }
}

Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, EventSource: LocalEvents,
  sessionStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
  localStorage: {
    getItem: (key: string) => persistent.get(key) ?? null,
    setItem: (key: string, value: string) => persistent.set(key, value),
    removeItem: (key: string) => persistent.delete(key),
  },
});

const runs: Array<{ model?: string; backendId: string; prompt: string; presetId?: string; enqueue?: boolean; steer?: boolean }> = [];
const cancelPaths: string[] = [];
const streamPaths: string[] = [];
let offlineSshBackend: string | undefined;
let patches = 0;
let inspections = 0;
let intercept: ((url: string, init?: RequestInit) => Promise<Response> | undefined) | undefined;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (url === "/api/stats" || url.includes("/context")) inspections++;
  if (url.startsWith("/api/sessions/") && url.endsWith("/run")) {
    const body = JSON.parse(String(init?.body));
    runs.push(body);
    assert.ok(["local:harness", "test:b"].includes(body.backendId) || (offlineSshBackend && body.backendId===offlineSshBackend), "offline runs only");
  }
  if (url.endsWith("/cancel") && init?.method === "POST") cancelPaths.push(url);
  if (url.endsWith("/stream")) streamPaths.push(url);
  if (init?.method === "PATCH") patches++;
  return intercept?.(url, init) ?? request(url, init);
}) as typeof fetch;

const { createRoot } = await import("react-dom/client");
const { createElement, StrictMode } = await import("react");
const { App } = await import("../src/web/App");
function mount(strict = false) {
  const root = createRoot(document.getElementById("root")!);
  root.render(strict ? createElement(StrictMode, null, createElement(App)) : createElement(App));
  return root;
}
const all = (s: string) => Array.from(document.querySelectorAll<HTMLElement>(s));
function assertNoCurtain(...selectors: string[]) {
  for (const selector of selectors) {
    const nodes = all(selector);
    assert.ok(nodes.length, "Missing hover fixture " + selector);
    for (const node of nodes) assert.ok(!node.matches(".btn-curtain, .btn-curtain-danger"), selector);
  }
}
function get<T extends HTMLElement = HTMLElement>(s: string): T {
  const element = document.querySelector<T>(s);
  assert.ok(element, s);
  return element;
}
const area = () => get<HTMLTextAreaElement>(".composer textarea");
const row = (id: string) => get(`[data-session-id="${id}"]`);
async function wait(check: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timeout: " + label + "\n" + document.body.textContent?.slice(-500));
}
async function enterStudioDeveloper() {
  await wait(() => document.querySelector(".plugin-center .plugin-detail"), "default plugin details");
  assert.equal(document.querySelector(".code-editor, .plugin-editor"), null);
  assert.ok(!get(".plugins-list").textContent?.includes("disposables:"));
  get('[data-action="toggle-dev-mode"]').click();
  await wait(() => document.querySelector(".plugin-editor"), "enter developer studio");
}
async function type(value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(area(), value);
  area().dispatchEvent(new window.Event("input", { bubbles: true }));
  await Bun.sleep(15);
}

const buttons = (label: string) =>
  (all("button") as HTMLButtonElement[]).filter(b => b.textContent?.trim() === label);
function choose(selector: string, value: string) {
  const select = get<HTMLSelectElement>(selector);
  const option = get<HTMLOptionElement>(selector + ' option[value="' + value + '"]');
  assert.ok(!select.disabled && !option.disabled, value);
  option.selected = true;
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
}
async function changeBackend(id: string, backendId: string) {
  choose("#model-picker #backend-select", backendId);
  await wait(() => app.store.getSession(id)?.backendId === backendId && !area().disabled &&
    get(".session-item.active").getAttribute("data-backend") === backendId, "subscription " + backendId);
}

const preset = () => get<HTMLSelectElement>("#model-picker #preset-select").value;
const lastReply = () => all(".msg-assistant").at(-1)!;
function assertHistory(id: string) {
  const messages = app.store.listMessages(id);
  const bodies = all(".msg-body");
  assert.equal(bodies.length, messages.length);
  messages.forEach((m,i) => {
    const body = bodies[i]!;
    if (m.role !== "assistant" || m.backendId !== "local:harness") {
      assert.equal(body.textContent, m.content);
      return;
    }
    const [intro, list, quote] = m.content.split("\n\n");
    assert.equal(body.querySelector("p strong")?.textContent, "[Videcy Local Harness]");
    assert.equal(body.querySelector("p")?.textContent, intro.replaceAll("**",""));
    assert.deepEqual(Array.from(body.querySelectorAll("ul li"), li=>li.textContent),
      list.split("\n").map(line=>line.slice(2).replaceAll("**","").replaceAll("`","")));
    assert.equal(body.querySelector("ul li code")?.textContent, a.cwd);
    assert.equal(body.querySelector("blockquote")?.textContent, quote.slice(2).replaceAll("`",""));
    assert.equal(body.querySelectorAll("blockquote code").length, 5);
  });
}
async function confirmDelete() {
  await wait(() => document.querySelector("[data-confirm-delete]"), "inline deletion request");
  assertNoCurtain("[data-confirm-delete] button");
  get('[data-confirm-delete] [data-action="confirm-delete"]').click();
}
const deleteButton = (id: string) => row(id).querySelector<HTMLButtonElement>('[data-action="delete"]')!;
async function send(prompt: string) {
  await type(prompt);
  const count = runs.length;
  get(".composer .btn-primary").click();
  await wait(() => runs.length === count + 1 && !area().disabled && !document.querySelector(".msg-streaming") &&
    (!area().value || document.querySelector(".chat-error")), "send " + prompt);
}
async function expectError(detail: string) {
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes(detail) &&
    !area().disabled, detail);
  get(".chat-error button").click();
  await wait(() => !document.querySelector(".chat-error"), "dismiss " + detail);
}

async function stopBeforeSave() {
  finishAbort = Promise.withResolvers<void>();
  const count = cancelPaths.length;
  await type("hold");
  get(".composer .btn-primary").click();
  await wait(() => document.querySelector(".msg-streaming .msg-body")?.textContent === "response hold", "hold");
  get(".composer .btn-danger.btn-curtain-danger");
  get(".composer .btn-steer.btn-curtain");
  get(".composer .btn-primary.btn-curtain");
  get(".composer .btn-danger").click();
  await wait(() => cancelPaths.length === count + 1 && heldSignal?.aborted, "Stop sends explicit cancel");
}

// A registered offline provider controls stream timing, including real request cancellation.
const release = Promise.withResolvers<void>();
let finishAbort = Promise.withResolvers<void>();
const nextTurn = Promise.withResolvers<void>();
const beforeStart = Promise.withResolvers<void>();
let heldSignal: AbortSignal | undefined;
const background = Promise.withResolvers<void>();
const queuedTurn = Promise.withResolvers<void>();
const traceResult = Promise.withResolvers<void>();
const traceEnd = Promise.withResolvers<void>();
const mergeTurn = Promise.withResolvers<void>();
const firstStatsTurn = Promise.withResolvers<void>();
const secondStatsTurn = Promise.withResolvers<void>();
const provider = await app.kernel.mountPlugin({
  name: "verify:provider",
  setup(ctx) {
    ctx.registerWidget({id:"probe", title:"Trace widget", slot:"inspector",
      render: () => ({badge:"OK", markdown:"**verified**", kv:[{label:"Mode", value:"Offline"}]})});
    ctx.registerBackend({
      id: "test:b", name: "Offline B", kind: "local", description: "Controlled stream",
      defaultModel: "model-b", available: () => true,
      async run(req, emit) {
        if (req.prompt === "**trace**") {
          emit({type:"thinking_delta", text:"step "});
          emit({type:"thinking_delta", text:"one"});
          emit({type:"tool_call", id:"t", name:"read", input:{file:"a"}});
          emit({type:"usage", inputTokens:40, outputTokens:2, contextTokens:40, contextWindow:100});
          await traceResult.promise;
          emit({type:"tool_result", id:"t", name:"read", output:"success"});
          emit({type:"tool_call", id:"e", name:"write", input:"file"});
          emit({type:"tool_result", id:"e", name:"write", output:"denied", isError:true});
          emit({type:"usage", inputTokens:50, outputTokens:6, cachedInputTokens:5, contextTokens:50, contextWindow:100});
          emit({type:"text_delta", text:"# Title\n- **bold**\n- second\n```diff\n@@ change\n-old\n+new\n```\n<script>bad</script> [x](javascript:alert(1))"});
          await traceEnd.promise;
          emit({type:"done",finishReason:"stop"});
          return;
        }
        if (req.prompt !== "empty reply") emit({ type: "text_delta", text: "response " + req.prompt });
        if (req.prompt === "merge race") await mergeTurn.promise;
        if (req.prompt === "stats first") await firstStatsTurn.promise;
        if (req.prompt === "stats second") await secondStatsTurn.promise;
        if (req.prompt === "background") await background.promise;
        if (req.prompt === "queued survivor") await queuedTurn.promise;
        if (req.prompt === "hold") heldSignal = req.signal;
        if (req.prompt === "route") await release.promise;
        if (req.prompt === "next") await nextTurn.promise;
        if (req.prompt === "hold" && !req.signal.aborted) {
          await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        if (req.prompt === "hold") await finishAbort.promise;
        if (req.prompt === "fail") emit({ type: "error", message: "provider failed" });
        emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
      },
    });
    ctx.onBeforeRun(async ({ request }) => {
      if (request.prompt === "slow hook") await beforeStart.promise;
      if (request.prompt === "route" || request.prompt === "hold" || request.prompt === "fail") {
        request.backendId = "test:b";
      }
    });
  },
});
assert.equal(provider.status, "loaded", provider.error);
for (const delay of ["request", "response"]) {
  const { id } = app.store.createSession({ title: "Delayed receipt", backendId: "local:harness", cwd: process.cwd() });
  const append = (content: string) => app.store.appendMessage({ sessionId: id, role: "assistant", content });
  const first = append("visible reply");
  const releaseRead = Promise.withResolvers<void>();
  const receipts: string[] = [];
  let responseReady = false;
  let delivered = false;
  intercept = (url, init) => {
    if (!url.endsWith(id + "/read") || init?.method !== "POST") return;
    receipts.push(JSON.parse(String(init.body ?? "{}")).upToMessageId);
    return (async () => {
      if (delay === "request") await releaseRead.promise;
      const res = await request(url, init);
      responseReady = true;
      if (delay === "response") await releaseRead.promise;
      delivered = true;
      return res;
    })();
  };
  const reader = mount();
  try {
    await wait(() => receipts.length && document.querySelector(".msg-body")?.textContent === first.content, "pending read");
    if (delay === "response") {
      await wait(() => responseReady, "read processed before next reply");
      assert.equal(app.store.getSession(id)?.unread, false);
    }
    const now = Date.now;
    let second;
    try {
      if (delay === "response") Date.now = () => first.createdAt;
      second = append("not yet visible");
      if (delay === "response") app.store.updateSession(id, { title: "refreshed unread" });
    } finally {
      Date.now = now;
    }
    if (delay === "response") {
      assert.equal(second.createdAt, first.createdAt);
      assert.equal(app.store.getSession(id)?.updatedAt, first.createdAt);
      app.kernel.emitEvent("settings:updated", { namespaces: ["sessions"], updatedAt: now() });
      await wait(() => row(id).title === "refreshed unread", "new sidebar snapshot before stale response");
      assert.ok(row(id).querySelector('[aria-label="未读"]'));
    }
    releaseRead.resolve();
    await wait(() => delivered, "delayed receipt delivered");
    await Bun.sleep(30);
    assert.equal(app.store.getSession(id)?.unread, true);
    assert.ok(row(id).querySelector('[aria-label="未读"]'));
    assert.equal(all(".msg").length, 1);
    assert.deepEqual(receipts, [first.id]);
    row(id).click();
    await wait(() => all(".msg").length === 2 && !app.store.getSession(id)?.unread &&
      !row(id).querySelector('[aria-label="未读"]'), "second message displayed and acknowledged");
    assert.deepEqual(receipts, [first.id, second.id]);
  } finally {
    releaseRead.resolve();
    reader.unmount();
    intercept = undefined;
    app.store.deleteSession(id);
  }
  console.log("PASS · delayed read " + delay + " acknowledges only the displayed message");
}
{
  const parent = app.store.createSession({title:"Tree origin",backendId:"test:b",cwd:process.cwd()});
  const point = app.store.appendMessage({sessionId:parent.id,role:"assistant",content:"fork point"});
  const sibling = app.store.branchSession(parent.id,point.id,"cli:codex");
  const child = app.store.branchSession(parent.id,point.id,"local:harness");
  assert.ok(typeof child !== "string" && typeof sibling !== "string");
  app.store.appendMessage({sessionId:sibling.id,role:"assistant",content:"sibling answer"});
  app.store.appendMessage({sessionId:child.id,role:"assistant",content:"child answer"});
  const reader = mount();
  const selected = (id:string) => document.querySelector(".session-item.active")?.getAttribute("data-session-id")===id;
  const node = (id:string) => get(`[role=treeitem][data-branch-id="${id}"]`);
  const openTree = async (selector = ".branch-origin [data-action=open-branch-tree]") => {
    get(selector).click();
    await wait(()=>all(".branch-tree-modal [role=treeitem]").length===3,"complete branch tree");
    await wait(()=>!document.querySelector('[data-merge-summary][aria-busy="true"]'),"merge preview loaded");
    assertNoCurtain(".branch-tree-modal button");
  };
  const editor = () => get<HTMLTextAreaElement>("[data-merge-summary]");
  const submit = () => get<HTMLButtonElement>(".branch-merge-box .btn-primary");
  const openMerge = () => openTree(".branch-origin [data-action=open-merge-back]");
  let running: Response | undefined;
  try {
    await wait(()=>selected(child.id) && !area().disabled,"branch selected");
    assert.ok(!document.querySelector(".branch-tree-modal"));
    await openTree();
    assert.match(node(parent.id).querySelector(".branch-backend-badge")!.textContent!,/Offline B · test:b/);
    assert.match(node(sibling.id).textContent!,/cli:codex/);
    assert.match(node(child.id).textContent!,/起点 · fork point/);
    node(sibling.id).click();
    await wait(()=>selected(sibling.id) && lastReply()?.textContent?.includes("sibling answer") && !area().disabled,"sibling history");
    assert.ok(!document.querySelector(".branch-tree-modal"));
    await openTree();
    const enter = new window.Event("keydown",{bubbles:true,cancelable:true});
    Object.assign(enter,{key:"Enter"});
    node(parent.id).dispatchEvent(enter);
    await wait(()=>selected(parent.id) && all(".msg").length===1 && !area().disabled,"keyboard parent jump");
    assert.equal(get(".breadcrumb .branch-count-pill").textContent,"2 个分支");
    assert.ok(!document.querySelector(".branch-origin"));
    await openTree(".branch-count-pill");
    assert.match(get(".branch-merge-box").textContent!,/根会话/);
    node(child.id).click();
    await wait(()=>selected(child.id) && !area().disabled,"back to child");
    await openMerge();
    assert.equal(editor().value,"child answer");
    await editStudio("[data-merge-summary]","edited answer");
    submit().click();
    await wait(()=>selected(parent.id) && document.querySelector(".msg-merge-back") && !area().disabled,"merged parent");
    assert.equal(get(".msg-merge-back .msg-branch-badge").textContent,"分支合流");
    assert.match(get(".msg-merge-back .msg-body").textContent!,/edited answer/);
    assert.ok(!document.querySelector(".msg-merge-back .msg-actions"));
    get("[data-action=open-merged-source]").click();
    await wait(()=>selected(child.id) && !area().disabled,"source link");
    get(".command-palette-trigger").click();
    const mergeAction = '[data-item-id="action:merge-back"]';
    await wait(()=>document.querySelector(mergeAction),"merge palette action");
    assert.ok(document.querySelector('[data-item-id="action:branch-tree"]'));
    await openTree(mergeAction);
    assert.ok(!document.querySelector(".command-palette"));
    await editStudio("[data-merge-summary]","discard this");
    buttons("重新提取最近回复")[0].click();
    await wait(()=>editor().value==="child answer","restore latest completed answer");
    await editStudio("[data-merge-summary]","retain me");
    // Another client starts the parent after the button was enabled but before the POST reaches the route.
    intercept = (url,init) => {
      if (url.endsWith("/merge-back")) return (async () => {
        running = await request("/api/sessions/"+parent.id+"/run",{method:"POST",body:JSON.stringify({prompt:"merge race"})});
        return request(url,init);
      })();
    };
    submit().click();
    await wait(()=>document.querySelector(".branch-merge-box [role=alert]")?.textContent?.includes("409"),"merge conflict");
    assert.equal(editor().value,"retain me");
    assert.equal(running?.status,200);
    intercept = undefined;
    get('[aria-label="关闭分支树"]').click();
    await wait(()=>!document.querySelector(".branch-tree-modal"),"dismiss merge");
    await openMerge();
    await wait(()=>submit().disabled && get(".branch-merge-box").textContent?.includes("父分支会话正在运行"),"parent run lock");
    assert.equal(app.store.listMessages(parent.id).filter(m=>m.meta?.kind==="branch_merge").length,1);
    console.log("PASS · S3 branch tree · sibling/parent navigation · merge attribution · 409 draft and live lock");
  } finally {
    intercept = undefined;
    mergeTurn.resolve();
    await running?.text();
    reader.unmount();
    for (const s of [child,sibling,parent]) app.store.deleteSession(s.id);
  }
}
{
  const parent = app.store.createSession({title:"Merge origin",backendId:"local:harness",cwd:process.cwd()});
  const point = app.store.appendMessage({sessionId:parent.id,role:"assistant",content:"fork point"});
  const sibling = app.store.branchSession(parent.id,point.id,"test:b");
  const child = app.store.branchSession(parent.id,point.id,"local:harness");
  assert.ok(typeof child !== "string" && typeof sibling !== "string");
  const value = "fixture-sensitive-boundary";
  const prefix = "x".repeat(3993);
  const firstReply = app.store.appendMessage({sessionId:child.id,role:"assistant",content:prefix+value});
  const reader = mount();
  const secretPath = "/api/settings/secrets/BRANCH_BOUNDARY";
  const editor = () => document.querySelector<HTMLTextAreaElement>("[data-merge-summary]");
  const bodies: Array<{expectedRedactionVersion:string; expectedSourceMessageId?:string; summary?:string}> = [];
  try {
    await wait(()=>lastReply()?.textContent?.includes(value) && !area().disabled,"history before secret change");
    assert.equal((await request(secretPath,{method:"PUT",body:JSON.stringify({value})})).status,200);
    intercept = (url,init) => {
      if (url.endsWith("/merge-back")) bodies.push(JSON.parse(String(init?.body)));
    };
    get(".branch-origin [data-action=open-merge-back]").click();
    await wait(()=>editor()?.value.length===4000,"default merge preview");
    get(".branch-merge-box .btn-primary").click();
    await wait(()=>document.querySelector(".msg-merge-back") && !area().disabled,"default merge after secret change");
    const stored = app.store.listMessages(parent.id).at(-1)!;
    assert.ok(!stored.content.includes("fixture"),"stale secret prefix persisted");
    assert.ok(stored.content.endsWith(prefix+"[REDACT"));
    assert.ok(bodies[0].expectedRedactionVersion);
    const version = bodies[0].expectedRedactionVersion;
    assert.deepEqual(bodies,[{expectedRedactionVersion:version,expectedSourceMessageId:firstReply.id}]);
    get("[data-action=open-merged-source]").click();
    await wait(()=>document.querySelector(".branch-origin") && !area().disabled,"reopen source");
    get(".branch-origin [data-action=open-merge-back]").click();
    await wait(()=>editor()?.value.endsWith("[REDACT"),"masked preview");
    await editStudio("[data-merge-summary]","draft");
    const latest = app.store.appendMessage({sessionId:child.id,role:"assistant",content:"latest "+value});
    buttons("重新提取最近回复")[0].click();
    await wait(()=>editor()?.value==="latest [REDACTED]","re-extract latest redacted history");
    get(".branch-merge-box .btn-primary").click();
    await wait(()=>all(".msg-merge-back").length===2 && !area().disabled,"merge refreshed reply");
    assert.deepEqual(bodies,[{expectedRedactionVersion:version,expectedSourceMessageId:firstReply.id},
      {expectedRedactionVersion:version,expectedSourceMessageId:latest.id}]);
    assert.ok(app.store.listMessages(parent.id).at(-1)!.content.endsWith("latest [REDACTED]"));
    get("[data-action=open-merged-source]").click();
    await wait(()=>document.querySelector(".branch-origin") && !area().disabled,"return for stale preview");
    const changed = "changing-sensitive-boundary";
    app.store.appendMessage({sessionId:child.id,role:"assistant",content:prefix+changed});
    get(".branch-origin [data-action=open-merge-back]").click();
    await wait(()=>editor()?.value.endsWith("changin"),"preview before redaction change");
    await editStudio("[data-merge-summary]","edited "+editor()!.value);
    assert.equal((await request(secretPath,{method:"PUT",body:JSON.stringify({value:changed})})).status,200);
    const confirm = () => get(".branch-merge-box .btn-primary").click();
    const alert = () => document.querySelector(".branch-merge-box [role=alert]")?.textContent;
    const merged = () => app.store.listMessages(parent.id).filter(m=>m.meta?.kind==="branch_merge");
    confirm();
    await wait(()=>alert()?.includes("409") && editor()?.value.endsWith("[REDACT"),"redaction conflict refreshes preview");
    assert.ok(alert()?.includes("重新确认"));
    assert.ok(!editor()!.value.includes("changin"));
    assert.equal(merged().length,2);
    const next = app.store.appendMessage({sessionId:child.id,role:"assistant",content:"new completed answer"});
    confirm();
    await wait(()=>alert()?.includes("重新提取") && alert()?.includes("409"),"new source requires re-extraction");
    assert.equal(merged().length,2);
    assert.equal(editor()!.value,prefix+"[REDACT");
    buttons("重新提取最近回复")[0].click();
    await wait(()=>editor()?.value===next.content,"new source preview");
    confirm();
    await wait(()=>all(".msg-merge-back").length===3 && !area().disabled,"confirm new source explicitly");
    assert.equal(merged().length,3);
    assert.ok(merged()[2].content.endsWith("\n\n"+next.content));
    assert.ok(!JSON.stringify(merged()).includes("changin"));
    assert.deepEqual(bodies[4],{expectedSourceMessageId:next.id,expectedRedactionVersion:bodies[3].expectedRedactionVersion});
    assert.notEqual(bodies[2].expectedRedactionVersion,bodies[3].expectedRedactionVersion);
    console.log("PASS · S3 stale manual and automatic merges require explicit reconfirmation");

    row(sibling.id).click();
    await wait(()=>row(sibling.id).classList.contains("active") && !area().disabled,"branch with inherited replies only");
    get(".branch-origin [data-action=open-merge-back]").click();
    await wait(()=>editor()?.getAttribute("aria-busy")==="false","empty merge preview loaded");
    assert.equal(editor()!.value,"");
    const handwritten = "纯手写结论\n保留第二行与标点。";
    await editStudio("[data-merge-summary]",handwritten);
    assert.equal((await request(secretPath,{method:"PUT",body:JSON.stringify({value:"unrelated-change"})})).status,200);
    const statuses: number[] = [];
    let refreshedVersion: string | undefined;
    intercept = (url,init) => {
      if (url !== `/api/sessions/${sibling.id}/merge-back`) return;
      bodies.push(JSON.parse(String(init?.body)));
      return request(url,init).then(async response=>{
        statuses.push(response.status);
        if (response.status===409) refreshedVersion = (await response.clone().json()).preview.redactionVersion;
        return response;
      });
    };
    confirm();
    await wait(()=>alert()?.includes("409") && alert()?.includes("脱敏配置"),"manual draft revision conflict");
    assert.deepEqual(statuses,[409]);
    assert.equal(merged().length,3);
    assert.equal(editor()!.value,handwritten);
    assert.equal(get<HTMLButtonElement>(".branch-merge-box .btn-primary").disabled,false);
    confirm();
    await wait(()=>all(".msg-merge-back").length===4 && !area().disabled,"retry handwritten merge");
    assert.deepEqual(statuses,[409,201]);
    assert.ok(refreshedVersion);
    assert.notEqual(refreshedVersion,bodies.at(-2)!.expectedRedactionVersion);
    assert.equal(bodies.at(-2)!.summary,handwritten);
    assert.deepEqual(bodies.at(-1),{summary:handwritten,expectedRedactionVersion:refreshedVersion});
    assert.equal(merged().length,4);
    assert.equal(merged()[3].meta?.mergedFromSessionId,sibling.id);
    assert.ok(merged()[3].content.endsWith("\n\n"+handwritten));
    console.log("PASS · S3 empty preview retains handwritten draft across redaction 409 and retry");
    for (const session of [sibling,child]) {
      const selector = `.session-item[data-session-id="${session.id}"]`;
      get(selector+' [data-action="archive"]').click();
      await wait(()=>!document.querySelector(selector) && !area().disabled,"archive child");
      assert.equal(get(".breadcrumb .branch-count-pill").textContent,"2 个分支");
    }
    get(".branch-count-pill").click();
    await wait(()=>all(".branch-tree-node").filter(n=>n.textContent?.includes("已归档")).length===2,"both archived children visible");
    console.log("PASS · S3 late secret masking, fresh re-extraction and archived child counts");
  } finally {
    intercept = undefined;
    reader.unmount();
    await request(secretPath,{method:"DELETE"});
    for (const s of [child,sibling,parent]) app.store.deleteSession(s.id);
  }
}
const a = app.store.createSession({ title: "A", backendId: "local:harness", cwd: process.cwd() });
app.store.appendMessage({ sessionId: a.id, role: "assistant", content: "A only" });
const b = app.store.createSession({ title: "B", backendId: "local:harness", cwd: process.cwd() });
for (let i = 1; i <= 12; i++) {
  app.store.appendMessage({
    sessionId: b.id, role: i % 2 ? "user" : "assistant", content: "B " + i, backendId: "local:harness",
  });
}
const readyB = () => all(".msg").length === 12 && !area().disabled;
const scratch = app.store.createSession({ title: "R18", backendId: "local:harness", cwd: process.cwd() });
let root = mount();
try {
  const scratchReady = () => document.querySelector(`.session-item.active[data-session-id="${scratch.id}"]`) && !area().disabled;
  await wait(scratchReady, "R18 bootstrap");
  get(".composer .btn-primary.btn-curtain");
  assertNoCurtain(".settings-toggle", ".session-item", ".composer-pill", ".floating-menu button");
  assert.equal(app.store.getSession(a.id)?.unread, true);
  let receipts = 0;
  let failHistory = true;
  intercept = (url, init) => {
    if (url.endsWith(a.id + "/read") && init?.method === "POST") receipts++;
    if (failHistory && url.endsWith(a.id + "/messages"))
      return Promise.resolve(Response.json({ error: "history unavailable" }, { status: 500 }));
  };
  try {
    row(a.id).click();
    await wait(() => document.querySelector(".history-retry") && document.querySelector(".chat-error")?.textContent?.includes("500"), "failed unread history");
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.equal(receipts, 0);
    assert.equal(app.store.getSession(a.id)?.unread, true);
    failHistory = false;
    buttons("重试")[0]!.click();
    await wait(() => !area().disabled && get(".msg-body").textContent === "A only" && !app.store.getSession(a.id)?.unread, "read after successful retry");
    assert.equal(receipts, 1);
    row(scratch.id).click();
    await wait(scratchReady, "return from unread history");
  } finally {
    intercept = undefined;
  }
  console.log("PASS · unread history survives HTTP 500 until successful visible retry");
  // Chromium 161 returns a promise here. React effects must never return that promise as cleanup.
  const originalScroll = window.HTMLElement.prototype.scrollIntoView;
  let sideScrolled = false;
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    if (this.closest(".sidechat-turns")) sideScrolled = true;
    return Promise.resolve();
  };
  try {
    const composer = area();
    await type("旁聊关闭后保留草稿");
    get(".sidechat-toggle").click();
    await wait(() => sideScrolled && document.querySelector(".sidechat-panel"), "side chat scroll effect");
    get(".sidechat-toggle").click();
    await wait(() => !document.querySelector(".sidechat-panel"), "close side chat via toolbar");
    await Bun.sleep(20);
    assert.equal(area(), composer);
    assert.equal(composer.value, "旁聊关闭后保留草稿");
    await type("");
    console.log("PASS · Promise-returning scrollIntoView preserves the app and draft on side chat unmount");
  } finally {
    window.HTMLElement.prototype.scrollIntoView = originalScroll;
  }
  const theme = () => get(".theme-toggle").getAttribute("data-theme");
  assert.equal(theme(), "light");
  assert.ok(press(".composer textarea", "Å", { metaKey: true, altKey: true, shiftKey: true, code: "" }).defaultPrevented);
  await wait(() => theme() === "dark", "macOS theme shortcut without code");
  assert.ok(press(".composer textarea", "Unidentified", { metaKey: true, altKey: true, shiftKey: true, code: "KeyA" }).defaultPrevented);
  await wait(() => theme() === "light", "theme shortcut by physical KeyA");
  assert.ok(press(".composer textarea", "Å", { metaKey: true, altKey: true, shiftKey: true, code: "KeyA" }).defaultPrevented);
  await wait(() => theme() === "dark", "macOS theme shortcut");
  press(".composer textarea", "A", { ctrlKey: true, altKey: true, shiftKey: true });
  await wait(() => theme() === "light", "theme shortcut by key");
  console.log("PASS · theme shortcut accepts macOS Å/KeyA and plain A");

  const patchGate = Promise.withResolvers<void>();
  const initialPatches = patches;
  intercept = (url, init) => init?.method === "PATCH" ? patchGate.promise.then(() => request(url, init)) : undefined;
  try {
    get('.session-item.active [data-action="favorite"]').click();
    press(".composer textarea", "P", { ctrlKey: true, shiftKey: true });
    await wait(() => area().disabled, "favorite PATCH pending");
    press(".composer textarea", "P", { metaKey: true, shiftKey: true });
    assert.equal(patches, initialPatches + 1, "favorite shortcuts must not duplicate a pending PATCH");
  } finally {
    intercept = undefined;
    patchGate.resolve();
  }
  await wait(() => scratchReady() && app.store.getSession(scratch.id)?.favorite, "favorite saved");
  press(".composer textarea", "P", { metaKey: true, shiftKey: true });
  await wait(() => scratchReady() && !app.store.getSession(scratch.id)?.favorite, "unfavorite after unlock");
  assert.equal(patches, initialPatches + 2);
  console.log("PASS · favorite shortcuts respect in-flight PATCH and unlock after completion");

  const scratchKey = "videcy:stash:" + scratch.id;
  const bKey = "videcy:stash:" + b.id;
  await type("persistent draft");
  const setItem = localStorage.setItem;
  localStorage.setItem = () => { throw new DOMException("stash quota exceeded", "QuotaExceededError"); };
  try {
    get("#more-tabs .stash-btn").click();
    await wait(() => document.querySelector(".chat-error") || area().value === "", "failed stash write");
    assert.equal(area().value, "persistent draft");
    assert.equal(JSON.parse(sessionStorage.getItem("videcy:drafts")!)[scratch.id], "persistent draft");
    assert.equal(localStorage.getItem(scratchKey), null);
    await expectError("stash quota exceeded");
  } finally {
    localStorage.setItem = setItem;
  }
  // A second window writes before its storage event reaches this window.
  localStorage.setItem(bKey, "other window");
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "", "stash draft");
  assert.equal(localStorage.getItem(scratchKey), "persistent draft");
  assert.equal(localStorage.getItem(bKey), "other window");
  localStorage.removeItem(bKey);
  const removeItem = localStorage.removeItem;
  localStorage.removeItem = () => { throw new Error("stash removal denied"); };
  try {
    get("#more-tabs .stash-btn").click();
    await expectError("stash removal denied");
    assert.equal(area().value, "");
    assert.equal(sessionStorage.getItem("videcy:drafts"), null);
    assert.equal(buttons("恢复暂存").length, 1);
    assert.equal(localStorage.getItem(scratchKey), "persistent draft");
  } finally {
    localStorage.removeItem = removeItem;
  }
  console.log("PASS · failed stash writes and removals surface errors without changing draft or stash");
  for (const draft of ["", "draft to swap"]) {
    await type(draft);
    const savedDrafts = sessionStorage.getItem("videcy:drafts");
    const save = sessionStorage.setItem;
    sessionStorage.setItem = () => { throw new DOMException("draft quota exceeded", "QuotaExceededError"); };
    try {
      get("#more-tabs .stash-btn").click();
      await wait(() => document.querySelector(".chat-error") || area().value !== draft, "draft write failed");
      assert.equal(localStorage.getItem(scratchKey), "persistent draft");
      assert.equal(area().value, draft);
      assert.equal(sessionStorage.getItem("videcy:drafts"), savedDrafts);
      await expectError("draft quota exceeded");
    } finally {
      sessionStorage.setItem = save;
    }
  }
  console.log("PASS · restore and swap preserve both texts when sessionStorage rejects the incoming draft");
  await type("window-only draft");
  root.unmount();
  storage.clear(); // Simulate closing the window while retaining same-origin localStorage.
  root = mount();
  await wait(scratchReady, "R18 new window");
  assert.equal(area().value, "");
  assert.equal(buttons("恢复暂存").length, 1);
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "persistent draft", "restore after closing window");
  assert.equal(localStorage.getItem(scratchKey), null);
  console.log("PASS · stash survives a fresh window while ordinary drafts expire");

  function otherWindowStash(value: string | null) {
    if (value === null) localStorage.removeItem(scratchKey);
    else localStorage.setItem(scratchKey, value);
    const event = new window.Event("storage");
    Object.assign(event, { key: scratchKey, newValue: value, storageArea: localStorage });
    window.dispatchEvent(event);
  }
  await type("");
  otherWindowStash("remote draft");
  await wait(() => buttons("恢复暂存").length, "remote stash appears");
  otherWindowStash(null);
  await wait(() => !document.querySelector("#more-tabs .stash-btn"), "remote removal hides restore");
  otherWindowStash("remote draft");
  await wait(() => buttons("恢复暂存").length, "remote stash returns");
  otherWindowStash("persistent draft");
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "persistent draft", "restore latest remote edit");
  assert.equal(localStorage.getItem(bKey), null);
  console.log("PASS · per-session writes preserve other windows' edits and storage events sync add, update and delete");

  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "", "stash before delete");
  assert.equal(localStorage.getItem(scratchKey), "persistent draft");

  intercept = (url, init) => url === "/api/sessions" && !init?.method ? request("/api/list-failed") : undefined;
  try {
    for (const id of [a.id, b.id, a.id, b.id]) {
      const wasPinned = app.store.getSession(id)!.pinnedAt !== undefined;
      get(`[data-session-id="${id}"] [data-action="pin"]`).click();
      await expectError("list-failed");
      assert.equal(app.store.getSession(id)!.pinnedAt !== undefined, !wasPinned);
      assert.deepEqual(all(".session-item").map(el => el.getAttribute("data-session-id")),
        app.store.listSessions().map(session => session.id));
      assert.ok(scratchReady());
    }
  } finally {
    intercept = undefined;
  }
  console.log("PASS · pin and unpin preserve server order despite failed list refresh");

  get('.session-item.active [data-action="pin"]').click();
  await wait(() => scratchReady() && app.store.getSession(scratch.id)?.pinnedAt, "pin before New");
  intercept = (url, init) => url === "/api/sessions" && !init?.method ? request("/api/list-failed") : undefined;
  try {
    get("[data-action=new-session]").click();
    await expectError("list-failed");
    assert.deepEqual(all(".session-item").map(el => el.getAttribute("data-session-id")),
      app.store.listSessions().map(session => session.id));
    assert.equal(get(".session-item").getAttribute("data-session-id"), scratch.id);
    assert.equal(get(".session-item.active").getAttribute("data-session-id"), app.store.listSessions()[1]!.id);
  } finally {
    intercept = undefined;
  }
  get('.session-item.active [data-action="delete"]').click();
  await confirmDelete();
  await wait(scratchReady, "return to pinned session");
  get('.session-item.active [data-action="pin"]').click();
  await wait(() => scratchReady() && !app.store.getSession(scratch.id)!.pinnedAt, "unpin after New");
  console.log("PASS · New selects the created session without displacing pinned rows on refresh failure");

  app.store.updateSession(b.id, { favorite: true });
  get('.session-item.active [data-action="favorite"]').click();
  await wait(() => scratchReady() && app.store.getSession(scratch.id)?.favorite, "two favorites");
  get("[data-action=search]").click();
  await wait(()=>document.querySelector(".session-search"),"expand filters");
  assertNoCurtain(".session-filter-tab");
  const favorites = () => get('[data-filter="favorite"]');
  favorites().click();
  await wait(() => all(".session-item").length === 2 && scratchReady(), "favorites only");
  intercept = (url, init) => url === "/api/sessions?favorite=1" && !init?.method ? request("/api/list-failed") : undefined;
  try {
    get('.session-item.active [data-action="favorite"]').click();
    await expectError("list-failed");
    assert.ok(!app.store.getSession(scratch.id)!.favorite);
    assert.equal(favorites().getAttribute("aria-pressed"), "true");
    assert.deepEqual(all(".session-item").map(el => el.getAttribute("data-session-id")), [b.id]);
    assert.equal(get(".session-item.active").getAttribute("data-session-id"), b.id);
    await wait(readyB, "remaining favorite selected");
  } finally {
    intercept = undefined;
  }
  favorites().click();
  await wait(() => all(".session-item").length === 3 && readyB(), "leave favorites");
  get('.session-item.active [data-action="favorite"]').click();
  await wait(() => !app.store.getSession(b.id)!.favorite && readyB(), "reset favorite B");
  console.log("PASS · successful unfavorite updates filtered membership and selection despite failed refresh");

  localStorage.removeItem(scratchKey); // Another window removed it before this window received the event.
  await type("keep B");
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "", "stash B");
  assert.equal(localStorage.getItem(scratchKey), null, "stashing B must not resurrect a remote deletion");
  otherWindowStash("remote draft to delete");
  deleteButton(scratch.id).click();
  await confirmDelete();
  await wait(() => !document.querySelector(`[data-session-id="${scratch.id}"]`) && readyB(), "delete R18 session");
  assert.equal(app.store.getSession(scratch.id), null);
  assert.equal(localStorage.getItem(scratchKey), null);
  assert.equal(localStorage.getItem(bKey), "keep B");
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "keep B", "restore surviving stash");
  assert.equal(localStorage.getItem(bKey), null);
  assert.equal(localStorage.getItem("videcy:stash"), null);
  console.log("PASS · deleting a session removes only its own persisted stash");
  await type("draft B");
  row(a.id).click();
  await wait(() => all(".msg").length === 1 && !area().disabled, "switch to A");
  assert.equal(area().value, "");
  await type("draft A");
  root.unmount();
  root = mount();
  await wait(readyB, "remount B");
  assert.equal(area().value, "draft B");

  const late = Promise.withResolvers<void>();
  let delayed = false;
  intercept = (url) => {
    if (!url.endsWith(a.id + "/messages")) return;
    delayed = true;
    return request(url).then(async res => { await late.promise; return res; });
  };
  row(a.id).click();
  await wait(() => delayed && area().disabled, "pending A");
  assert.equal(area().value, "draft A");
  row(b.id).click();
  await wait(readyB, "B overtakes A");
  late.resolve();
  await Bun.sleep(30);
  intercept = undefined;
  assert.equal(all(".msg").length, 12);
  assert.equal(get(".msg-body").textContent, "B 1");
  assert.equal(area().value, "draft B");
  assert.equal(all(".chat-error").length, 0);
  console.log("PASS · independent drafts · remount · stale messages");

  intercept = url => url.endsWith(b.id + "/messages") ? request("/api/sessions/missing/messages") : undefined;
  row(b.id).click();
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("404"), "same session refresh failed");
  assert.equal(all(".msg").length, 12);
  assert.equal(get(".msg-body").textContent, "B 1");
  assert.ok(get<HTMLButtonElement>(".composer .btn-primary").disabled);
  assert.ok(get<HTMLButtonElement>(".cmd-pill").disabled);
  assert.ok(!get("[data-context-count]").textContent!.includes("0 / 0"));
  assert.equal(area().value, "draft B");
  intercept = undefined;
  buttons("重试")[0]!.click();
  await wait(() => readyB() && !document.querySelector(".chat-error"), "retry same session");
  assert.ok(get("[data-context-count]").textContent!.includes("12 / 12"));
  assert.ok(!get<HTMLButtonElement>(".composer .btn-primary").disabled);
  console.log("PASS · same-session refresh failure · 12 messages retained · send locked until retry");

  buttons("从这里分支").at(-1)!.click();
  await wait(() => all(".branch-panel").length, "branch preview");
  get(".branch-panel .btn-primary.btn-curtain");
  get(".branch-panel .btn-ghost");
  assert.equal(get<HTMLSelectElement>(".branch-panel select").value, "local:harness");
  assert.match(get(".branch-panel").textContent!, /复制 12 条/);
  for (const backend of ["cli:codex", "cli:agy", "api:deepseek", "local:harness"]) {
    const range = backend.startsWith("cli:") ? "10 / 12" : "12 / 12";
    choose(".branch-panel select", backend);
    await wait(() => get(".branch-panel").textContent?.includes(range), "branch " + backend);
    await changeBackend(b.id, backend);
    assert.ok(get("[data-context-count]").textContent!.includes(range), backend);
  }
  assert.equal(runs.length, 0);
  console.log("PASS · branch and composer history · CLI 10/12 · local/API 12/12");

  choose(".branch-panel select", "test:b");
  buttons("创建分支")[0]!.click();
  await wait(() => document.querySelector(".branch-origin") && readyB(), "branch to B provider");
  const child = app.store.listSessions().find(s => s.branch)!;
  assert.equal(child.backendId, "test:b");
  assert.equal(child.branch!.parentId, b.id);
  assert.equal(area().value, "");
  assert.equal(runs.length, 0);
  assert.equal(buttons("带回原会话").length, 0);

  const presetPlugin = await app.kernel.mountPlugin({
    name: "verify:presets",
    setup(ctx) {
      ctx.registerPreset({ id: "only-b", name: "B only", backendId: "test:b", instructions: "review" });
      ctx.registerPreset({ id: "local-mode", name: "Local", backendId: "local:harness", instructions: "explain", model: "preset-model" });
    },
  });
  assert.equal(presetPlugin.status, "loaded", presetPlugin.error);
  const restricted = '#preset-select option[value="only-b"]';
  await wait(() => document.querySelector(restricted), "plugin loaded via SSE");
  choose("#model-picker #preset-select", "only-b");
  await wait(() => preset() === "only-b", "compatible selection");
  await changeBackend(child.id, "local:harness");
  assert.equal(preset(), "");
  assert.ok(get<HTMLOptionElement>(restricted).disabled);
  assert.ok(get(restricted).textContent!.includes("[仅限 test:b]"));
  const before = patches;
  choose("#model-picker #preset-select", "local-mode");
  await send("preset request");
  assert.equal(patches, before);
  assert.equal(app.store.getSession(child.id)!.backendId, "local:harness");
  assert.equal(runs.at(-1)!.presetId, "local-mode");
  assert.equal(app.store.listMessages(child.id).at(-1)!.meta?.presetId, "local-mode");
  assert.equal(lastReply().querySelector(".msg-model")!.textContent, "preset-model");
  assert.equal(preset(), "local-mode");
  const widgets = Promise.withResolvers<void>();
  let waitingForWidgets = false;
  intercept = url => {
    if (url !== "/api/widgets") return;
    waitingForWidgets = true;
    return widgets.promise.then(() => request("/api/widgets-unavailable"));
  };
  await app.kernel.unmountPlugin("verify:presets");
  await wait(() => waitingForWidgets && !document.querySelector(restricted) && preset() === "",
    "unmount while widgets are still pending");
  widgets.resolve();
  await expectError("widgets-unavailable");
  await wait(() => !document.querySelector(restricted) && preset() === "", "unmount despite widget failure");
  assert.equal(document.querySelector('#preset-select option[value="local-mode"]'), null);
  // Exercise the final SSE frame even when its trailing newlines are missing.
  intercept = (url, init) => url.endsWith("/run") ? request(url, init).then(async res =>
    new Response((await res.text()).trimEnd(), { status: res.status, headers: res.headers })) : undefined;
  await send("/help");
  intercept = undefined;
  assert.ok(!("presetId" in runs.at(-1)!));
  assert.equal(lastReply().querySelector(".msg-backend")!.textContent, "plugin:user:slash-commands");
  assert.equal(lastReply().querySelector(".msg-model"), null);
  console.log("PASS · cross-subscription branch · preset unload despite failed widgets · /help · SSE tail");

  await type("route");
  get(".composer .btn-primary").click();
  await wait(() => document.querySelector(".msg-streaming .msg-model"), "routed stream");
  assert.equal(get(".msg-streaming .msg-backend").textContent, "test:b");
  assert.equal(get(".msg-streaming .msg-model").textContent, "model-b");
  assert.equal(runs.at(-1)!.backendId, "local:harness");
  release.resolve();
  await wait(() => !document.querySelector(".msg-streaming") && !area().disabled, "routed completion");
  row(b.id).click();
  await wait(readyB, "return to B");
  assert.equal(area().value, "draft B");
  row(child.id).click();
  await wait(() => all(".msg").length === 18 && !area().disabled, "reload persisted replies");
  assert.equal(lastReply().querySelector(".msg-backend")!.textContent, "test:b");
  assert.equal(lastReply().querySelector(".msg-model")!.textContent, "model-b");
  assert.equal(buttons("带回原会话").length, 3);

  buttons("从这里分支").at(-1)!.click();
  await wait(() => buttons("创建分支").length, "open branch before run");
  await stopBeforeSave();
  assert.equal(cancelPaths.at(-1), "/api/sessions/" + child.id + "/cancel");
  assert.ok(!area().disabled && !get<HTMLButtonElement>("[data-action=new-session]").disabled);
  assert.ok(deleteButton(child.id).disabled && !deleteButton(b.id).disabled);
  assert.ok(!get<HTMLButtonElement>(".cmd-pill").disabled);
  for (const selector of ["#model-picker #backend-select", "#model-picker #preset-select", ".branch-panel select"]) {
    assert.ok(get<HTMLSelectElement>(selector).disabled, selector);
  }
  for (const label of ["从这里分支", "创建分支"]) {
    assert.ok(buttons(label).length && buttons(label).every(button => button.disabled), label);
  }
  assert.equal(all(".session-item.disabled").length, 0);
  assert.equal(buttons("加入队列").length, 1);
  await type("draft before abort persisted");
  finishAbort.resolve();
  await wait(() => !area().disabled && !document.querySelector(".msg-streaming") &&
    lastReply()?.querySelector(".msg-meta-badge"), "delayed abort persisted");
  assert.equal(area().value, "draft before abort persisted");
  assert.equal(all(".msg").length, app.store.listMessages(child.id).length);
  assert.equal(app.store.listMessages(child.id).at(-1)!.meta?.finishReason, "aborted");
  console.log("PASS · Stop explicitly cancels · interrupted reply synchronized · new draft preserved");
  assert.equal(lastReply().querySelector(".msg-meta-badge")!.textContent, "已中断");
  assert.equal(lastReply().querySelector("button"), null);
  assert.equal(all(".session-item.disabled").length, 0);
  const widgetFailure = Promise.withResolvers<void>();
  let failedWidget = false;
  intercept = url => url === "/api/widgets" ? widgetFailure.promise.then(() => {
    failedWidget = true;
    return request("/api/widgets-unavailable");
  }) : undefined;
  await send("fail");
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("provider failed"), "provider error");
  widgetFailure.resolve();
  await wait(() => failedWidget, "delayed widget failure");
  await Bun.sleep(30);
  assert.ok(get(".chat-error").textContent!.includes("provider failed"));
  intercept = undefined;
  await expectError("provider failed");
  console.log("PASS · delayed metadata failure preserves provider error");
  assert.equal(lastReply().querySelector(".msg-meta-badge")!.textContent, "错误");
  assert.equal(lastReply().querySelector("button"), null);
  console.log("PASS · routed live and persisted model · running locks · stop and reload · failed reply");

  deleteButton(b.id).click();
  await confirmDelete();
  await wait(() => document.querySelector(".branch-origin")?.textContent?.includes("原会话已删除"), "delete parent");
  assert.equal(app.store.getSession(b.id), null);
  assert.equal(all(".msg").length, 22);
  assert.equal(buttons("带回原会话").length, 3);
  assert.ok(buttons("带回原会话").every(button => button.disabled));
  assert.ok(buttons("回到原会话")[0]!.disabled);
  assert.equal(JSON.parse(storage.get("videcy:drafts")!)[b.id], undefined);
  console.log("PASS · deleted parent · retained child · disabled return · removed draft");

  // Send malformed or missing requests through the real API. Only transport loss throws locally.
  const path = "/api/sessions/" + child.id;
  const retry = "keep this draft";
  await type("separate stash");
  get("#more-tabs .stash-btn").click();
  await wait(() => area().value === "", "stash before delayed POST");
  const pendingSend = Promise.withResolvers<void>();
  intercept = (url, init) => url === path + "/run"
    ? pendingSend.promise.then(() => request("/api/sessions/missing/run", init)) : undefined;
  try {
    await type(retry);
    get(".composer .btn-primary").click();
    await wait(() => area().value === "" && document.querySelector(".msg-streaming"), "POST pending");
    assert.ok(get<HTMLButtonElement>("#more-tabs .stash-btn").disabled);
    press(".composer textarea", "s", { ctrlKey: true });
    assert.equal(localStorage.getItem("videcy:stash:" + child.id), "separate stash");
    press(".composer textarea", "s", { metaKey: true });
    press(".composer textarea", "k", { ctrlKey: true });
    await wait(() => document.querySelector(".command-palette-input"), "open during pending POST");
    assert.ok(get<HTMLButtonElement>('[data-item-id="action:stash"]').disabled);
    press(".command-palette-input", "Escape");
    assert.equal(area().value, "");
    assert.equal(localStorage.getItem("videcy:stash:" + child.id), "separate stash");
  } finally {
    intercept = undefined;
    pendingSend.resolve();
  }
  await expectError("404");
  assert.equal(area().value, retry);
  assert.equal(get<HTMLButtonElement>("#more-tabs .stash-btn").disabled, false);
  assert.equal(localStorage.getItem("videcy:stash:" + child.id), "separate stash");
  await type("");
  press(".composer textarea", "s", { metaKey: true });
  await wait(() => area().value === "separate stash", "stash unlocked after failed POST");
  console.log("PASS · pending POST locks stash button, shortcuts and palette, then restores failed send");

  for (const detail of ["400", "404", "offline"]) {
    intercept = (url, init) => {
      if (url !== path + "/run") return;
      if (detail === "offline") throw new TypeError("offline");
      if (detail === "404") return request("/api/sessions/missing/run", init);
      return request(url, { ...init, body: JSON.stringify({ prompt: retry, presetId: "missing" }) });
    };
    await send(retry);
    await expectError(detail);
    assert.equal(area().value, retry);
    assert.equal(JSON.parse(storage.get("videcy:drafts")!)[child.id], retry);
  }
  intercept = undefined;

  // Hold a genuine second client open so run, PATCH, branch and DELETE all receive HTTP 409.
  // Simulate missed events: this client still thinks the session is idle.
  events.close();
  events.onerror!();
  const busy = await request(path + "/run", {
    method: "POST",
    body: JSON.stringify({ prompt: "hold" }),
  });
  assert.equal(busy.status, 200);
  try {
    await send(retry);
    await expectError("会话正在运行 (409)");
    assert.equal(area().value, retry);
    choose("#model-picker #backend-select", "test:b");
    await expectError("409");
    assert.equal(get<HTMLSelectElement>("#model-picker #backend-select").value, "local:harness");
    buttons("从这里分支")[0]!.click();
    await wait(() => buttons("创建分支").length, "409 branch");
    buttons("创建分支")[0]!.click();
    await expectError("409");
    deleteButton(child.id).click();
    await confirmDelete();
    await expectError("409");
    assert.equal(all(".session-item").length, 2);
    assert.ok(row(child.id).classList.contains("active"));
    assert.ok(app.store.getSession(child.id));
    assert.equal(area().value, retry);
  } finally {
    assert.equal((await request(path + "/cancel", { method: "POST" })).status, 200);
    await busy.text();
    events.controller = new AbortController();
    void events.listen("/api/events");
  }

  intercept = url => url.endsWith(a.id + "/messages") ? request("/api/sessions/missing/messages") : undefined;
  row(a.id).click();
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("Session not found (404)"), "load A failed");
  assert.equal(area().value, "draft A");
  assert.equal(all(".msg").length, 0);
  assert.ok(area().disabled && get<HTMLButtonElement>(".composer .btn-primary").disabled);
  assert.ok(get<HTMLButtonElement>("#more-tabs .stash-btn").disabled);
  press(".composer textarea", "s", { ctrlKey: true });
  assert.equal(localStorage.getItem("videcy:stash:" + a.id), null);
  assert.ok(!get("[data-context-count]").textContent!.includes("0 / 0"));
  assert.equal(all(".empty-state").length, 0);
  get(".chat-error button").click();
  await wait(() => !document.querySelector(".chat-error"), "dismiss history error");
  assert.ok(area().disabled);
  intercept = undefined;
  buttons("重试")[0]!.click();
  await wait(() => document.querySelector(".msg-body")?.textContent === "A only" && !area().disabled, "retry messages");
  console.log("PASS · 400/404/409/network · draft retained · failed PATCH/branch/delete · retry messages");

  // Forward the real user frame, then drop the connection while the backend continues.
  const original = "  restore after stream failure  ";
  intercept = (url, init) => {
    if (!url.endsWith("/run")) return;
    return request(url, init).then(res => {
      const reader = res.body!.getReader();
      return new Response(new ReadableStream({
        async start(controller) {
          const first = await reader.read();
          assert.match(new TextDecoder().decode(first.value), /"type":"user_message"/);
          controller.enqueue(first.value);
          await wait(() => all(".msg-user").at(-1)?.textContent?.includes(original.trim()), "user frame");
          controller.error(new TypeError("stream disconnected"));
        },
      }), { status: res.status, headers: res.headers });
    });
  };
  await send(original);
  await expectError("stream disconnected");
  intercept = undefined;
  assert.equal(area().value, original);
  assert.equal(JSON.parse(storage.get("videcy:drafts")!)[a.id], original);
  await wait(() => app.store.listMessages(a.id).length === 3 && all(".msg").length === 3, "stream recovery");
  assertHistory(a.id);
  console.log("PASS · stream disconnected after user_message · exact draft restored · history synchronized");

  intercept = url => url === "/api/sessions" ? request("/api/sessions-list-unavailable") : undefined;
  choose("#model-picker #backend-select", "test:b");
  await expectError("sessions-list-unavailable");
  intercept = undefined;
  assert.equal(app.store.getSession(a.id)!.backendId, "test:b");
  assert.equal(get<HTMLSelectElement>("#model-picker #backend-select").value, "test:b");
  assert.equal(get(".session-item.active").getAttribute("data-backend"), "test:b");
  await send("keep confirmed backend");
  assert.equal(runs.at(-1)!.backendId, "test:b");
  assert.equal(app.store.getSession(a.id)!.backendId, "test:b");
  assert.equal(lastReply().querySelector(".msg-backend")!.textContent, "test:b");
  console.log("PASS · successful PATCH survives failed session list refresh and next send");

  // Leave and re-enter while the first GET can still only see the user message.
  await stopBeforeSave();
  row(child.id).click();
  await wait(() => document.querySelector(".branch-origin") && !area().disabled, "switch after Stop");
  row(a.id).click();
  await wait(() => !document.querySelector(".branch-origin") && !area().disabled &&
    document.querySelector(".msg-streaming .msg-body")?.textContent === "response hold", "return before abort persisted");
  finishAbort.resolve();
  await wait(() => app.store.listMessages(a.id).at(-1)?.meta?.finishReason === "aborted", "abort saved after switch");
  await wait(() => !area().disabled && lastReply()?.querySelector(".msg-meta-badge")?.textContent === "已中断",
    "recover interrupted session after switching back");
  assertHistory(a.id);
  console.log("PASS · Stop · switch away and back before run:end · interrupted reply restored");

  // Delay the actual run:end frame until the next stream is writing messages.
  await stopBeforeSave();
  const oldSnapshot = Promise.withResolvers<void>();
  const deliver = events.onmessage!;
  let delayedEnd: { data: string } | undefined;
  events.onmessage = frame => {
    if (JSON.parse(frame.data).event === "run:end") delayedEnd = frame;
    else deliver(frame);
  };
  finishAbort.resolve();
  await wait(() => delayedEnd && app.store.listMessages(a.id).at(-1)?.meta?.finishReason === "aborted", "old run:end");
  events.onmessage = deliver;
  await type("next");
  get(".composer .btn-primary").click();
  await wait(() => document.querySelector(".msg-streaming .msg-body")?.textContent === "response next", "next turn");
  intercept = url => url.endsWith(a.id + "/messages") ?
    request(url).then(async res => { await oldSnapshot.promise; return res; }) : undefined;
  deliver(delayedEnd!);
  await Bun.sleep(30);
  intercept = undefined;
  nextTurn.resolve();
  await wait(() => !document.querySelector(".msg-streaming") &&
    lastReply()?.querySelector(".msg-body")?.textContent === "response next", "next reply displayed");
  oldSnapshot.resolve();
  await Bun.sleep(30);
  assert.equal(lastReply().querySelector(".msg-body")!.textContent, "response next");
  assertHistory(a.id);
  console.log("PASS · old recovery snapshot cannot overwrite a newer SSE reply");

  await stopBeforeSave();
  const slowMetadata = Promise.withResolvers<void>();
  const pendingPaths = new Set<string>();
  intercept = url => {
    if (!["/api/backends", "/api/plugins", "/api/widgets"].includes(url)) return;
    pendingPaths.add(url);
    return slowMetadata.promise.then(() => request(url));
  };
  finishAbort.resolve();
  await wait(() => pendingPaths.size === 3 && !document.querySelector(".msg-streaming") && !area().disabled &&
    lastReply()?.querySelector(".msg-body")?.textContent === "response hold", "run:end without metadata");
  assert.equal(lastReply().querySelector(".msg-meta-badge")!.textContent, "已中断");
  intercept = undefined;
  slowMetadata.resolve();
  console.log("PASS · run:end synchronizes interrupted turn while all metadata requests are pending");

  await stopBeforeSave();
  events.close();
  events.onerror!();
  finishAbort.resolve();
  await wait(() => app.store.listMessages(a.id).at(-1)?.meta?.finishReason === "aborted", "missed run:end");
  await wait(() => !document.querySelector(".msg-streaming") && lastReply().querySelector(".msg-meta-badge"), "POST stream remains live without EventSource");
  events.controller = new AbortController();
  void events.listen("/api/events");
  await wait(() => !area().disabled && all(".msg").length === app.store.listMessages(a.id).length,
    "reconnect reloads interrupted turn");
  assert.equal(lastReply().querySelector(".msg-meta-badge")!.textContent, "已中断");
  console.log("PASS · EventSource reconnect recovers missed run:end");

  // The manager accepts the run before plugin hooks finish.
  const previousCancels = cancelPaths.length;
  await type("slow hook");
  get(".composer .btn-primary").click();
  await wait(() => all(".msg-user .msg-body").at(-1)?.textContent === "slow hook", "user accepted before hook");
  get(".composer .btn-danger").click();
  await wait(() => cancelPaths.length > previousCancels && app.runManager.getSessionRun(a.id)?.activeRun?.cancelling, "stop during hook");
  intercept = undefined;
  beforeStart.resolve();
  await wait(() => !app.runManager.isRunning(a.id) && !document.querySelector(".msg-streaming") &&
    !area().disabled, "cancelled before backend start");
  assert.equal(app.store.listMessages(a.id).at(-1)!.content, "slow hook");
  assert.equal(all(".msg").at(-1)!.querySelector(".msg-body")!.textContent, "slow hook");
  assert.equal(all(".msg").at(-1)!.classList.contains("msg-user"), true);
  console.log("PASS · Stop during beforeRun skips backend · no fabricated reply");

  const truncated = "  missing terminal frame  ";
  let eofReloads = 0;
  intercept = (url, init) => {
    if (url.endsWith(a.id + "/messages")) eofReloads++;
    if (!url.endsWith("/run")) return;
    return request(url, init).then(async res => {
      const frames = (await res.text()).split("\n").filter(line => line.startsWith("data:"));
      const partial = frames.filter(line => ["user_message", "source", "text_delta"].includes(JSON.parse(line.slice(5)).type));
      return new Response(partial.join("\n\n"), { status: res.status, headers: res.headers });
    });
  };
  await send(truncated);
  await expectError("提前结束");
  intercept = undefined;
  assert.ok(eofReloads > 0);
  assert.equal(area().value, truncated);
  assert.equal(JSON.parse(storage.get("videcy:drafts")!)[a.id], truncated);
  assertHistory(a.id);
  console.log("PASS · early EOF without terminal frame · draft restored and history synchronized");

  await send("empty reply");
  assert.equal(all(".chat-error").length, 0);
  assert.equal(area().value, "");
  assert.ok(all(".msg").at(-1)!.classList.contains("msg-user"));
  intercept = (url, init) => url.endsWith("/run") ? request(url, init).then(async res => {
    const frames = (await res.text()).split("\n").filter(line => !line.includes('"type":"done"'));
    return new Response(frames.join("\n"), { status: res.status, headers: res.headers });
  }) : undefined;
  await send("assistant terminal");
  intercept = undefined;
  assert.equal(all(".chat-error").length, 0);
  assert.equal(area().value, "");
  assert.equal(lastReply().querySelector(".msg-body")!.textContent, "response assistant terminal");
  console.log("PASS · done alone and assistant_message alone both terminate SSE successfully");

  await app.kernel.mountPlugin({ name: "verify:session-presets", setup(ctx) {
    for (const id of ["agent-a", "agent-b"]) ctx.registerPreset({ id, name: id, instructions: id });
  } });
  await wait(() => document.querySelector('#preset-select option[value="agent-a"]'), "shared presets");
  choose("#model-picker #preset-select", "agent-a");
  const previousStops = cancelPaths.length;
  const startCount = runs.length;
  await type("background");
  get(".composer .btn-primary").click();
  const inBackground = () => document.querySelector(".msg-streaming .msg-body")?.textContent === "response background";
  await wait(() => inBackground() && row(a.id).querySelector(".session-run-dot"), "A running");
  get("[data-action=new-session]").click();
  await wait(() => !area().disabled && all(".msg").length === 0 && all(".session-item").length === 3, "New during A");
  const parallel = app.store.listSessions()[0]!;
  assert.equal(parallel.backendId, "local:harness");
  await changeBackend(parallel.id, "test:b");
  assert.equal(preset(), "");
  choose("#model-picker #preset-select", "agent-b");
  await send("parallel B");
  assert.equal(runs.at(-1)!.presetId, "agent-b");
  assert.equal(lastReply().querySelector(".msg-body")!.textContent, "response parallel B");
  assert.ok(app.runManager.isRunning(a.id));
  assert.equal(all(".msg-user").length, 1);
  assert.ok(!deleteButton(parallel.id).disabled);
  console.log("PASS · background A · new session B completes independently");

  const replayCount = () => streamPaths.filter(path => path.endsWith(a.id + "/stream")).length;
  const beforeReturn = replayCount();
  row(a.id).click();
  await wait(() => replayCount() > beforeReturn && inBackground() && !area().disabled, "return to A");
  const checkReplay = () => {
    assert.equal(all(".msg-user .msg-body").filter(el => el.textContent === "background").length, 1);
    assert.equal(area().value, "");
    assert.equal(all(".chat-error").length, 0);
    assert.equal(cancelPaths.length, previousStops);
  };
  checkReplay();
  assert.equal(preset(), "agent-a");
  await type("queued drop");
  buttons("加入队列")[0]!.click();
  await wait(() => all(".queue-item").length === 1 && !area().value, "queue with restored preset");
  assert.equal(runs.at(-1)!.enqueue, true);
  assert.equal(runs.at(-1)!.presetId, "agent-a");
  assert.equal(app.runManager.getSessionRun(a.id)!.queue[0]!.presetId, "agent-a");
  console.log("PASS · per-session preset survives switching · queue uses original selection");
  deleteButton(parallel.id).click();
  await confirmDelete();
  await wait(() => all(".session-item").length === 2 && !area().disabled, "delete idle B during A");
  assert.equal(app.store.getSession(parallel.id), null);
  root.unmount();
  Object.assign(globalThis, { EventSource: undefined });
  const beforeFailure = replayCount();
  intercept = url => url.endsWith(a.id + "/stream") ? request("/api/sessions/missing/stream") : undefined;
  root = mount();
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("404") && !area().disabled,
    "first replay fails without EventSource");
  assert.equal(replayCount(), beforeFailure + 1);
  intercept = undefined;
  assert.equal(buttons("重试续订")[0]?.disabled, false);
  buttons("重试续订")[0]!.click();
  await wait(() => replayCount() === beforeFailure + 2 && inBackground() && !area().disabled, "manual stream recovery");
  checkReplay();
  console.log("PASS · failed replay without EventSource · manual retry rejoins the same turn");
  Object.assign(globalThis, { EventSource: LocalEvents });
  const beforeMount = replayCount();
  root.unmount();
  intercept = url => url.endsWith(a.id + "/stream") ? request("/api/sessions/missing/stream") : undefined;
  root = mount();
  await wait(() => buttons("重试续订").length && !area().disabled, "replay failed with EventSource");
  events.close();
  events.onerror!();
  intercept = undefined;
  events.controller = new AbortController();
  void events.listen("/api/events");
  await wait(() => replayCount() === beforeMount + 2 && inBackground() && !area().disabled,
    "EventSource reconnect retries interrupted replay");
  checkReplay();
  console.log("PASS · switch and remount replay · one user message · no implicit cancel");

  assert.equal(all(".queue-item").length, 1);
  await type("queued survivor");
  buttons("加入队列")[0]!.click();
  await wait(() => all(".queue-item").length === 2 && !area().value, "queued survivor");
  assert.equal(runs.at(-1)!.enqueue, true);
  assert.equal(get(".session-queue-badge").textContent, "+2");
  assert.ok(get(".queue-bar").textContent!.includes("queued survivor"));
  assert.equal(app.store.listMessages(a.id).at(-1)!.content, "background");
  get(".queue-item button").click();
  await wait(() => all(".queue-item").length === 1 && get(".session-queue-badge").textContent === "+1", "remove one");
  assert.ok(!get(".queue-bar").textContent!.includes("queued drop"));
  background.resolve();
  await wait(() => document.querySelector(".msg-streaming .msg-body")?.textContent === "response queued survivor", "FIFO replay");
  assert.equal(all(".queue-bar").length, 0);
  assert.equal(all(".session-queue-badge").length, 0);
  queuedTurn.resolve();
  await wait(() => all(".msg-streaming").length === 0 && !area().disabled &&
    lastReply().querySelector(".msg-body")?.textContent === "response queued survivor", "queue drained");
  assert.equal(runs.length, startCount + 4);
  assert.equal(cancelPaths.length, previousStops);
  assertHistory(a.id);
  assert.deepEqual(app.store.listMessages(a.id).slice(-4).map(m => m.content),
    ["background", "response background", "queued survivor", "response queued survivor"]);
  console.log("PASS · +2 queue · remove one · automatic next stream · persisted order");

  // A fast queued turn can finish before React can attach its reader, even with no event feed.
  events.close();
  events.onerror!();
  await stopBeforeSave();
  await type("instant queued reply");
  buttons("加入队列")[0]!.click();
  await wait(() => all(".queue-item").length === 1, "queued without EventSource");
  const instantFinished = Promise.withResolvers<void>();
  const offInstant = app.runManager.on("run:end", () => {
    if (app.store.listMessages(a.id).at(-1)?.content === "response instant queued reply") instantFinished.resolve();
  });
  intercept = url => url === "/api/runs" ? instantFinished.promise.then(() => request(url)) : undefined;
  finishAbort.resolve();
  await wait(() => !document.querySelector(".msg-streaming") && !area().disabled &&
    lastReply().querySelector(".msg-body")?.textContent === "response instant queued reply", "instant queued reply");
  assertHistory(a.id);
  offInstant();
  intercept = undefined;
  events.controller = new AbortController();
  void events.listen("/api/events");
  console.log("PASS · fast queued turn completes before reattach without EventSource");

  // The active turn completes while an enqueue request is still in transit.
  await stopBeforeSave();
  const deliverQueueRequest = Promise.withResolvers<void>();
  let racedStatus = 0;
  intercept = (url, init) => url.endsWith("/run") ? deliverQueueRequest.promise.then(async () => {
    const response = await request(url, init);
    racedStatus = response.status;
    return response;
  }) : undefined;
  await type("race to idle");
  buttons("加入队列")[0]!.click();
  await wait(() => runs.at(-1)?.prompt === "race to idle" && runs.at(-1)?.enqueue, "enqueue request pending");
  finishAbort.resolve();
  await wait(() => !app.runManager.isRunning(a.id), "session becomes idle");
  deliverQueueRequest.resolve();
  await wait(() => !document.querySelector(".msg-streaming") && !area().disabled &&
    lastReply().querySelector(".msg-body")?.textContent === "response race to idle", "enqueue runs immediately");
  assert.equal(racedStatus, 200);
  assert.equal(all(".queue-bar").length, 0);
  assertHistory(a.id);
  intercept = undefined;
  console.log("PASS · enqueue request reaches idle session · 200 SSE consumed once");

  for (const nextDraft of ["", "unsent edit"]) {
    const responseReady = Promise.withResolvers<void>();
    const deliverResponse = Promise.withResolvers<void>();
    intercept = (url, init) => url.endsWith("/run") ? request(url, init).then(async response => {
      responseReady.resolve();
      await deliverResponse.promise;
      return response;
    }) : undefined;
    await type("  hold  ");
    get(".composer .btn-primary").click();
    await responseReady.promise;
    await wait(() => app.runManager.isRunning(a.id) && app.store.listMessages(a.id).at(-1)?.content === "hold" &&
      document.querySelector(".session-run-dot"), "POST accepted with headers withheld");
    if (nextDraft) await type(nextDraft);
    root.unmount();
    intercept = undefined;
    root = mount();
    await wait(() => document.querySelector(".msg-streaming .msg-body")?.textContent === "response hold" && !area().disabled,
      "remount while POST is pending");
    deliverResponse.resolve();
    assert.equal(area().value, nextDraft);
    assert.equal(JSON.parse(storage.get("videcy:drafts") ?? "{}")[a.id] ?? "", nextDraft);
    get(".composer .btn-danger").click();
    await wait(() => !document.querySelector(".msg-streaming") && !area().disabled &&
      lastReply().querySelector(".msg-meta-badge")?.textContent === "已中断", "delayed POST stopped");
    assert.equal(area().value, nextDraft);
  }
  console.log("PASS · accepted POST delayed across remount · sent text cleared and later edits retained");

  await type("hold");
  get(".composer .btn-primary").click();
  const holding = () => document.querySelector(".msg-streaming .msg-body")?.textContent === "response hold";
  await wait(holding, "running before delayed queue response");
  for (const nextDraft of ["", "edited during enqueue"]) {
    const queued = Promise.withResolvers<number>();
    const deliver = Promise.withResolvers<void>();
    intercept = (url, init) => url.endsWith("/run") ? request(url, init).then(async response => {
      queued.resolve(response.status);
      await deliver.promise;
      return response;
    }) : undefined;
    events.close();
    events.onerror!();
    await type("  accepted queue item  ");
    buttons("加入队列")[0]!.click();
    assert.equal(await queued.promise, 202);
    if (nextDraft) await type(nextDraft);
    root.unmount();
    intercept = undefined;
    root = mount();
    await wait(() => holding() && all(".queue-item").length === 1 && !area().disabled, "remount before 202");
    assert.equal(area().value, nextDraft);
    assert.equal(JSON.parse(storage.get("videcy:drafts") ?? "{}")[a.id] ?? "", nextDraft);
    deliver.resolve();
    get(".queue-item button").click();
    await wait(() => !all(".queue-item").length, "remove accepted item");
    assert.equal(area().value, nextDraft);
  }
  intercept = (url, init) => url.endsWith("/run") ? request(url, {
    ...init, body: JSON.stringify({ prompt: "failed", enqueue: true, backendId: "missing" }),
  }) : undefined;
  await type("  rejected queue item  ");
  buttons("加入队列")[0]!.click();
  await expectError("400");
  assert.equal(area().value, "  rejected queue item  ");
  assert.equal(all(".queue-item").length, 0);
  intercept = undefined;
  console.log("PASS · delayed 202 across remount · later edits and rejected drafts preserved");

  // Another client queues a subscription change while this view watches a different session.
  events.close();
  events.onerror!();
  row(child.id).click();
  await wait(() => document.querySelector(".branch-origin") && !area().disabled &&
    row(a.id).querySelector(".session-run-dot") && deleteButton(a.id).disabled, "A in background without events");
  const queuedBackend = await request("/api/sessions/" + a.id + "/run", {
    method: "POST", body: JSON.stringify({
      prompt: "background backend change", backendId: "local:harness", model: "queued-model", enqueue: true,
    }),
  });
  assert.equal(queuedBackend.status, 202);
  let polls = 0;
  intercept = url => {
    if (url === "/api/runs") polls++;
    return undefined;
  };
  await request("/api/sessions/" + a.id + "/cancel", { method: "POST" });
  await wait(() => !app.runManager.isRunning(a.id) &&
    app.store.getSession(a.id)?.backendId === "local:harness", "background subscription updated");
  await wait(() => polls > 0 && !row(a.id).querySelector(".session-run-dot") && !deleteButton(a.id).disabled,
    "background pulse and lock cleared without EventSource");
  const idlePolls = polls;
  await Bun.sleep(1650);
  assert.equal(polls, idlePolls);
  intercept = undefined;
  console.log("PASS · offline background completion unlocks sidebar · polling stops at idle");

  row(a.id).click();
  await wait(() => !document.querySelector(".branch-origin") && !area().disabled &&
    lastReply().querySelector(".msg-body")?.textContent?.includes("background backend change"), "return to changed A");
  assert.equal(get<HTMLSelectElement>("#model-picker #backend-select").value, "local:harness");
  assert.equal(get(".session-item.active").getAttribute("data-backend"), "local:harness");
  await send("use current model");
  assert.equal(runs.at(-1)!.backendId, "local:harness");
  assert.equal(runs.at(-1)!.model, "queued-model");
  await changeBackend(a.id, "test:b");
  events.controller = new AbortController();
  void events.listen("/api/events");
  console.log("PASS · messages refreshes queued backend and model before next send");

  const sessionCount = app.store.listSessions().length;
  const sendsBeforeCreate = runs.length;
  let createRequests = 0;
  intercept = (url, init) => {
    if (init?.method === "POST") createRequests++;
    if (url === "/api/sessions" && !init?.method) return request("/api/session-list-failed");
  };
  buttons("从这里分支").at(-1)!.click();
  await wait(() => buttons("创建分支").length, "branch panel before list failure");
  buttons("创建分支")[0]!.click();
  await expectError("session-list-failed");
  const createdBranch = app.store.listSessions()[0]!;
  assert.equal(createdBranch.branch?.parentId, a.id);
  assert.equal(all(".branch-panel").length, 0);
  assert.equal(all(".session-item").length, sessionCount + 1);
  assert.ok(row(createdBranch.id).classList.contains("active"));
  assert.ok(document.querySelector(".branch-origin"));
  assert.equal(all(".msg").length, createdBranch.branch!.inheritedCount);
  assert.equal(createRequests, 1);
  get("[data-action=new-session]").click();
  await expectError("session-list-failed");
  const createdSession = app.store.listSessions()[0]!;
  assert.equal(createdSession.branch, undefined);
  assert.equal(all(".session-item").length, sessionCount + 2);
  assert.ok(row(createdSession.id).classList.contains("active"));
  assert.equal(all(".branch-origin").length, 0);
  assert.equal(all(".msg").length, 0);
  assert.equal(createRequests, 2);
  assert.equal(runs.length, sendsBeforeCreate);
  assert.equal(app.store.listSessions().length, sessionCount + 2);
  intercept = undefined;
  console.log("PASS · branch and new session 201 retained after list failure · one POST each");

  // Never issue a real DELETE against the workspace plugin directory.
  intercept = (url, init) => {
    if (!url.startsWith("/api/plugins/file/")) return;
    return init?.method === "DELETE" ? request("/api/unknown", init) : request("/api/plugins/file/missing.ts");
  };
  get(".studio-toggle").click();
  await enterStudioDeveloper();
  await wait(() => document.querySelector(".notice-err")?.textContent?.includes("404"), "file load failure");
  assert.equal(get<HTMLTextAreaElement>(".code-editor").value, "");
  intercept = (url, init) => init?.method === "DELETE" ? request("/api/unknown", init) : undefined;
  get(".file-item").click();
  await wait(() => get<HTMLTextAreaElement>(".code-editor").value, "read plugin");
  const source = get<HTMLTextAreaElement>(".code-editor").value;
  get(".editor-actions .btn-danger").click();
  await wait(() => document.querySelector(".notice-err")?.textContent?.includes("404"), "file delete failure");
  assert.equal(get<HTMLTextAreaElement>(".code-editor").value, source);
  console.log("PASS · Plugin Studio read/delete errors · editor retained");

  root.unmount();
  const staleList = Promise.withResolvers<void>();
  let listRequests = 0;
  intercept = (url, init) => {
    if (url === "/api/sessions" && !init?.method && ++listRequests === 1) {
      return request(url).then(async res => { await staleList.promise; return res; });
    }
  };
  root = mount(true);
  await wait(() => listRequests >= 2 && all(".session-item").length === sessionCount + 2 &&
    !area().disabled, "StrictMode second bootstrap");
  deleteButton(createdSession.id).click();
  await confirmDelete();
  await wait(() => all(".session-item").length === sessionCount + 1 && !area().disabled, "delete before stale list");
  assert.equal(app.store.getSession(createdSession.id), null);
  staleList.resolve();
  await Bun.sleep(50);
  assert.deepEqual(all(".session-title").map(el => el.textContent), app.store.listSessions().map(s => s.title));
  assert.ok(row(createdBranch.id).classList.contains("active"));
  assert.equal(all(".chat-error").length, 0);
  console.log("PASS · StrictMode stale bootstrap cannot resurrect a deleted session");

  intercept = undefined;
  const traceId = createdBranch.id;
  await type("**trace**");
  get(".composer .btn-primary").click();
  const liveTrace = () => document.querySelector(".msg-streaming .trace-thinking pre")?.textContent === "step one" &&
    document.querySelector('.msg-streaming details[data-status="running"]') &&
    document.querySelector(".msg-streaming .msg-usage")?.textContent?.includes("40");
  await wait(liveTrace, "stream thinking, running tool and usage");
  assert.equal(all(".msg-user .msg-body").at(-1)?.textContent, "**trace**");
  row(a.id).click();
  await wait(() => row(a.id).classList.contains("active") && !area().disabled, "away from trace");
  assert.equal(all(".msg-streaming details").length, 0);
  const streamsBeforeTrace = streamPaths.length;
  row(traceId).click();
  await wait(() => liveTrace() && streamPaths.length > streamsBeforeTrace, "trace replay");
  assert.equal(all(".msg-streaming .trace-tool").length, 1);
  const readingPane=get(".messages");
  Object.defineProperties(readingPane,{
    scrollHeight:{value:1600,configurable:true},clientHeight:{value:400,configurable:true},
    scrollTop:{value:240,writable:true,configurable:true},
  });
  readingPane.dispatchEvent(new window.Event("scroll"));
  await wait(()=>document.querySelector("[data-action=scroll-to-bottom]"),"history scroll lock");
  traceResult.resolve();
  await wait(() => document.querySelector('.msg-streaming details[data-status="error"]'), "live tool results");
  assert.match(get('.msg-streaming details[data-status="ok"]').textContent!, /success/);
  assert.match(get(".msg-streaming .msg-usage").textContent!, /90/);
  assert.equal(readingPane.scrollTop,240,"live delta must not take over history");
  get("[data-action=scroll-to-bottom]").click();
  await wait(()=>readingPane.scrollTop===1600&&!document.querySelector("[data-action=scroll-to-bottom]"),"resume following");
  console.log("PASS · scroll lock survives live chunks and resumes on explicit request");
  traceEnd.resolve();
  await wait(() => !document.querySelector(".msg-streaming") && lastReply()?.querySelector(".msg-duration") && !area().disabled, "saved trace");
  assert.equal(lastReply().querySelectorAll("details summary").length, 3);
  assert.equal(lastReply().querySelector("details button"), null);
  assert.match(lastReply().querySelector(".msg-usage")!.textContent!, /90/);
  assert.equal(lastReply().querySelector(".trace-thinking pre")?.textContent, "step one");
  assert.match(lastReply().querySelector('[data-status="error"]')!.textContent!, /denied/);
  console.log("PASS · thinking, usage and tool states · switch and replay · persisted trace");
  const rich = lastReply().querySelector(".msg-body")!;
  assert.equal(rich.querySelector("h1")?.textContent, "Title");
  assert.equal(rich.querySelector("ul li strong")?.textContent, "bold");
  assert.equal(rich.querySelector("pre code .diff-hunk")?.textContent, "@@ change");
  assert.equal(rich.querySelector(".diff-add")?.textContent, "+new");
  assert.equal(rich.querySelector(".diff-del")?.textContent, "-old");
  assert.equal(rich.querySelector("script, a"), null);
  assert.match(rich.textContent!, /<script>bad/);
  console.log("PASS · user literal · semantic Markdown and Diff · inert XSS payload");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {configurable:true, value:{writeText:async (text:string)=>{copied=text;}}});
  rich.querySelector<HTMLButtonElement>(".code-block button")!.click();
  await wait(() => copied === "@@ change\n-old\n+new", "copy raw diff");
  Reflect.deleteProperty(navigator, "clipboard");
  assert.equal(inspections, 0);
  assert.equal(document.querySelector(".inspector-panel"), null);
  assert.equal(document.querySelector(".sidebar .inspector-toggle"), null);
  const toggle = () => get(".topbar .inspector-toggle").click();
  toggle();
  await wait(() => document.querySelector(".inspector-anchor")?.textContent?.includes("50 / 100"), "context anchor");
  assert.match(get(".inspector-session").textContent!, /输入 90/);
  assert.match(get(".inspector-session").textContent!, /输出 8/);
  const traceWidget = all(".inspector-panel .widget-card").find(c => c.textContent?.includes("Trace widget"))!;
  assert.equal(traceWidget.querySelector("strong")!.textContent, "verified");
  assert.match(traceWidget.textContent!, /Offline/);
  const statsRow = () => document.querySelector('.inspector-stats [data-backend="test:b"]');
  const replies = app.store.getUsageStats().byBackend.find(b=>b.backendId==="test:b")!.replies;
  assert.match(statsRow()!.textContent!, new RegExp(replies+" 条回复"));
  await send("stats refresh");
  await wait(() => statsRow()?.textContent?.includes((replies+1)+" 条回复"), "stats refresh after reply");
  await changeBackend(traceId,"cli:codex");
  await wait(() => all('.inspector-list [data-included="true"]').length === 10, "CLI cutoff");
  assert.equal(all('.inspector-list [data-included="false"]').length,app.store.listMessages(traceId).length-10);
  await changeBackend(traceId,"test:b");
  await wait(() => all('.inspector-list [data-included="true"]').length === app.store.listMessages(traceId).length, "full context restored");
  console.log("PASS · copy Diff · lazy Inspector · distinct pressure, usage and live stats · widget · cutoff");
  const staleContext = Promise.withResolvers<void>();
  let contextDelayed = false;
  intercept = url => url.endsWith(a.id+"/context") ? request(url).then(async res => {
    contextDelayed=true; await staleContext.promise; return res;
  }) : undefined;
  row(a.id).click();
  await wait(() => contextDelayed && !area().disabled, "delay previous session context");
  row(traceId).click();
  await wait(() => document.querySelector(".inspector-anchor")?.textContent?.includes("50 / 100") && !area().disabled, "newer inspection");
  staleContext.resolve();
  await Bun.sleep(40);
  assert.match(get(".inspector-session").textContent!, /输入 90/);

  // Track both a FIFO handoff and the final idle transition using only /api/runs polling.
  intercept = undefined;
  const startStatsRun = (prompt: string) => request("/api/sessions/" + a.id + "/run", {
    method: "POST", body: JSON.stringify({prompt, backendId:"test:b", enqueue:true}),
  });
  const firstStatsStream = await startStatsRun("stats first");
  assert.equal(firstStatsStream.status, 200);
  assert.equal((await startStatsRun("stats second")).status, 202);
  await wait(() => document.querySelector(".session-queue-badge"), "background queue visible");
  events.close();
  events.onerror!();
  const statsBeforePoll = inspections;
  firstStatsTurn.resolve();
  await firstStatsStream.text();
  await wait(() => !document.querySelector(".session-queue-badge") && document.querySelector(".session-run-dot"),
    "poll detects new run id");
  await wait(() => statsRow()?.textContent?.includes((replies+2)+" 条回复"), "offline FIFO stats refresh");
  assert.ok(inspections > statsBeforePoll);
  secondStatsTurn.resolve();
  await wait(() => !document.querySelector(".session-run-dot"), "poll detects background idle");
  await wait(() => statsRow()?.textContent?.includes((replies+3)+" 条回复"), "offline idle stats refresh");
  assert.match(get(".inspector-session").textContent!, /输入 90/);
  assert.equal(app.store.getUsageStats().byBackend.find(b=>b.backendId==="test:b")!.replies, replies+3);
  console.log("PASS · offline Inspector refreshes background FIFO handoff and idle stats");
  toggle();
  await wait(() => !document.querySelector(".inspector-panel"), "close Inspector");
  events.controller = new AbortController();
  void events.listen("/api/events");
  intercept = url => url === "/api/stats" ? request("/api/stats-unavailable") : undefined;
  toggle();
  await wait(() => document.querySelector(".inspector-error")?.textContent?.includes("404"), "isolated Inspector error");
  assert.equal(document.querySelector(".chat-error"), null);
  assert.equal(area().disabled, false);
  toggle();
  intercept = undefined;
  await wait(() => !document.querySelector(".inspector-panel"), "close failed Inspector");
  const closedRequests = inspections;
  console.log("PASS · stale inspection ignored · stats failure isolated · chat preserved");
  const countBeforeUnload = runs.length;
  const patchesBeforeUnload = patches;
  assert.equal(app.store.getSession(createdBranch.id)!.backendId, "test:b");
  await type("draft during unload");
  await app.kernel.unmountPlugin("verify:provider");
  const oldBackend = '#backend-select option[value="test:b"]';
  await wait(() => document.querySelector<HTMLOptionElement>(oldBackend)?.disabled, "unmounted backend option");
  assert.equal(get(oldBackend).textContent, "✗ test:b (已卸载)");
  assert.equal(get<HTMLSelectElement>("#model-picker #backend-select").value, "test:b");
  assert.equal(patches, patchesBeforeUnload);
  assert.ok(get<HTMLButtonElement>(".composer .btn-primary").disabled);
  assert.equal(area().value, "draft during unload");
  assert.equal(runs.length, countBeforeUnload);
  await changeBackend(createdBranch.id, "local:harness");
  assert.equal(document.querySelector(oldBackend), null);
  assert.ok(!get<HTMLButtonElement>(".composer .btn-primary").disabled);
  await send("draft during unload");
  assert.equal(runs.at(-1)!.backendId, "local:harness");
  assert.equal(runs.length, countBeforeUnload + 1);
  assert.equal(inspections, closedRequests);
  console.log("PASS · unloaded backend shown and blocked until explicit subscription change");

  root.unmount();
  const legacy = app.store.createSession({title:"Legacy traces", backendId:"local:harness", cwd:process.cwd()});
  app.store.appendMessage({sessionId:legacy.id, role:"assistant", content:"intact body",
    meta:{thinking:{text:"bad"}, toolCalls:{}, durationMs:{}, usage:{inputTokens:{}, outputTokens:8}}});
  const validTool = {id:"good", name:"read", input:{file:"ok"}, output:"kept", status:"ok"};
  app.store.appendMessage({sessionId:legacy.id, role:"assistant", content:"mixed tools",
    meta:{thinking:"kept reasoning", toolCalls:[
      null, "invalid", 9, [], {}, {...validTool, id:{}}, {...validTool, name:{}},
      {...validTool, output:{}}, {...validTool, status:"invalid"}, validTool,
    ]}});
  root = mount();
  await wait(() => all(".msg-assistant").length === 2 && !area().disabled, "legacy traces load");
  assert.deepEqual(all(".msg-body").map(el=>el.textContent), ["intact body","mixed tools"]);
  assert.equal(all(".msg-assistant")[0]!.querySelector("details, .msg-duration"), null);
  assert.equal(get(".msg-usage").textContent?.trim(), "输出 8 Token");
  assert.equal(get(".trace-thinking pre").textContent, "kept reasoning");
  assert.equal(all(".trace-tool").length, 1);
  assert.equal(get(".trace-tool pre:last-child").textContent, "kept");
  assert.equal(document.querySelector(".chat-error"), null);
  console.log("PASS · malformed legacy traces ignored · valid tools, usage and bodies retained");

  const sessionRow = `.session-item[data-session-id="${legacy.id}"]`;
  const action = (name: string) => get<HTMLButtonElement>(sessionRow + ` [data-action="${name}"]`);
  get("[data-action=search]").click();
  await wait(()=>document.querySelector(".session-search"),"expand filters");
  const filterTab = (name: string) => get<HTMLButtonElement>(`.session-filter-tab[data-filter="${name}"]`);
  async function input(selector: string, value: string) {
    const field = get<HTMLInputElement>(selector);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new window.Event("input", {bubbles:true}));
    await Bun.sleep(15);
  }
  function press(selector: string, key: string, modifiers: Partial<KeyboardEvent> = {}) {
    const event = new window.Event("keydown", {bubbles:true, cancelable:true});
    Object.assign(event,{key,...modifiers});
    get(selector).dispatchEvent(event);
    return event;
  }
  async function editRow(name: string, value: string, key = "Enter") {
    action(name).click();
    const field = sessionRow + " input";
    await wait(() => document.querySelector(field), "open " + name);
    await input(field,value);
    press(field,key);
    await wait(() => !document.querySelector(field) && !action(name).disabled, "close " + name);
  }
  assert.deepEqual(all(sessionRow+" .session-actions button").map(b=>b.getAttribute("data-action")),
    ["favorite","pin","rename","group","archive","delete"]);
  await editRow("rename","discard","Escape");
  assert.equal(app.store.getSession(legacy.id)?.title,"Legacy traces");
  await editRow("rename","Studio_75%");
  await editRow("group"," Team 甲 ");
  assert.equal(get(sessionRow+" .session-title").textContent,"Studio_75%");
  assert.equal(get(sessionRow).getAttribute("data-backend"),"local:harness");
  assert.equal(get(sessionRow).getAttribute("data-group"),"Team 甲");
  choose(".session-group-filter","Team 甲");
  await wait(() => all(".session-item").length === 1, "exact group");
  // Domino cannot match an empty value attribute with [value=""].
  const allGroups = get<HTMLOptionElement>(".session-group-filter option");
  assert.equal(allGroups.getAttribute("value"),"");
  allGroups.selected = true;
  get(".session-group-filter").dispatchEvent(new window.Event("change",{bubbles:true}));
  await wait(() => all(".session-item").length > 1, "all groups");
  await editRow("group","");
  assert.equal(app.store.getSession(legacy.id)?.groupName,undefined);
  assert.equal(get(sessionRow).getAttribute("data-group"),null);
  console.log("PASS · rename and Escape · set, filter and clear group · row DOM contract");

  const beforeSearch = app.store.listSessions({archived:"all"}).length;
  await input(".session-search","no-matching-session");
  await wait(() => !document.querySelector(".session-item") && area().disabled, "empty search");
  assert.equal(app.store.listSessions({archived:"all"}).length,beforeSearch);
  const staleSearch = Promise.withResolvers<void>();
  let staleStarted = false;
  intercept = url => {
    if (url !== "/api/sessions?q=older") return;
    staleStarted = true;
    return staleSearch.promise.then(() => request(url));
  };
  await input(".session-search","older");
  await wait(() => staleStarted, "pending search");
  await input(".session-search","studio_75%");
  await wait(() => all(".session-item").length === 1 && document.querySelector(sessionRow+".active") && !area().disabled, "search selects match");
  staleSearch.resolve();
  intercept = undefined;
  await Bun.sleep(30);
  assert.equal(get(sessionRow + ".active .session-title").textContent, "Studio_75%");
  action("archive").click();
  await wait(() => !document.querySelector(sessionRow) && !filterTab("archived").disabled, "archive");
  assert.ok(app.store.getSession(legacy.id)?.archivedAt);
  filterTab("archived").click();
  await wait(() => document.querySelector(sessionRow+".active") && !area().disabled, "archived results");
  action("archive").click();
  await wait(() => !document.querySelector(sessionRow) && !filterTab("active").disabled, "restore");
  assert.equal(app.store.getSession(legacy.id)?.archivedAt,undefined);
  filterTab("active").click();
  await wait(() => document.querySelector(sessionRow+".active") && !area().disabled, "back to active");
  console.log("PASS · empty search creates nothing · literal search · archive and restore");

  const workspaceButton = () => get<HTMLButtonElement>("[data-composer-action=select-cwd]");
  assert.equal(workspaceButton().title,process.cwd());
  workspaceButton().click();
  await wait(() => document.querySelector(".workspace-cwd-input"), "open cwd");
  await input(".workspace-cwd-input","cancelled");
  buttons("取消编辑")[0]!.click();
  await wait(() => !document.querySelector(".workspace-cwd-input"), "cancel cwd");
  workspaceButton().click();
  await wait(() => document.querySelector(".workspace-cwd-input"), "one click reopens cancelled cwd");
  assert.equal(get<HTMLInputElement>(".workspace-cwd-input").value, process.cwd());
  await input(".workspace-cwd-input","package.json");
  buttons("保存目录")[0]!.click();
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("400") && !area().disabled, "file rejected");
  assert.equal(get<HTMLInputElement>(".workspace-cwd-input").value,"package.json");
  assert.equal(app.store.getSession(legacy.id)?.cwd,process.cwd());
  events.close();
  events.onerror!();
  const blocked = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({name:"verify:cwd-lock", setup(ctx) {
    ctx.onBeforeRun(async () => { await blocked.promise; });
  }});
  const otherRun = await request("/api/sessions/" + legacy.id + "/run", {
    method:"POST",body:JSON.stringify({prompt:"another client",backendId:"local:harness"}),
  });
  assert.equal(otherRun.status,200);
  try {
    await input(".workspace-cwd-input","./src");
    buttons("保存目录")[0]!.click();
    await wait(() => document.querySelector(".chat-error")?.textContent?.includes("409") && !area().disabled, "cwd conflict");
    assert.equal(get<HTMLInputElement>(".workspace-cwd-input").value,"./src");
    assert.equal(app.store.getSession(legacy.id)?.cwd,process.cwd());
  } finally {
    blocked.resolve();
    await otherRun.text();
    await app.kernel.unmountPlugin("verify:cwd-lock");
    events.controller = new AbortController();
    void events.listen("/api/events");
  }
  await input(".workspace-cwd-input"," ./tests ");
  buttons("保存目录")[0]!.click();
  await wait(() => workspaceButton().title === resolve("tests") && !workspaceButton().disabled, "switch cwd");
  assert.equal(document.querySelector(".workspace-cwd-input"),null);
  assert.equal(document.querySelector(".chat-error"),null);
  assert.equal(app.store.getSession(legacy.id)?.cwd,resolve("tests"));
  workspaceButton().click();
  await wait(() => document.querySelector(".workspace-cwd-input"), "one click reopens saved cwd");
  assert.equal(get<HTMLInputElement>(".workspace-cwd-input").value, resolve("tests"));
  buttons("取消编辑")[0]!.click();
  await wait(() => !document.querySelector(".workspace-cwd-input"), "close saved cwd");
  console.log("PASS · one click reopens cwd after cancellation and successful save");
  await type("workspace lock");
  get(".composer .btn-primary").click();
  await wait(() => document.querySelector(".msg-streaming"), "running in workspace");
  assert.ok(action("archive").disabled && action("delete").disabled && workspaceButton().disabled);
  await wait(() => !action("archive").disabled && !workspaceButton().disabled, "release workspace lock");
  assert.ok(lastReply().textContent?.includes(resolve("tests")));
  console.log("PASS · cwd 400/409 retain input · next turn uses new directory · running locks workspace/archive/delete");

  await editRow("group","New group");
  action("archive").click();
  await wait(() => !document.querySelector(sessionRow) && !filterTab("archived").disabled,"hide before New");
  filterTab("archived").click();
  await wait(() => document.querySelector(sessionRow+".active") && !area().disabled,"show before New");
  choose(".session-group-filter","New group");
  await Bun.sleep(15);
  get("[data-action=new-session]").click();
  await wait(() => get<HTMLInputElement>(".session-search").value === "" && !area().disabled &&
    document.querySelector(".session-item.active .session-title")?.textContent === "New Session", "New resets filters");
  assert.equal(get<HTMLSelectElement>(".session-group-filter").value,"");
  assert.equal(filterTab("active").getAttribute("aria-pressed"),"true");
  assert.equal(all(".session-item").length,app.store.listSessions().length);
  console.log("PASS · New resets keyword, group and archive filters and selects the new session");

  const freshId = get(".session-item.active").getAttribute("data-session-id")!;
  const freshRow = `.session-item[data-session-id="${freshId}"]`;
  const archiveFresh = () => get<HTMLButtonElement>(freshRow+' [data-action="archive"]').click();
  const failList = (url:string,init?:RequestInit) =>
    !init?.method && url.split("?")[0] === "/api/sessions" ? request("/api/list-failed") : undefined;
  intercept = failList;
  archiveFresh();
  await expectError("list-failed");
  assert.ok(app.store.getSession(freshId)?.archivedAt);
  assert.equal(document.querySelector(freshRow),null);
  assert.equal(get(".session-item.active").getAttribute("data-session-id"),app.store.listSessions()[0]!.id);
  intercept = undefined;
  filterTab("archived").click();
  await wait(() => document.querySelector(freshRow+".active") && !area().disabled,"archived new thread");
  intercept = failList;
  archiveFresh();
  await expectError("list-failed");
  assert.equal(app.store.getSession(freshId)?.archivedAt,undefined);
  assert.equal(document.querySelector(freshRow),null);
  assert.ok(document.querySelector(sessionRow+".active"));
  intercept = undefined;
  console.log("PASS · archive and restore retain correct membership and selection after list refresh failure");

  root.unmount();
  const origin = app.store.createSession({title:"Origin R4",cwd:process.cwd(),backendId:"local:harness"});
  const point = app.store.appendMessage({sessionId:origin.id,role:"assistant",content:"seed"});
  const fork = app.store.branchSession(origin.id,point.id,"local:harness");
  if (typeof fork === "string") throw new Error(fork);
  app.store.updateSession(fork.id,{title:"Filtered fork"});
  app.store.appendMessage({sessionId:fork.id,role:"assistant",content:"return this"});
  const originRow = `.session-item[data-session-id="${origin.id}"]`;
  const forkRow = `.session-item[data-session-id="${fork.id}"]`;
  root = mount();
  await wait(() => document.querySelector(forkRow+".active") && buttons("带回原会话").length && !area().disabled,"select fork");
  get("[data-action=search]").click();
  await wait(()=>document.querySelector(".session-search"),"expand filters");
  await input(".session-search","Filtered fork");
  await wait(() => !document.querySelector(originRow) && buttons("回到原会话")[0]?.disabled === false,"filtered parent reachable");
  assert.ok(get(".branch-origin").textContent?.includes("Origin R4"));
  assert.equal(buttons("带回原会话")[0]!.disabled,false);
  buttons("回到原会话")[0]!.click();
  await wait(() => document.querySelector(originRow+".active") && !area().disabled,"return to filtered parent");
  assert.equal(get<HTMLInputElement>(".session-search").value,"");
  get(forkRow).click();
  await wait(() => document.querySelector(forkRow+".active") && !area().disabled,"fork again");
  get(originRow+' [data-action="archive"]').click();
  await wait(() => !document.querySelector(originRow) && buttons("带回原会话")[0]?.disabled === false,"archived parent reachable");
  assert.ok(get(".branch-origin").textContent?.includes("Origin R4"));
  buttons("带回原会话")[0]!.click();
  await wait(() => document.querySelector(originRow+".active") && area().value.includes("> return this") && !area().disabled,"quote into archive");
  assert.equal(filterTab("archived").getAttribute("aria-pressed"),"true");
  assert.equal(document.querySelector(forkRow),null);
  console.log("PASS · filtered and archived parents stay reachable · return resets filters · quote opens archived draft");

  assert.ok(all(".session-group-filter option").some(o => o.textContent === "New group"));
  intercept = failList;
  get("[data-action=new-session]").click();
  await expectError("list-failed");
  intercept = undefined;
  assert.equal(filterTab("active").getAttribute("aria-pressed"), "true");
  assert.deepEqual(all(".session-item").map(row => row.getAttribute("data-session-id")), [app.store.listSessions()[0]!.id]);
  assert.equal(get(".session-item.active .session-title").textContent, "New Session");
  assert.deepEqual(all(".session-group-filter option").map(o => o.textContent), ["全部分组"]);
  console.log("PASS · New from archive clears incompatible rows and groups even when refresh fails");

  root.unmount();
  const paletteGate = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({name:"verify:palette", setup(ctx) {
    ctx.registerPreset({id:"only-local",name:"agent-local",instructions:"local",backendId:"local:harness"});
    ctx.registerPreset({id:"only-cli",name:"CLI agent",instructions:"cli",backendId:"cli:codex"});
    ctx.onBeforeRun(async ({request}) => {
      if (request.prompt === "palette lock") await paletteGate.promise;
    });
  }});
  const paletteSource = app.store.createSession({title:"导出 Bravo",groupName:"Studio",cwd:process.cwd(),backendId:"local:harness"});
  app.store.appendMessage({sessionId:paletteSource.id,role:"assistant",content:"**portable**",meta:{thinking:"trace sample"}});
  root = mount(true);
  const sourceRow = `.session-item[data-session-id="${paletteSource.id}"]`;
  await wait(() => document.querySelector(sourceRow+".active") && !area().disabled && all("#preset-select option").length > 2,
    "palette fixture");
  const paletteRuns = runs.length;
  const exportButton = () => get<HTMLButtonElement>('#more-tabs [data-action="export-md"]');
  const trigger = "#more-tabs .command-palette-trigger";
  const search = ".command-palette-input";
  const dialog = '.command-palette[role="dialog"][aria-modal="true"]';
  const item = (id:string) => get<HTMLButtonElement>(`.command-palette-item[data-item-id="${id}"]`);
  const selected = () => get('.command-palette-item[role="option"][data-active="true"][aria-selected="true"]');
  async function openPalette() {
    get(trigger).click();
    await wait(() => document.querySelector(dialog), "open palette");
    assertNoCurtain(".command-palette button");
    assert.equal(get<HTMLInputElement>(search).value,"");
    assert.equal(selected(),all(".command-palette-item")[0]);
  }
  async function closedPalette() {
    await wait(() => !document.querySelector(dialog), "close palette");
    assert.equal(get(trigger).getAttribute("aria-expanded"),"false");
  }
  async function pick(id:string) {
    await openPalette();
    item(id).click();
    await closedPalette();
  }

  const downloads: Array<{url:string; filename:string; blob:Blob}> = [];
  const captureDownload = (event:MouseEvent) => {
    const link = event.target as HTMLElement;
    if (!link.matches("a[download]")) return;
    event.preventDefault();
    const url = link.getAttribute("href")!;
    downloads.push({url,filename:link.getAttribute("download")!,blob:resolveObjectURL(url)!});
  };
  document.addEventListener("click",captureDownload);
  const exportCalls: string[] = [];
  const pendingExport = Promise.withResolvers<void>();
  const exportPath = "/api/sessions/"+paletteSource.id+"/export";
  intercept = (url,init) => {
    if (!url.endsWith("/export")) return;
    exportCalls.push((init?.method ?? "GET")+" "+url);
    return pendingExport.promise.then(() => request(url,init));
  };
  assert.equal(workspaceButton().textContent?.trim(),process.cwd().split("/").pop());
  exportButton().click();
  await wait(() => exportButton().disabled, "pending export");
  await openPalette();
  assert.equal(item("action:export").disabled,true);
  press(search,"Escape");
  await closedPalette();
  pendingExport.resolve();
  await wait(() => downloads.length === 1 && !resolveObjectURL(downloads[0]!.url) && !exportButton().disabled,"download cleanup");
  assert.deepEqual(exportCalls,["GET "+exportPath]);
  const download = downloads[0]!;
  assert.equal(download.filename,"导出 Bravo-"+paletteSource.id.slice(0,8)+".md");
  assert.equal(download.blob.type,"text/markdown; charset=utf-8");
  assert.equal(await download.blob.text(),await (await request(exportPath)).text());
  assert.match(await download.blob.text(),/trace sample[\s\S]*\*\*portable\*\*/);
  assert.equal(document.querySelector("a[download]"),null);
  await pick("action:export");
  await wait(() => downloads.length === 2 && !resolveObjectURL(downloads[1]!.url),"palette download");
  assert.deepEqual(exportCalls,["GET "+exportPath,"GET "+exportPath]);
  intercept = url => url === exportPath ? Promise.resolve(Response.json({error:"export failed"},{status:500})) : undefined;
  exportButton().click();
  await expectError("export failed (500)");
  assert.equal(exportButton().disabled,false);
  assert.equal(downloads.length,2);
  assert.equal(runs.length,paletteRuns);
  document.removeEventListener("click",captureDownload);
  intercept = undefined;
  console.log("PASS · real Markdown GET, Blob, attachment click, revoke, busy state and 500 recovery · zero runs");

  assert.equal(all(".studio-toggle").length,1);
  assert.equal(get(".studio-toggle").getAttribute("aria-pressed"),"false");
  assert.equal(get(trigger).getAttribute("aria-haspopup"),"dialog");
  const ctrl = {ctrlKey:true};
  const cmd = {metaKey:true};
  for (const modifier of [ctrl,cmd]) {
    assert.ok(press(trigger,"K",modifier).defaultPrevented);
    await wait(() => document.querySelector(dialog),"toggle on");
    assert.equal(get(trigger).getAttribute("aria-expanded"),"true");
    assert.ok(press(search,"k",modifier).defaultPrevented);
    await closedPalette();
  }
  assert.ok(press(trigger,"k",{...ctrl,shiftKey:true}).defaultPrevented);
  await wait(()=>document.querySelector(".board-modal"),"Shift+K targets Board");
  assertNoCurtain(".board-modal button");
  assert.equal(document.querySelector(dialog),null);
  press(".board-modal","Escape");
  await wait(()=>!document.querySelector(".board-modal"),"close Board");
  for (const modifier of [{...ctrl,isComposing:true},{...cmd,altKey:true},{...ctrl,shiftKey:true,altKey:true}]) {
    assert.equal(press(trigger,"k",modifier).defaultPrevented,false);
  }
  get(sourceRow+' [data-action="rename"]').click();
  const rename = sourceRow+" .session-edit-input";
  await wait(() => document.querySelector(rename),"rename before palette");
  await input(rename,"pending rename");
  press(rename,"k",ctrl);
  await wait(() => document.querySelector(dialog),"open over inline edit");
  press(search,"Escape",{isComposing:true});
  await Bun.sleep(15);
  assert.ok(document.querySelector(dialog));
  assert.ok(press(rename,"Escape").defaultPrevented);
  await closedPalette();
  assert.equal(get<HTMLInputElement>(rename).value,"pending rename");
  assert.equal(press(rename,"Escape").defaultPrevented,false);
  await wait(() => !document.querySelector(rename),"normal edit cancellation");
  assert.equal(app.store.getSession(paletteSource.id)?.title,"导出 Bravo");
  console.log("PASS · Ctrl/Cmd+K · ignore IME and extra modifiers · Escape closes only the top layer");

  await openPalette();
  const options = all(".command-palette-item");
  assert.equal(all(".command-palette-group").length,5);
  get(".command-palette-search svg");
  get(".command-palette-hints kbd");
  press(search,"End");
  await wait(() => selected() === options.at(-1),"End selects last");
  press(search,"Home");
  await wait(() => selected() === options[0],"Home selects first");
  press(search,"n",ctrl);
  await wait(() => selected() === options[1],"Ctrl+N");
  press(search,"p",ctrl);
  await wait(() => selected() === options[0],"Ctrl+P");
  press(search,"ArrowUp");
  await wait(() => selected() === options.at(-1),"wrap to last");
  press(search,"ArrowDown");
  await wait(() => selected() === options[0],"wrap to first");
  press(search,"ArrowDown");
  await wait(() => selected() === options[1],"move down");
  await input(search,"  bRaVo ");
  assert.equal(all(".command-palette-group").length,1);
  assert.equal(selected(),item("session:"+paletteSource.id));
  assert.match(selected().textContent!,/导出 Bravo.*local:harness.*Studio/);
  await input(search,"no-such-optionzzz");
  assert.equal(all(".command-palette-group").length,0);
  press(search,"ArrowDown");
  press(search,"Enter");
  await Bun.sleep(15);
  get(dialog).click();
  await Bun.sleep(15);
  get(".command-palette-backdrop").click();
  await closedPalette();
  await pick("action:plugins");
  assert.ok(document.querySelector(".plugins-pane .plugin-detail"));
  await pick("action:chat");
  assert.ok(document.querySelector(".workbench"));
  await pick("action:inspector");
  await wait(() => document.querySelector(".inspector-panel"),"Inspector action");
  press(trigger,"I",{...ctrl,shiftKey:true});
  await wait(() => !document.querySelector(".inspector-panel"),"Ctrl+Shift+I");
  await pick("action:plugins");
  assert.ok(press(trigger,"i",{...cmd,shiftKey:true}).defaultPrevented);
  await wait(() => document.querySelector(".workbench .inspector-panel"),"Cmd+Shift+I from Studio");
  await pick("action:inspector");
  assert.equal(document.querySelector(".inspector-panel"),null);
  console.log("PASS · palette filter, reset, arrows, empty results, backdrop · tabs and Inspector shortcuts");

  const commandCalls: string[] = [];
  const pendingCommand = Promise.withResolvers<void>();
  intercept = (url,init) => {
    if (!url.startsWith("/api/commands/")) return;
    commandCalls.push(init?.method+" "+url);
    return pendingCommand.promise.then(() => request(url,init));
  };
  await openPalette();
  await input(search,"/HeLp");
  assert.equal(selected(),item("command:help"));
  press(search,"Enter",{isComposing:true});
  await Bun.sleep(15);
  assert.equal(commandCalls.length,0);
  press(search,"Enter");
  await closedPalette();
  await openPalette();
  assert.ok(item("command:help").disabled);
  pendingCommand.resolve();
  await wait(() => document.querySelector(".command-output-bar")?.textContent?.includes("Mounted Slash Commands") &&
    !item("command:help").disabled,"real help command");
  item("command:plugins").click();
  await closedPalette();
  await wait(() => document.querySelector(".command-output-bar")?.textContent?.includes("Mounted Plugins"),"click plugins command");
  assert.deepEqual(commandCalls,["POST /api/commands/help","POST /api/commands/plugins"]);
  intercept = undefined;
  assert.equal(runs.length,paletteRuns);
  console.log("PASS · Enter and click dispatch real slash commands, pending lock and rendered output · zero runs");

  const palettePatches = patches;
  await pick("backend:local:harness");
  await openPalette();
  assert.equal(document.querySelector('[data-item-id="preset:only-cli"]'),null);
  item("preset:only-local").click();
  await closedPalette();
  assert.equal(preset(),"only-local");
  await pick("preset:");
  assert.equal(preset(),"");
  assert.equal(patches,palettePatches);
  await pick("backend:cli:codex");
  await wait(() => app.store.getSession(paletteSource.id)?.backendId === "cli:codex" && !area().disabled,"palette PATCH");
  await openPalette();
  assert.equal(document.querySelector('[data-item-id="preset:only-local"]'),null);
  item("preset:only-cli").click();
  await closedPalette();
  assert.equal(preset(),"only-cli");
  assert.equal(patches,palettePatches+1);
  await pick("backend:local:harness");
  await wait(() => preset() === "" && !area().disabled && app.store.getSession(paletteSource.id)?.backendId === "local:harness",
    "restore local and drop incompatible preset");
  assert.equal(patches,palettePatches+2);
  await pick("preset:only-local");
  const beforeNew = app.store.listSessions().length;
  await pick("action:new");
  await wait(() => app.store.listSessions().length === beforeNew+1 && !area().disabled,"new from palette");
  const targetId = get(".session-item.active").getAttribute("data-session-id")!;
  assert.notEqual(targetId,paletteSource.id);
  await pick("session:"+paletteSource.id);
  await wait(() => document.querySelector(sourceRow+".active") && !area().disabled,"jump to source");
  assert.equal(preset(),"only-local");
  console.log("PASS · new and jump · backend PATCH only on change · compatible presets and clear never PATCH");

  const lateExport = Promise.withResolvers<Response>();
  intercept = url => url === exportPath ? lateExport.promise : url === "/api/commands/help"
    ? Promise.resolve(Response.json({error:"current command failed"},{status:500})) : undefined;
  exportButton().click();
  await wait(() => exportButton().disabled, "export pending before switching sessions");
  await pick("session:"+targetId);
  await wait(() => get(".session-item.active").getAttribute("data-session-id") === targetId && !area().disabled,"switch during export");
  await pick("command:help");
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("current command failed"),"current error");
  lateExport.resolve(Response.json({error:"previous export failed"},{status:500}));
  await wait(() => !exportButton().disabled,"release export lock after stale failure");
  assert.match(get(".chat-error").textContent!,/current command failed \(500\)/);
  intercept = undefined;
  await pick("session:"+paletteSource.id);
  await wait(() => document.querySelector(sourceRow+".active") && !area().disabled,"return after stale export");
  console.log("PASS · late export failure preserves the other session's error and releases the export lock");

  for (const {roundTrip, newerError} of [
    {roundTrip:true,newerError:true}, {roundTrip:true,newerError:false}, {roundTrip:false,newerError:true},
  ]) {
    const scenario = (roundTrip ? "A → B → A" : "A") + (newerError ? " with new error" : " without error");
    const pending = Promise.withResolvers<Response>();
    intercept = url => url === exportPath ? pending.promise : url === "/api/commands/help"
      ? Promise.resolve(Response.json({error:"newer error"},{status:500})) : undefined;
    exportButton().click();
    await wait(() => exportButton().disabled, "pending export: "+scenario);
    if (roundTrip) {
      await pick("session:"+targetId);
      await wait(() => get(".session-item.active").getAttribute("data-session-id") === targetId && !area().disabled,"switch to B");
      await pick("session:"+paletteSource.id);
      await wait(() => document.querySelector(sourceRow+".active") && !area().disabled,"switch back to A");
    }
    if (newerError) {
      await pick("command:help");
      await wait(() => document.querySelector(".chat-error")?.textContent?.includes("newer error"),"newer error in A");
    }
    const before = document.querySelector(".chat-error")?.textContent;
    if (!newerError) assert.equal(before,undefined);
    pending.resolve(Response.json({error:"stale export"},{status:500}));
    await wait(() => !exportButton().disabled,"export lock released: "+scenario);
    assert.equal(document.querySelector(".chat-error")?.textContent,before,scenario);
    intercept = undefined;
  }
  await expectError("newer error");
  console.log("PASS · export failures expire on A → B → A and on newer errors in A");

  const lockedRun = await request("/api/sessions/"+paletteSource.id+"/run",{
    method:"POST",body:JSON.stringify({prompt:"palette lock",backendId:"local:harness"}),
  });
  try {
    assert.equal(lockedRun.status,200);
    await wait(() => workspaceButton().disabled && document.querySelector(sourceRow+" .session-run-dot"),"active run locks cwd");
    assert.equal(exportButton().disabled,false);
    await openPalette();
    assert.equal(item("action:export").disabled,false);
    assert.match(item("session:"+paletteSource.id).textContent!,/运行中/);
    for (const [query,id] of [["cli:codex","backend:cli:codex"],["清除预设","preset:"],["agent-a","preset:agent-a"]] as const) {
      await input(search,query);
      assert.equal(selected(),item(id));
      assert.ok(item(id).disabled);
      assert.match(selected().textContent!,/运行中不可切换/);
      press(search,"Enter");
      item(id).click();
      await Bun.sleep(15);
      assert.ok(document.querySelector(dialog));
      assert.equal(preset(),"only-local");
      assert.equal(patches,palettePatches+2);
    }
    await input(search,"");
    item("session:"+targetId).click();
    await closedPalette();
    await wait(() => get(".session-item.active").getAttribute("data-session-id") === targetId && !workspaceButton().disabled,
      "jump away from running session");
    assert.ok(app.runManager.isRunning(paletteSource.id));
    assert.equal(runs.length,paletteRuns);
  } finally {
    paletteGate.resolve();
    await lockedRun.text();
  }
  console.log("PASS · live running badge · no Enter/click bypass of backend and preset locks · jump without cancelling");

  await openPalette();
  await input(search,"agent-");
  await wait(() => all(".command-palette-item").length === 3,"live preset entries");
  press(search,"ArrowUp");
  await wait(() => selected() === item("preset:only-local"),"select last agent");
  await app.kernel.unmountPlugin("verify:session-presets");
  await wait(() => all(".command-palette-item").length === 1,"live preset removal");
  assert.equal(selected(),item("preset:only-local"));
  press(search,"Escape");
  await closedPalette();
  console.log("PASS · palette clamps selection as live plugin removal shrinks the filtered list");

  const tableProvider = await app.kernel.mountPlugin({
    name: "verify:table",
    setup(ctx) {
      ctx.registerBackend({
        id: "test:b", name: "Offline B", kind: "local", description: "Markdown table",
        available: () => true,
        async run(_, emit) {
          emit({type: "text_delta", text: [
            "| 默认 | 左 | 中 | 右 |", "| --- | :--- | :---: | ---: |",
            "| a \\| b | `a | b` | [安全](https://example.org/) | 42 |",
            "| 短行 | 空 |",
            "| <script>alert(1)</script> | [危险](javascript:alert(1)) | 中 | 右 | 截断 |",
            "", "尾随 | 普通段落",
          ].join("\n")});
        },
      });
    },
  });
  assert.equal(tableProvider.status, "loaded");
  try {
    await send("/compare local:harness,test:b 表格验收");
    const reply = lastReply();
    assert.equal(reply.querySelector(".msg-backend")!.textContent, "plugin:user:slash-commands");
    const body = reply.querySelector(".msg-body")!;
    const tables = body.querySelectorAll(".md-table-wrap > table.md-table");
    assert.equal(tables.length, 2);
    const [summary, detail] = Array.from(tables);
    assert.deepEqual(Array.from(summary.querySelectorAll("thead th"), th => th.textContent), ["后端", "状态", "耗时", "Token"]);
    assert.deepEqual(Array.from(summary.querySelectorAll("tbody td:first-child"), td => td.textContent), ["local:harness", "test:b"]);
    const headers = detail.querySelectorAll<HTMLElement>("thead th");
    const rows = detail.querySelectorAll("tbody tr");
    assert.equal(rows.length, 3);
    assert.deepEqual(Array.from(headers, th => th.textContent), ["默认", "左", "中", "右"]);
    for (const cells of [headers, ...Array.from(rows, tr => tr.querySelectorAll<HTMLElement>("td"))]) {
      assert.equal(cells.length, 4);
      assert.equal(cells[0]!.hasAttribute("style"), false);
      assert.deepEqual(Array.from(cells, cell => cell.style.textAlign), ["", "left", "center", "right"]);
    }
    assert.equal(rows[0]!.querySelector("td")!.textContent, "a | b");
    assert.equal(rows[0]!.querySelector("code")!.textContent, "a | b");
    assert.deepEqual(Array.from(rows[1]!.children, td => td.textContent), ["短行", "空", "", ""]);
    assert.deepEqual(Array.from(rows[2]!.children, td => td.textContent), ["<script>alert(1)</script>", "危险", "中", "右"]);
    assert.equal(body.querySelector("script"), null);
    assert.deepEqual(Array.from(body.querySelectorAll("a"), a => a.getAttribute("href")), ["https://example.org/"]);
    assert.equal(body.querySelector("p:last-child")!.textContent, "尾随 | 普通段落");
  } finally {
    await app.kernel.unmountPlugin("verify:table");
  }
  console.log("PASS · /compare summary and aligned Markdown table · literal pipes · safe links · normalized rows");

  // R12: Artifact sidebar (Files / Changes / mutual exclusion / shortcuts) & @file mention + injection
  let artifactFetches = 0;
  intercept = (url, init) => {
    if (url.startsWith("/api/ext/workspace-artifacts/")) artifactFetches++;
    return request(url, init);
  };
  try {
    // Plain message without @file causes zero workspace-artifacts requests
    const beforePlain = artifactFetches;
    await send("plain message without mentions");
    assert.equal(artifactFetches, beforePlain);

    // Toggle Artifacts panel via topbar button and verify mutual exclusion with Inspector
    get(".artifacts-toggle").click();
    await wait(() => document.querySelector(".artifact-panel") &&
      document.querySelector('[data-file-path="package.json"]'), "open Artifacts & load tree");
    assertNoCurtain(".artifact-subtab", ".artifact-tree-file", ".artifact-mention-btn");
    assert.equal(document.querySelector(".inspector-panel"), null);
    assert.equal(get(".artifacts-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(get(".artifacts-toggle").getAttribute("data-active"), "false");
    assert.equal(get(".files-toggle").getAttribute("data-active"), "true");

    // Preview package.json via CodeBlock
    get<HTMLButtonElement>('.artifact-file-btn[data-file-path="package.json"]').click();
    await wait(() => document.querySelector(".artifact-preview .code-block")?.textContent?.includes('"videcy"'),
      "preview package.json");
    get('button[type="button"].btn-ghost[data-action="copy-file-path"]');
    get('.btn-ghost[data-action="mention-preview"]');

    // Click mention button inserts @package.json into composer
    get<HTMLButtonElement>('.artifact-mention-btn[data-file-path="package.json"]').click();
    await wait(() => area().value.includes("@package.json "), "mention button inserts @package.json");

    // Switch to Changes subtab (real git repo)
    get<HTMLButtonElement>('[data-artifact-tab="changes"]').click();
    await wait(() => document.querySelector(".artifact-panel .artifact-meta")?.textContent?.includes("分支："),
      "load git changes");

    // A bounded diff preview alone must not disable a fully listed index.
    const artifactIntercept = intercept;
    for (const filesTruncated of [true, false]) {
      intercept = (url, init) => url.startsWith("/api/ext/workspace-artifacts/changes?")
        ? Promise.resolve(Response.json({
            isGitRepo: true, files: [{ path: "visible.txt", staged: true, status: "A " }],
            truncated: true, filesTruncated, diff: "",
          }))
        : artifactIntercept(url, init);
      get('[data-artifact-tab="commit"]').click();
      await wait(() => document.querySelector(".git-editor .git-file-list")?.textContent?.includes("visible.txt"),
        "load staged file in commit view");
      const message = get<HTMLTextAreaElement>(".git-editor textarea");
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(message, "reviewed");
      message.dispatchEvent(new window.Event("input", { bubbles: true }));
      await Bun.sleep(15);
      assert.equal(buttons("提交已暂存的变更")[0].disabled, filesTruncated);
      get('.git-editor [data-action="git-commit"].btn-primary.btn-curtain');
      if (filesTruncated) assert.match(get('.git-editor [role="alert"]').textContent!, /文件列表.*截断/);
      get('[data-artifact-tab="changes"]').click();
      await wait(() => document.querySelector(".artifact-changes-list"), "return to changes");
    }
    intercept = artifactIntercept;
    console.log("PASS · commit blocked for truncated file lists, allowed for a truncated diff alone");

    // Mutual exclusion with Inspector (Ctrl+Shift+I opens Inspector & closes Artifacts; Ctrl+Shift+E flips back)
    const fireKey = (key: string, opts: Record<string, unknown> = {}) =>
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
    fireKey("I", { ctrlKey: true, shiftKey: true });
    await wait(() => document.querySelector(".inspector-panel") && !document.querySelector(".artifact-panel"),
      "Ctrl+Shift+I switches to Inspector");
    fireKey("E", { ctrlKey: true, shiftKey: true });
    await wait(() => document.querySelector(".artifact-panel") && !document.querySelector(".inspector-panel"),
      "Ctrl+Shift+E switches back to Artifacts");
    fireKey("E", { ctrlKey: true, shiftKey: true });
    await wait(() => !document.querySelector(".artifact-panel"), "Ctrl+Shift+E closes Artifacts");

    // Command palette opens Artifacts
    fireKey("k", { ctrlKey: true });
    await wait(() => document.querySelector(".command-palette"), "open command palette for artifacts");
    const artCmd = all(".command-palette-item").find(el => el.textContent?.includes("开关工作区文件侧边栏"));
    assert.ok(artCmd, "command palette lists action:artifacts");
    artCmd.click();
    await wait(() => document.querySelector(".artifact-panel"), "command palette opens Artifacts");
    get<HTMLButtonElement>('.artifact-panel [aria-label="关闭 Artifacts"]').click();
    await wait(() => !document.querySelector(".artifact-panel"), "close Artifacts via button");

    // @file autocomplete popover + Enter selection + prompt injection
    await type("请阅读 @pack");
    await wait(() => document.querySelector('.mention-popover [data-mention-path="package.json"]'),
      "@pack popover");
    area().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait(() => !document.querySelector(".mention-popover") && area().value === "请阅读 @package.json ",
      "Enter selects @package.json without sending");

    const runsBeforeMention = runs.length;
    get(".composer .btn-primary").click();
    await wait(() => runs.length === runsBeforeMention + 1 && !area().disabled &&
      !document.querySelector(".msg-streaming"), "send with @package.json injection");
    const injectedPrompt = runs.at(-1)!.prompt;
    assert.ok(injectedPrompt.includes("<referenced_files>"), injectedPrompt);
    assert.ok(injectedPrompt.includes('<file path="package.json">'), injectedPrompt);
    assert.ok(injectedPrompt.includes('"name": "videcy"'), injectedPrompt);
    assert.ok(injectedPrompt.endsWith("请阅读 @package.json"), injectedPrompt);

    // P0 regression: disabling workspace-artifacts must NOT block sending messages containing @todo or @package.json
    await app.pluginHost.setPluginEnabled("workspace-artifacts", false);
    await wait(() => !app.kernel.listRoutes().some((r) => r.pluginName === "workspace-artifacts"),
      "workspace-artifacts disabled");
    const runsWhileDisabled = runs.length;
    await send("check @todo and @package.json while disabled");
    assert.equal(runs.length, runsWhileDisabled + 1);
    assert.equal(runs.at(-1)!.prompt, "check @todo and @package.json while disabled");
    assert.equal(all(".chat-error").length, 0);

    // Re-enable workspace-artifacts and verify ArtifactPanel resets stale state on session switch
    await app.pluginHost.setPluginEnabled("workspace-artifacts", true);
    await wait(() => app.kernel.listRoutes().some((r) => r.pluginName === "workspace-artifacts"),
      "workspace-artifacts re-enabled");
    get(".artifacts-toggle").click();
    await wait(() => document.querySelector('[data-file-path="package.json"]'), "reopen Artifacts");
    get<HTMLButtonElement>('.artifact-file-btn[data-file-path="package.json"]').click();
    await wait(() => document.querySelector(".artifact-preview .code-block"), "preview before switch");
    // Switch to child session -> ArtifactPanel remounts cleanly with no stale preview
    row(child.id).click();
    await wait(() => !document.querySelector(".artifact-preview") && !area().disabled,
      "session switch clears ArtifactPanel preview");
    get<HTMLButtonElement>('.artifact-panel [aria-label="关闭 Artifacts"]').click();
    await wait(() => !document.querySelector(".artifact-panel"), "close Artifacts after switch");
    row(a.id).click();
    await wait(() => !area().disabled, "restore session A");
  } finally {
    intercept = undefined;
  }
  console.log("PASS · Artifact sidebar (Files/Changes/mutual exclusion/shortcuts) · @file autocomplete & prompt injection · disabled plugin fallback");

  // R15: Artifact Terminal SSE streaming, one-click Live Preview with protocol whitelist, and Scheduler widget/command
  {
    const setInputValue = (selector: string, value: string) => {
      const input = get<HTMLInputElement>(selector);
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    };

    get(".artifacts-toggle").click();
    await wait(() => document.querySelector(".artifact-panel"), "open Artifacts for R15");
    get<HTMLButtonElement>('[data-artifact-tab="terminal"]').click();
    await wait(() => document.querySelector(".artifact-term-input"), "switch to Terminal tab");
    assert.match(get(".artifact-term-body .artifact-meta").textContent!, /空闲/);

    setInputValue(".artifact-term-input", 'echo "Live ready http://127.0.0.1:4173/demo"');
    await wait(() => !get<HTMLButtonElement>('[data-action="terminal-run"]').disabled, "terminal run enabled");
    get('[data-action="terminal-run"].btn-primary.btn-curtain');
    get('[data-action="terminal-stop"].btn-danger.btn-curtain-danger');
    get<HTMLButtonElement>('[data-action="terminal-run"]').click();
    await wait(
      () =>
        document.querySelector(".artifact-term-output")?.textContent?.includes("Live ready http://127.0.0.1:4173/demo") &&
        !!document.querySelector('[data-action="open-preview"]'),
      "terminal SSE output & preview URL button",
    );

    // One-click open Preview renders sandboxed iframe for localhost/127.0.0.1
    get<HTMLButtonElement>('[data-action="open-preview"]').click();
    await wait(() => document.querySelector(".artifact-preview-frame"), "openPreview renders iframe");
    const iframe = get<HTMLIFrameElement>(".artifact-preview-frame");
    assert.equal(iframe.getAttribute("src"), "http://127.0.0.1:4173/demo");
    assert.ok(iframe.getAttribute("sandbox")?.includes("allow-scripts"));
    assert.ok(!iframe.getAttribute("sandbox")?.includes("allow-same-origin"));

    // Dangerous schemes, non-local hosts, and same-origin self-embed must be rejected with zero iframe rendered
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "https://example.com",
      window.location.origin + "/",
    ]) {
      setInputValue(".artifact-preview-input", badUrl);
      get<HTMLButtonElement>('[data-action="preview-go"]').click();
      await wait(
        () => !!document.querySelector(".artifact-preview-body .artifact-error") && !document.querySelector(".artifact-preview-frame"),
        "reject unsafe preview url " + badUrl,
      );
    }

    // Stop button terminates a long-running command cleanly
    get<HTMLButtonElement>('[data-artifact-tab="terminal"]').click();
    await wait(() => document.querySelector(".artifact-term-input"), "back to Terminal tab");
    setInputValue(".artifact-term-input", `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 30000)"`);
    await wait(() => !get<HTMLButtonElement>('[data-action="terminal-run"]').disabled, "long run enabled");
    get<HTMLButtonElement>('[data-action="terminal-run"]').click();
    await wait(() => !get<HTMLButtonElement>('[data-action="terminal-stop"]').disabled, "stop button enabled");
    get<HTMLButtonElement>('[data-action="terminal-stop"]').click();
    await wait(
      () => document.querySelector(".artifact-term-body .artifact-meta")?.textContent?.includes("stopped"),
      "terminal run stopped",
    );

    get<HTMLButtonElement>('.artifact-panel [aria-label="关闭 Artifacts"]').click();
    await wait(() => !document.querySelector(".artifact-panel"), "close Artifacts after R15");

    // Scheduler Inspector widget + /schedule command round-trip
    get(".inspector-toggle").click();
    await wait(
      () => all(".inspector-panel .widget-card").some((c) => c.textContent?.includes("Scheduled Tasks")),
      "scheduler widget rendered in Inspector",
    );
    const schedCard = all(".inspector-panel .widget-card").find((c) => c.textContent?.includes("Scheduled Tasks"))!;
    schedCard.querySelector<HTMLButtonElement>(".widget-action-btn")!.click();
    await wait(
      () => document.querySelector(".command-output-bar")?.textContent?.includes("暂无定时任务"),
      "scheduler widget invokes /schedule list",
    );
    get(".command-output-bar button").click();
    await wait(() => !document.querySelector(".command-output-bar"), "close schedule output");

    const schedCmdRes = await app.fetch(
      new Request("http://localhost/api/commands/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: "add 300 R15 periodic check", sessionId: a.id }),
      }),
    );
    assert.equal(schedCmdRes.status, 200);
    const schedAdded = (await schedCmdRes.json()) as { output: string };
    assert.ok(schedAdded.output.includes("已创建定时任务"), schedAdded.output);
    const shortId = schedAdded.output.match(/`([a-f0-9-]+)`/)?.[1];
    assert.ok(shortId, "schedule add returns job id");
    const schedRmRes = await app.fetch(
      new Request("http://localhost/api/commands/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: `remove ${shortId}`, sessionId: a.id }),
      }),
    );
    assert.equal(schedRmRes.status, 200);
    get(".inspector-toggle").click();
    await wait(() => !document.querySelector(".inspector-panel"), "close Inspector after R15");
  }
  console.log("PASS · R15 Terminal SSE & stop · Preview whitelist & sandbox iframe · Scheduler widget & /schedule");

  // --- R16: Cross-session full-text search via CommandPalette (Ctrl/Cmd+Shift+F, safe <mark> highlight, debounce abort & archived jump) ---
  {
    const archivedSession = app.store.createSession({
      title: "Archived Deep Knowledge",
      cwd: process.cwd(),
      backendId: "local:harness",
    });
    const xssMsg = app.store.appendMessage({
      sessionId: archivedSession.id,
      role: "assistant",
      content: "Historical note: <img src=x onerror=alert(1)> contains R16CrossSearchToken for verification",
    });
    app.store.updateSession(archivedSession.id, { archived: true });

    // Open CommandPalette via Ctrl+Shift+F
    assert.ok(press(trigger, "F", { ...ctrl, shiftKey: true }).defaultPrevented);
    await wait(() => document.querySelector(dialog), "Ctrl+Shift+F opens CommandPalette");

    // Verify debounce abort / stale out-of-order response does not overwrite newer query
    const staleGate = Promise.withResolvers<Response>();
    let staleAborted = false;
    intercept = (url, init) => {
      if (!url.startsWith("/api/sessions/search")) return;
      if (url.includes("R16StaleQuery")) {
        init?.signal?.addEventListener("abort", () => { staleAborted = true; });
        return staleGate.promise;
      }
      return request(url, init);
    };

    await input(search, "R16StaleQuery");
    await Bun.sleep(190); // let 150ms debounce fire stale request
    await input(search, "R16CrossSearchToken");
    assert.equal(staleAborted, true, "newer query aborts stale search request");

    const hitId = `message:${archivedSession.id}:${xssMsg.id}`;
    await wait(() => document.querySelector(`.command-palette-item[data-item-id="${hitId}"]`), "R16 message hit appears");

    // Resolve stale response late; ensure it does not overwrite current results
    staleGate.resolve(Response.json({
      query: "R16StaleQuery",
      hits: [{
        sessionId: "stale-id",
        sessionTitle: "Stale Should Never Render",
        backendId: "local:harness",
        cwd: process.cwd(),
        matchKind: "message",
        messageId: "stale-msg",
        role: "user",
        snippet: "Stale Should Never Render",
        matchedAt: Date.now(),
      }],
    }));
    await Bun.sleep(20);
    assert.equal(document.querySelector('[data-item-id="message:stale-id:stale-msg"]'), null);

    // Verify safe React <mark> highlighting and no injected <img> tag
    const hitBtn = item(hitId);
    const marks = hitBtn.querySelectorAll("mark.search-highlight");
    assert.ok(marks.length >= 1, "renders <mark class='search-highlight'>");
    assert.equal(marks[0]!.textContent, "R16CrossSearchToken");
    assert.equal(hitBtn.querySelector("img"), null, "no XSS HTML injection in snippet");
    assert.ok(hitBtn.textContent?.includes("已归档"), "archived badge shown");

    // Click hit to jump across archived filter boundary and load the archived session's messages
    intercept = undefined;
    hitBtn.click();
    await closedPalette();
    await wait(
      () =>
        document.querySelector(`.session-item.active[data-session-id="${archivedSession.id}"]`) &&
        document.body.textContent?.includes("R16CrossSearchToken"),
      "jump to archived session from message search hit",
    );
    console.log("PASS · R16 CommandPalette Ctrl+Shift+F · debounced AbortController search · safe <mark> highlight · archived jump");
  }
} finally {
  root.unmount();
  for (const gate of [release, finishAbort, nextTurn, beforeStart, background, queuedTurn, traceResult, traceEnd, firstStatsTurn, secondStatsTurn]) gate.resolve();
  await app.close();
}

// Keep all Studio writes and lifecycle changes in an isolated, real app.
import { chmod, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
const pluginDir = await mkdtemp(resolve(tmpdir(), "videcy-studio-"));
await Bun.write(resolve(pluginDir, "probe.ts"), `export default {
  name: "user:probe", dependencies: ["core:backends"],
  setup(ctx) {
    ctx.registerCommand({name:"probe", description:"probe", run(args) {return "**result " + args + "**";}});
    for (const slot of ["header","composer","sidebar","inspector"]) {
      ctx.registerWidget({id:slot,title:"Probe " + slot,slot,render:() => ({
        badge:ctx.getConfig().badge ?? "LIVE",
        actions:[{label:"Run " + slot,command:"probe",args:slot}]
      })});
    }
  }
};`);
const studio = await createVidecyApp({cwd:process.cwd(),pluginsDir:pluginDir,dbPath:":memory:",watchPlugins:false});
const actions: string[] = [];
let configWrites = 0;
const verifications: Array<{config?: unknown}> = [];
let holdVerify: Promise<void> | undefined;
intercept = (url,init) => {
  if (url.startsWith("/api/commands/")) actions.push(init?.method + " " + url);
  if (url.endsWith("/config")) configWrites++;
  if (url === "/api/plugins/verify") {
    assert.equal(init?.method,"POST");
    verifications.push(JSON.parse(String(init.body)));
    const gate = holdVerify;
    return studio.fetch(new Request("http://localhost" + url,init)).then(async res => {
      await gate;
      return res;
    });
  }
  return studio.fetch(new Request("http://localhost" + url,init));
};
Object.assign(globalThis, {EventSource: class extends LocalEvents {
  async listen(path: string) {
    const response = await fetch(path, {signal:this.controller.signal});
    this.onopen?.();
    for await (const chunk of response.body!) {
      const frame = new TextDecoder().decode(chunk);
      if (frame.startsWith("data:")) this.onmessage?.({data:frame.slice(5)});
    }
  }
}});
async function editStudio(selector: string, value: string) {
  const field = get(selector);
  const prototype = field.tagName === "INPUT" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new window.Event("input", {bubbles:true}));
  await Bun.sleep(15);
}
const studioRoot = mount();
try {
  const sends = runs.length;
  await wait(() => document.querySelector("#run-options > .header-widgets .widget-action-btn") &&
    !get<HTMLButtonElement>(".inspector-toggle").disabled, "header widget");
  get(".inspector-toggle").click();
  await wait(() => document.querySelector(".inspector-panel .widget-action-btn"), "inspector action");
  for (const [slot, selector] of [
    ["header","#run-options > .header-widgets"], ["composer",".composer-wrap > .composer-widgets"],
    ["sidebar",".sidebar .widget-slot"], ["inspector",".inspector-panel"],
  ]) {
    const button = get(selector + " .widget-actions .widget-action-btn");
    assert.equal(button.textContent, "Run " + slot);
    button.click();
    await wait(() => document.querySelector(".command-output-bar strong")?.textContent === "result " + slot, slot + " output");
    get(".command-output-bar button").click();
    await wait(() => !document.querySelector(".command-output-bar"), "close output");
  }
  assert.deepEqual(actions,Array(4).fill("POST /api/commands/probe"));
  assert.equal(runs.length,sends);
  assert.equal(studio.store.listMessages(studio.store.listSessions()[0]!.id).length,0);
  console.log("PASS · four widget slots dispatch registered commands · Markdown feedback closes · zero runs");

  get(".studio-toggle").click();
  await wait(() => document.querySelector(".plugin-detail"), "load plugin details");
  const card = (name:string) => all(".plugin-card").find(c => c.querySelector("strong")?.textContent === name)!;
  const toggle = () => card("user:probe").querySelector<HTMLButtonElement>('[data-action="toggle-plugin"]')!;
  assert.equal(card("core:backends").querySelector('[data-action="toggle-plugin"]'),null);
  assert.ok(card("core:backends").textContent?.includes("核心引擎"));
  card("user:probe").querySelector<HTMLButtonElement>(".plugin-select")!.click();
  await wait(() => document.querySelector(".plugin-meta-grid")?.textContent?.includes("core:backends · 已启用"), "live dependency");
  assert.equal(card("user:probe").querySelector("[data-cap-kind]"), null);
  assert.equal(toggle().textContent,"禁用");
  toggle().click();
  await wait(() => card("user:probe")?.matches(".disabled") && card("user:probe").querySelector(".badge-disabled") &&
    !document.querySelector(".header-widgets") && !toggle().disabled, "disabled");
  assert.equal(toggle().textContent,"启用");
  assert.ok(get(".plugin-detail").textContent?.includes("启用后查看激活能力"));
  assert.equal(studio.kernel.listCommands().length,0);
  toggle().click();
  await wait(() => card("user:probe")?.matches(".loaded") && document.querySelector(".header-widgets") && !toggle().disabled, "enabled");
  console.log("PASS · core protected · local plugin disables and remounts with dependency metadata");

  get('[data-action="enter-dev-studio"]').click();
  await wait(() => document.querySelector(".plugin-editor .config-editor"), "load config");
  async function checkLoadedCard(name: string) {
    await wait(() => document.querySelector(".notice-ok") && document.querySelector(".file-item.active"), "saved " + name);
    get('[data-action="exit-dev-studio"]').click();
    await wait(() => card(name)?.matches(".loaded"), "mounted " + name);
    await enterStudioDeveloper();
  }
  const saveConfig = () => get<HTMLButtonElement>('[data-action="save-config"]');
  get(".editor-actions .btn-primary.btn-curtain");
  assertNoCurtain(".toolbar-btn-danger", ".editor-tab", ".file-item");
  get('.editor-actions [data-action="save-config"].btn-curtain');
  for (const invalid of ["{bad","[]","null","123"]) {
    await editStudio(".config-editor",invalid);
    saveConfig().click();
    await wait(() => document.querySelector(".notice-err"),"invalid JSON " + invalid);
    assert.equal(get<HTMLTextAreaElement>(".config-editor").value,invalid);
    assert.equal(configWrites,0);
  }
  await editStudio(".config-editor",'{"badge":"SAVED"}');
  saveConfig().click();
  await wait(() => document.querySelector(".notice-ok") && document.querySelector(".header-widgets .badge")?.textContent === "SAVED", "config applied");
  assert.equal(configWrites,1);
  assert.deepEqual(studio.pluginHost.getPluginConfig("user:probe"),{badge:"SAVED"});
  console.log("PASS · malformed or non-object config stays local · saved JSON updates live widgets");

  const verify = () => get<HTMLButtonElement>('.editor-actions [data-action="verify-plugin"]');
  const live = studio.kernel.listPlugins();
  const disk = await Bun.file(resolve(pluginDir,"probe.ts")).text();
  await editStudio(".config-editor","[]");
  verify().click();
  await wait(() => document.querySelector(".notice-err"),"local JSON validation");
  assert.equal(verifications.length,0);
  await editStudio(".config-editor",'{"badge":"DRAFT"}');
  await editStudio(".code-editor",`export default {name:"user:probe", setup(ctx){
    ctx.registerCommand({name:ctx.getConfig().badge,run:()=>"ok"});
  }}`);
  verify().click();
  await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("DRAFT"),"verify draft config");
  assert.deepEqual(verifications[0]?.config,{badge:"DRAFT"});
  assert.deepEqual(studio.pluginHost.getPluginConfig("user:probe"),{badge:"SAVED"});
  assert.equal(configWrites,1);
  console.log("PASS · Verify validates JSON locally and runs with unsaved config without persisting it");

  await editStudio(".new-plugin-row input","verify.ts");
  buttons("+ Draft")[0]!.click();
  await wait(() => get(".editor-toolbar strong").textContent === "verify.ts","unsaved draft");
  await editStudio(".code-editor",`export default {name:"user:verify", dependencies:["absent"], setup(ctx){
    ctx.registerCommand({name:"hello",run:()=>"ok"});
    ctx.registerPreset({id:"review"});
    ctx.registerBackend({id:"offline",available:()=>true});
    ctx.registerWidget({id:"panel"});
  }}`);
  verify().click();
  await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("user:verify"),"verify draft");
  assert.equal(Object.hasOwn(verifications.at(-1)!,"config"),false);
  const summary = get(".notice-ok").textContent!;
  for (const token of ["hello","review","offline","panel","absent","4 disposables","ms"]) assert.ok(summary.includes(token),summary);
  for (const [code, error] of [
    ["export default {", /.+/],
    ['export default {name:"core:x",setup(){}}', /core:/],
    ['export default {name:"x",setup(){throw Error("draft setup failed")}}', /draft setup failed/],
  ] as const) {
    await editStudio(".code-editor",code);
    const count = verifications.length;
    verify().click();
    await wait(() => verifications.length > count && !verify().disabled &&
      document.querySelector(".notice-err")?.textContent?.match(error),"verify error " + code);
    assert.match(get(".notice-err").textContent!,/ms/);
    assert.equal(get<HTMLTextAreaElement>(".code-editor").value,code);
  }
  assert.deepEqual(await readdir(pluginDir),["probe.ts"]);
  assert.equal(await Bun.file(resolve(pluginDir,"probe.ts")).text(),disk);
  assert.deepEqual(studio.kernel.listPlugins(),live);
  assert.deepEqual(studio.kernel.listCommands().map(c => c.name),["probe"]);
  console.log("PASS · Verify reports capabilities, missing deps and failures without changing live plugins or files");

  const pending = Promise.withResolvers<void>();
  holdVerify = pending.promise;
  verify().click();
  await wait(() => verify().disabled && verify().textContent === "Verifying...","verify in flight");
  get(".file-item").click();
  await wait(() => get(".editor-toolbar strong").textContent === "probe.ts" && !verify().disabled,"switch while verifying");
  holdVerify = undefined;
  verify().click();
  await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("user:probe"),"verify current file");
  pending.resolve();
  await Bun.sleep(30);
  assert.ok(get(".notice-ok").textContent?.includes("user:probe"));
  console.log("PASS · late Verify failure cannot replace another file's result");

  const templates = all(".template-select option") as HTMLOptionElement[];
  assert.deepEqual(templates.map(o=>o.textContent),["自定义命令","智能路由策略","UI 插槽挂件"]);
  for (const [index, option] of templates.entries()) {
    choose(".template-select",option.value);
    const filename = "example-" + index + ".ts";
    await editStudio(".new-plugin-row input",filename);
    buttons("+ Draft")[0]!.click();
    await wait(() => get(".editor-toolbar strong").textContent === filename,"draft " + filename);
    const code = get<HTMLTextAreaElement>(".code-editor").value;
    assert.ok(code.includes(["registerCommand","onBeforeRun","registerWidget"][index]!));
    get(".editor-actions .btn-primary").click();
    await checkLoadedCard("user:example-" + index);
  }
  assert.ok(studio.kernel.listCommands().some(c => c.name === "ping"));
  assert.ok(studio.kernel.hasBeforeRunHooks);
  assert.ok(studio.kernel.listWidgets().length > 4);
  assert.equal(runs.length,sends);
  console.log("PASS · command, routing and widget drafts all hot-load in the temporary plugins directory");

  await editStudio(".config-editor",'{"private":"old draft"}');
  const oldSource = get<HTMLTextAreaElement>(".code-editor").value;
  await editStudio(".code-editor",oldSource.replace("user:example-2","user:renamed"));
  get(".editor-actions .btn-primary").click();
  await checkLoadedCard("user:renamed");
  await wait(() => document.querySelector(".plugin-config-box label")?.textContent?.includes("user:renamed"), "renamed plugin");
  assert.deepEqual(JSON.parse(get<HTMLTextAreaElement>(".config-editor").value),{});
  saveConfig().click();
  await wait(() => configWrites === 2 && !saveConfig().disabled,"save renamed config");
  assert.deepEqual(studio.pluginHost.getPluginConfig("user:renamed"),{});
  console.log("PASS · renaming a plugin discards the previous name's unsaved config");

  await studio.pluginHost.deletePlugin("example-0.ts");
  for (const ext of ["js","mjs","mts"]) {
    for (const [index,option] of templates.entries()) {
      choose(".template-select",option.value);
      const stem = "template-" + ext + "-" + index;
      const filename = stem + "." + ext;
      await editStudio(".new-plugin-row input",filename);
      buttons("+ Draft")[0]!.click();
      await wait(() => get(".editor-toolbar strong").textContent === filename,filename);
      const code = get<HTMLTextAreaElement>(".code-editor").value;
      if (ext === "mts") assert.match(code,/import type/);
      else assert.doesNotMatch(code,/import type|: VidecyPlugin|satisfies VidecyPlugin/);
      get(".editor-actions .btn-primary").click();
      await checkLoadedCard("user:" + stem);
      await studio.pluginHost.deletePlugin(filename);
    }
  }
  console.log("PASS · JS, MJS and MTS drafts preserve extension and hot-load all three templates");

  get(".studio-toggle").click();
  await wait(() => document.querySelector(".inspector-panel"),"reopen inspector");
  await studio.pluginHost.saveAndReloadPlugin("malformed.ts",`export default {
    name:"malformed",
    setup(ctx) {
      for (const slot of ["sidebar","header","composer","inspector"]) {
        ctx.registerWidget({id:"bad-"+slot,title:"Mixed "+slot,slot,render:() => ({
          badge:{color:"blue"},markdown:{text:"ignored"},
          kv:[null,{label:"bad",value:{}},{label:"Good",value:"kept"}],
          actions:[null,{label:{},command:"probe"},{label:"bad",command:{}},{label:"bad",command:"probe",args:{}},
                   {label:"Safe",command:"probe",args:"safe"}]
        })});
        ctx.registerWidget({id:"invalid-"+slot,title:"Invalid "+slot,slot,render:() => ({
          badge:[],markdown:123,kv:{},actions:"invalid"
        })});
      }
    }
  };`);
  await wait(() => buttons("Safe").length === 4,"healthy rows and actions survive malformed payloads");
  for (const section of [".sidebar",".header-widgets",".composer-widgets",".inspector-panel"]) {
    const mixed = all(section + " .widget-card").find(c => c.textContent?.includes("Mixed "))!;
    assert.equal(mixed.querySelectorAll(".kv-row").length,1);
    assert.ok(mixed.textContent?.includes("kept"));
    assert.equal(mixed.querySelectorAll(".widget-action-btn").length,1);
    assert.equal(mixed.querySelector(".badge, .widget-md"),null);
  }
  buttons("Safe")[0]!.click();
  await wait(() => document.querySelector(".command-output-bar strong")?.textContent === "result safe","healthy action still works");
  assert.equal(runs.length,sends);
  console.log("PASS · malformed plugin payloads stay isolated across all slots · valid actions still run");
} finally {
  studioRoot.unmount();
  await studio.close();
  await rm(pluginDir,{recursive:true,force:true});
}

// R17 end-to-end verification: Plugin Studio capability panorama, starter template forge, and JSON export/import round-trip.
const r17Dir = await mkdtemp(resolve(tmpdir(), "videcy-r17-"));
await Bun.write(resolve(r17Dir, "omni.ts"), `export default {
  name: "user:r17-omni",
  description: "All-in-one capability demo", version: "3.7", displayName: "Omni", author: "Offline",
  readme: "**Guide** [unsafe](javascript:alert(1)) [safe](https://example.org/guide)",
  links: { homepage: "https://example.org/", docs: "javascript:alert(1)" },
  configSchema: [{ key: "title", type: "string", label: "名称" }],
  setup(ctx) {
    ctx.onBeforeRun(() => {}, 7);
    ctx.onAfterRun(() => {}, 12);
    ctx.registerCommand({ name: "omni", description: "Omni command", run: () => "omni-ok" });
    ctx.registerPreset({ id: "omni-preset", name: "Omni Agent", instructions: "Act cleanly." });
    ctx.registerWidget({ id: "omni-w", title: "Omni Panel", slot: "sidebar", render: () => ({ badge: "R17" }) });
    ctx.registerRoute({ method: "GET", path: "/status", handler: () => Response.json({ ok: true }) });
    ctx.registerTool({
      name: "omni_read",
      description: "Read a workspace target path",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, mode: { type: "string" } },
        required: ["path"],
      },
      execute: () => "ok",
    });
  },
};`);
const r17App = await createVidecyApp({ cwd: process.cwd(), pluginsDir: r17Dir, dbPath: ":memory:", watchPlugins: false });
const guideDir = await r17App.pluginHost.saveDirectoryPlugin("guide", { name: "user:guide", entry: "prompt.md" },
  { "prompt.md": "Private plugin instructions", "README.md": "**Directory guide** [no](javascript:alert(1))" });
const r17Downloads: Array<{ filename: string; blob: Blob }> = [];
const r17CaptureDownload = (event: MouseEvent) => {
  const link = event.target as HTMLElement;
  if (!link.matches("a[download]")) return;
  event.preventDefault();
  const url = link.getAttribute("href")!;
  const blob = resolveObjectURL(url);
  if (blob) r17Downloads.push({ filename: link.getAttribute("download")!, blob });
};
document.addEventListener("click", r17CaptureDownload);
let studioFileRequests = 0;
const releaseGuide = Promise.withResolvers<void>();
let delayedGuide: Response | undefined;
const initialFileRead = Promise.withResolvers<void>();
const releaseInitialFile = Promise.withResolvers<void>();
const deliveredInitialFile = Promise.withResolvers<void>();
intercept = async (url, init) => {
  if (url.startsWith("/api/plugins/file/")) studioFileRequests++;
  const response = await r17App.fetch(new Request("http://localhost" + url, init));
  if (url === "/api/plugins/user%3Aguide/readme" && !delayedGuide) {
    delayedGuide = response;
    await releaseGuide.promise;
  }
  if (url === "/api/plugins/file/omni.ts" && !init?.method) {
    initialFileRead.resolve();
    await releaseInitialFile.promise;
    deliveredInitialFile.resolve();
  }
  return response;
};
const r17Root = mount();
try {
  await wait(() => document.querySelector('#more-tabs [data-action="export-json"]'), "r17 workspace buttons");
  const r17Card = (name: string) => all(".plugin-card").find((c) => c.querySelector("strong")?.textContent === name);

  // 1. Plugin Studio capability panorama
  get(".studio-toggle").click();
  await wait(() => document.querySelector(".plugin-readme strong"), "safe README");
  assert.equal(studioFileRequests, 0);
  assert.equal(document.querySelector(".code-editor, .plugin-editor, .plugin-card [data-cap-kind]"), null);
  assert.ok(!get(".plugins-list").textContent?.includes("disposables:"));
  const omniCard = get(".plugin-detail");
  for (const label of ["Omni", "3.7", "Offline", "本地单文件", "已启用"]) assert.ok(omniCard.textContent?.includes(label));
  assert.equal(get(".plugin-readme strong").textContent, "Guide");
  assert.deepEqual(all(".plugin-detail a").map(a => a.getAttribute("href")), ["https://example.org/guide", "https://example.org/"]);
  assert.deepEqual(all('[data-cap-kind="hook"]').map(el => el.textContent), ["对话前拦截 · 优先级 7", "回复后处理 · 优先级 12"]);
  const toolPill = omniCard.querySelector('[data-cap-kind="tool"]')!;
  assert.ok(toolPill.textContent?.includes("omni_read"), toolPill.textContent ?? "");
  assert.ok(toolPill.textContent?.includes("Read a workspace target path"), toolPill.textContent ?? "");
  assert.ok(toolPill.textContent?.includes("path*, mode"), toolPill.textContent ?? "");
  assert.ok(omniCard.querySelector('[data-cap-kind="route"]')?.textContent?.includes("GET /api/ext/user:r17-omni/status"));
  assert.ok(omniCard.querySelector('[data-cap-kind="command"]')?.textContent?.includes("/omni"));
  assert.ok(omniCard.querySelector('[data-cap-kind="widget"]')?.textContent?.includes("Omni Panel [sidebar]"));
  assert.ok(omniCard.querySelector('[data-cap-kind="preset"]')?.textContent?.includes("Omni Agent"));
  console.log("PASS · Plugin Studio renders Tools (desc + params), Routes, Commands, Widgets and Presets per plugin");

  choose(".plugin-catalog-tools select", "local");
  await wait(() => all(".plugin-card").length === 2, "filter user plugins");
  await editStudio(".plugin-catalog-tools input", "guide");
  await wait(() => delayedGuide && all(".plugin-card").length === 1, "delay directory README");
  assert.equal(document.querySelector('[data-action="enter-dev-studio"]'), null);
  await editStudio(".plugin-catalog-tools input", "omni");
  await wait(() => document.querySelector(".plugin-readme strong")?.textContent === "Guide", "switch back to file");
  releaseGuide.resolve();
  await wait(() => delayedGuide?.bodyUsed, "consume stale directory README");
  assert.equal(get(".plugin-readme strong").textContent, "Guide");
  await editStudio(".plugin-catalog-tools input", "");
  r17Card("user:guide")!.querySelector<HTMLButtonElement>(".plugin-select")!.click();
  await wait(() => document.querySelector(".plugin-readme strong")?.textContent === "Directory guide", "directory documentation");
  assert.equal(document.querySelector(".plugin-readme a"), null);
  assert.ok(!get(".plugin-detail").textContent?.includes("Private plugin instructions"));
  assert.ok(get(".plugin-detail").textContent?.includes("未标注版本"));
  get('[data-action="delete-plugin"]').click();
  await wait(() => document.querySelector("[data-confirm-delete-plugin]"), "confirm directory deletion");
  get("[data-confirm-delete-plugin] .btn-danger").click();
  await wait(() => !r17Card("user:guide") && r17Card("user:r17-omni")?.matches(".active"), "delete directory from details");
  assert.equal(await Bun.file(resolve(guideDir.dir, "manifest.json")).exists(), false);
  console.log("PASS · filtered plugin details, safe Markdown, stale README isolation and confirmed directory deletion");

  buttons("配置管理")[0].click();
  await wait(() => document.querySelector(".plugin-config-form input"), "configuration form");
  await editStudio(".plugin-config-form input", "draft");
  buttons("原始 JSON")[0].click();
  await wait(() => document.querySelector(".plugin-config-form textarea"), "configuration JSON");
  assert.deepEqual(JSON.parse(get<HTMLTextAreaElement>(".plugin-config-form textarea").value), { title: "draft" });
  await editStudio(".plugin-config-form textarea", "[]");
  assert.equal(get<HTMLButtonElement>('[data-action="save-detail-config"]').disabled, true);
  await editStudio(".plugin-config-form textarea", '{"title":"persisted"}');
  get(".studio-toggle").click();
  await wait(() => document.querySelector(".composer"), "leave plugin center");
  get(".studio-toggle").click();
  await wait(() => document.querySelector(".plugin-config-form input"), "restore detail config draft");
  assert.equal(get<HTMLInputElement>(".plugin-config-form input").value, "persisted");
  get(".plugin-config-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await wait(() => document.querySelector(".notice-ok"), "detail config saved");
  assert.deepEqual(r17App.pluginHost.getPluginConfig("user:r17-omni"), {title: "persisted"});
  buttons("概览与说明")[0].click();
  await wait(() => document.querySelector(".plugin-readme strong"), "return to overview");
  get('[data-action="reload-plugin"]').click();
  await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("已重载"), "reload from details");
  assert.equal(studioFileRequests, 0);
  // 2. One-click starter plugin template -> Verify -> Save & Hot-Reload
  await enterStudioDeveloper();
  await initialFileRead.promise;
  assert.equal(studioFileRequests, 1, "a metadata refresh must not start a second automatic read");
  get('[data-action="new-plugin-template"]').click();
  await wait(() => get(".editor-toolbar strong").textContent === "custom-plugin.ts", "starter template loaded");
  releaseInitialFile.resolve();
  await deliveredInitialFile.promise;
  await Bun.sleep(25);
  assert.equal(get(".editor-toolbar strong").textContent, "custom-plugin.ts", "late file reads must not overwrite the template");
  const starterCode = get<HTMLTextAreaElement>(".code-editor").value;
  for (const token of ["registerCommand", "registerTool", "registerRoute"]) {
    assert.ok(starterCode.includes(token), "missing " + token);
  }
  get<HTMLButtonElement>('.editor-actions [data-action="verify-plugin"]').click();
  await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("user:custom-plugin"), "starter verify ok");
  get<HTMLButtonElement>(".editor-actions .btn-primary").click();
  await wait(() => document.querySelector(".file-item.active")?.textContent === "custom-plugin.ts" &&
    document.querySelector(".notice-ok")?.textContent?.includes("Hot-reloaded"), "starter saved");
  get('[data-action="exit-dev-studio"]').click();
  await wait(() => r17Card("user:custom-plugin")?.matches(".loaded.active") &&
    document.querySelector('.plugin-detail [data-cap-kind="tool"]') &&
    document.querySelector('.plugin-detail [data-cap-kind="route"]'), "starter hot-reloaded with capabilities");
  assert.ok(get(".plugin-guide").textContent?.includes("/custom-plugin-ping"));
  assert.ok(!get(".plugin-guide").textContent?.includes("registerTool"));
  get('[data-action="delete-plugin"]').click();
  await wait(() => document.querySelector("[data-confirm-delete-plugin]"), "inline plugin delete confirmation");
  assert.ok(await Bun.file(resolve(r17Dir, "custom-plugin.ts")).exists());
  get("[data-confirm-delete-plugin] .btn-danger").click();
  await wait(() => !r17Card("user:custom-plugin"), "delete from center");
  assert.ok(!await Bun.file(resolve(r17Dir, "custom-plugin.ts")).exists());
  console.log("PASS · New Plugin Template prefills valid skeleton -> Verify -> Save & Hot-Reload displays live capabilities");

  // 3. Session JSON export & import round-trip + error recovery
  get(".studio-toggle").click();
  await wait(() => document.querySelector('#more-tabs [data-action="export-json"]'), "back to workbench");
  const origSession = r17App.store.listSessions()[0]!;
  r17App.store.updateSession(origSession.id, { title: "R17 Backup", groupName: "ArchiveTest" });
  r17App.store.appendMessage({ sessionId: origSession.id, role: "user", content: "Export me cleanly" });
  r17App.store.appendMessage({
    sessionId: origSession.id,
    role: "assistant",
    content: "Lossless JSON reply",
    backendId: origSession.backendId,
    meta: { thinking: "r17-thought", durationMs: 19 },
  });
  get<HTMLButtonElement>('#more-tabs [data-action="export-json"]').click();
  await wait(() => r17Downloads.length === 1, "json download captured");
  assert.ok(r17Downloads[0]!.filename.endsWith(".json"), r17Downloads[0]!.filename);
  const exportedJson = JSON.parse(await r17Downloads[0]!.blob.text()) as {
    schemaVersion: number;
    session: { id: string; title: string; cwd: string };
    messages: Array<{ content: string }>;
  };
  assert.equal(exportedJson.schemaVersion, 1);
  assert.equal(exportedJson.messages.length, 2);

  // Import modified cross-machine backup via hidden file input
  exportedJson.session.cwd = "/nonexistent/r17-other-machine";
  const fileInput = get<HTMLInputElement>('[data-action="import-json-input"]');
  const importFile = new File([JSON.stringify(exportedJson)], "backup.json", { type: "application/json" });
  Object.defineProperty(fileInput, "files", { value: [importFile], configurable: true });
  fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(() => r17App.store.listSessions().length === 2 &&
    document.querySelector(".messages")?.textContent?.includes("Lossless JSON reply"), "imported session opened");
  const allSessions = r17App.store.listSessions();
  const importedSession = allSessions.find((s) => s.id !== origSession.id)!;
  assert.equal(importedSession.title, "R17 Backup");
  assert.equal(importedSession.groupName, "ArchiveTest");
  assert.equal(importedSession.cwd, process.cwd());
  assert.equal(r17App.store.listMessages(origSession.id).length, 2);

  // Invalid JSON file surfaces visible error without crashing
  const badFile = new File(["{bad-json"], "broken.json", { type: "application/json" });
  Object.defineProperty(fileInput, "files", { value: [badFile], configurable: true });
  fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(() => document.querySelector(".chat-error")?.textContent?.includes("Invalid JSON payload"), "import error surfaced");
  console.log("PASS · Session JSON export/import round-trip, cross-machine cwd fallback and error surfacing");
} finally {
  document.removeEventListener("click", r17CaptureDownload);
  r17Root.unmount();
  await r17App.close();
  await rm(r17Dir, { recursive: true, force: true });
}

{
  const locked = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  const sentinel = crypto.randomUUID();
  locked.store.setSetting("settings:secrets", { BROKEN: { value: "enc:v1:bad", updatedAt: 1 } });
  locked.store.setSetting("settings:models", { titleInstructions: sentinel });
  let created = false;
  intercept = async (url, init) => {
    if (url === "/api/sessions" && init?.method === "POST") created = true;
    return locked.fetch(new Request("http://localhost" + url, init));
  };
  const root = mount();
  try {
    await wait(() => document.querySelector(".settings-toggle"), "locked startup");
    get(".settings-toggle").click();
    await wait(() => document.querySelector("[data-settings-locked]"), "read-only settings");
    get('[data-settings-tab="secrets"]').click();
    await wait(() => document.querySelector("[data-secret-backend]")?.textContent?.includes("secret:BROKEN"), "key error");
    assert.ok(document.querySelector("fieldset.settings-body[disabled]"));
    assert.ok(!document.body.innerHTML.includes(sentinel));
    assert.equal(created, false);
    console.log("PASS · locked startup · read-only settings and key status without automatic writes");
  } finally {
    root.unmount();
    await locked.close();
    intercept = undefined;
  }
}

// Remote sessions must never dispatch panel requests to the local runner or Git routes.
{
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-remote-ui-"));
  const sshBin = resolve(dir, "ssh");
  await Bun.write(sshBin, `#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
root="$(dirname "$0")"
while [ -f "$root/hold-read" ]; do sleep 0.01; done
if [ -f "$root/fail-read" ]; then echo "SSH unavailable" >&2; exit 255; fi
export HOME="$root/$2" PATH="$root:$PATH"
printf '%s\\n' "$3" > "$root/script-$$"
exec /bin/sh "$root/script-$$"
`);
  await Bun.write(resolve(dir,"codex"),`#!/bin/sh
grep -q 'offline remote question' || exit 9
echo '{"type":"item.completed","item":{"type":"agent_message","text":"remote reply"}}'
`);
  await chmod(resolve(dir,"codex"),0o700);
  await chmod(sshBin, 0o700);
  await mkdir(resolve(dir,"dev"));
  await mkdir(resolve(dir,"next"));
  await mkdir(resolve(dir,"dev/deep"));
  await Bun.write(resolve(dir,"dev/deep/hidden.txt"),"hidden-content");
  assert.equal(Bun.spawnSync(["git","init","-q"], {cwd:resolve(dir,"dev")}).exitCode,0);
  const fileReads: [string,number][] = [];
  let focused: HTMLElement = document.body;
  // Domino doesn't track focus.
  const prototypes = ["button","input"].map(tag=>Object.getPrototypeOf(document.createElement(tag)));
  for (const proto of prototypes) Object.defineProperty(proto,"focus",{
    configurable:true, value(this:HTMLElement){ focused=this; },
  });
  await Bun.write(resolve(dir, "dev/remote.txt"), "remote-only-content");
  await Bun.write(resolve(dir, "dev/late.txt"), "stale-host-content");
  await Bun.write(resolve(dir, "next/updated.txt"), "updated-host-content");
  const server = await createVidecyApp({cwd: process.cwd(), pluginsDir: resolve("plugins"),dbPath:":memory:",watchPlugins:false});
  const {createRemoteHostsPlugin}=await import("../plugins/remote-hosts");
  const host=server.store.remoteHosts.create({name:"UI cloud",host:"dev",defaultCwd:"~"});
  await server.kernel.mountPlugin(createRemoteHostsPlugin({sshBin}));
  offlineSshBackend="ssh:"+host.id+":codex";
  let releaseRuns=Promise.withResolvers<void>();
  const releaseSubmit=Promise.withResolvers<void>();
  let holdSubmit=false, submitStatus=0;
  let truncateTerminal=false, terminalEof=false, runListReads=0;
  let holdCwdPatch = false;
  const releaseCwdPatch = Promise.withResolvers<void>();
  let remoteStarts=0, holdReplay=false, staleReplay:AbortSignal|undefined;
  server.store.createSession({cwd:process.cwd(),backendId:"local:harness"});
  const local:string[]=[];
  const reads:AbortSignal[]=[];
  let mentionTreeReads = 0;
  const releaseDraftFile = Promise.withResolvers<void>();
  let earlyEof: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let holdDraftFile = false;
  let releaseTree = Promise.withResolvers<void>();
  let heldTreeSignal: AbortSignal | undefined;
  let holdTree = false, oldTreePending = false;
  const releaseFile=Promise.withResolvers<void>();
  let lateFile:AbortSignal | undefined;
  let failHostList=false;
  const releaseDelete=Promise.withResolvers<void>();
  let delayedDelete="", deletePending=false;
  intercept=async(url,init)=>{
    if(url.startsWith("/api/ext/remote-hosts/runs?")) runListReads++;
    if(url==="/api/ext/remote-hosts/run"){
      remoteStarts++;
      if(holdSubmit) await releaseSubmit.promise;
    }
    if(holdCwdPatch && url.startsWith("/api/sessions/") && init?.method==="PATCH" && JSON.parse(String(init.body)).remoteCwd)
      await releaseCwdPatch.promise;
    if(holdReplay && url.startsWith("/api/ext/remote-hosts/runs?")){
      const response=await server.fetch(new Request("http://localhost"+url,init));
      staleReplay=init?.signal??undefined;
      await releaseRuns.promise;
      return response;
    }
    if(failHostList && url==="/api/ext/remote-hosts/hosts" && (init?.method??"GET")==="GET")
      return Response.json({error:"host list unavailable"},{status:503});
    if (url.startsWith("/api/ext/remote-hosts/tree?") && init?.signal) reads.push(init.signal);
    if (url.startsWith("/api/ext/remote-hosts/tree?") && url.includes("maxDepth=6")) mentionTreeReads++;
    if(url.startsWith("/api/ext/workspace-"))local.push(url);
    const response=await server.fetch(new Request("http://localhost"+url,init));
    if(url==="/api/ext/remote-hosts/run") submitStatus=response.status;
    if(truncateTerminal && url.startsWith("/api/ext/remote-hosts/stream?")){
      const frames=(await response.text()).split("\n").filter(line=>line.startsWith("data:"));
      assert.equal(JSON.parse(frames[0].slice(5)).type,"start");
      assert.equal(JSON.parse(frames.at(-1)!.slice(5)).status,"exited");
      terminalEof=true;
      return new Response(frames[0]+"\n\n",{headers:response.headers});
    }
    if(init?.method==="DELETE" && url==="/api/ext/remote-hosts/hosts?id="+delayedDelete){
      assert.ok(response.ok);
      deletePending=true;
      await releaseDelete.promise;
    }
    if (earlyEof && url.startsWith("/api/sessions/") && url.endsWith("/run")) {
      const gate = earlyEof;
      const frames = (await response.text()).split("\n").filter(line=>line.startsWith("data:"));
      const first = frames.find(line=>JSON.parse(line.slice(5)).type==="user_message");
      assert.ok(first && frames.some(line=>JSON.parse(line.slice(5)).type==="done"));
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(first+"\n\n"));
          await gate.promise;
          controller.close();
        }
      }), { status: response.status, headers: response.headers });
    }
    if (holdTree && url.startsWith("/api/ext/remote-hosts/tree?") && url.includes("maxDepth=6")) {
      holdTree = false;
      heldTreeSignal = init?.signal ?? undefined;
      oldTreePending = true;
      await releaseTree.promise;
    }
    if(url.startsWith("/api/ext/remote-hosts/file?"))
      fileReads.push([new URL(url,"http://localhost").searchParams.get("path")!,response.status]);
    if (holdDraftFile && url.startsWith("/api/ext/remote-hosts/file?") && url.includes("path=new.txt")) {
      holdDraftFile = false;
      await releaseDraftFile.promise;
    }
    if(url.startsWith("/api/ext/remote-hosts/file?") && url.includes("path=late.txt")){
      assert.equal(response.status,200);
      lateFile=init?.signal ?? undefined;
      await releaseFile.promise;
    }
    return response;
  };
  let root=mount();
  try {
    await wait(()=>buttons("UI cloud").length && !area().disabled,"remote selector");
    const fill=(selector:string,value:string)=>{
      const field=get<HTMLInputElement>(selector);
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value")!.set!.call(field,value);
      field.dispatchEvent(new window.Event("input",{bubbles:true}));
    };
    const rerun=()=>document.dispatchEvent(new window.KeyboardEvent("keydown",{key:"R",ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}));
    const openHostsPalette = async () => {
      document.dispatchEvent(new window.KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true,cancelable:true}));
      await wait(()=>all(".command-palette-group").some(group=>group.textContent==="远程主机"),"remote palette group");
    };
    await openHostsPalette();
    get('[data-item-id="action:remote-hosts"]').click();
    await wait(()=>document.querySelector(".settings-body .row-title-btn"),"palette host settings");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal"),"close palette settings");
    await openHostsPalette();
    const paletteInput = ".command-palette-input";
    fill(paletteInput,host.name);
    await wait(()=>all(".command-palette-item").length===1,"filter host");
    get('[data-action="clear-palette-query"]').click();
    await wait(()=>get<HTMLInputElement>(paletteInput).value==="" && all(".command-palette-item").length>1,"clear host filter");
    get('[data-item-id="remote-host:'+host.id+'"]').click();
    await wait(()=>document.querySelector(".session-remote-tag") && !area().disabled,"palette creates remote session");
    const directId = get(".session-item.active").getAttribute("data-session-id")!;
    assert.equal(server.store.getSession(directId)?.remoteHostId,host.id);
    assert.equal(server.store.getSession(directId)?.remoteCwd,"~");
    assert.equal(get('#device-info button[aria-pressed="true"]').textContent?.trim(),host.name);
    assert.match(get(".empty-state-context").textContent!,/UI cloud.*~/);
    assert.match(get(".suggested-prompts .btn").textContent!, /远程/);
    get('.composer-pill[data-composer-action="select-cwd"] .remote-host-dot[data-status="unknown"]');
    get(".artifacts-toggle").click();
    const dirTerminal = '.artifact-tree-dir-row [data-action="dir-terminal"]';
    await wait(()=>document.querySelector(dirTerminal),"directory terminal shortcut");
    get(dirTerminal).click();
    await wait(()=>document.querySelector<HTMLInputElement>(".artifact-term-input")?.value==="cd 'deep' && ","quoted cd prefix");
    const terminal = get<HTMLInputElement>(".artifact-term-input");
    assert.ok(focused===terminal);
    assert.equal(terminal.selectionStart,terminal.value.length);
    assert.equal(terminal.selectionEnd,terminal.value.length);
    assert.equal(remoteStarts,0);
    fill(".artifact-term-input",terminal.value+"pwd");
    get('[data-action="terminal-run"]').click();
    await wait(()=>remoteStarts===1 && document.querySelector(".artifact-term-output")?.textContent?.trim()===resolve(dir,"dev/deep"),"remote cd runs only after confirmation");
    await wait(()=>document.querySelector('.artifact-term-status[data-status="exited"]'),"completed command available for replay");
    holdReplay=true;
    rerun();
    await wait(()=>staleReplay,"delay rerun lookup");
    holdReplay=false;
    get('[data-artifact-tab="files"]').click();
    await wait(()=>document.querySelector(dirTerminal),"return to directory while replay is pending");
    get(dirTerminal).click();
    await wait(()=>document.querySelector<HTMLInputElement>(".artifact-term-input")?.value==="cd 'deep' && ","prefill supersedes history");
    releaseRuns.resolve();
    await Bun.sleep(25);
    assert.equal(remoteStarts,1,"late history must not submit a command");
    assert.equal(get<HTMLInputElement>(".artifact-term-input").value,"cd 'deep' && ");
    assert.ok(staleReplay?.aborted);
    staleReplay=undefined;
    releaseRuns=Promise.withResolvers<void>();
    console.log("PASS · delayed runLastAction cannot replace or execute a directory prefix");
    get(".artifacts-toggle").click();
    await wait(()=>!document.querySelector(".artifact-panel"),"close direct session terminal");
    console.log("PASS · Spotlight remote launch, device selection and explicit directory terminal execution");
    buttons("UI cloud")[0].click();
    await wait(()=>buttons("在此主机新建会话").length,"remote session button");
    buttons("在此主机新建会话")[0].click();
    await wait(()=>all(".session-remote-tag").length===2 && !area().disabled,"remote session");
    const session=server.store.listSessions({remoteHostId:host.id})[0];
    assert.equal(session.remoteCwd,"~");
    assert.ok(get(".breadcrumb").textContent?.includes(host.name));
    get(".artifacts-toggle").click();
    await wait(()=>document.querySelector('.artifact-file-btn[data-file-path="remote.txt"]'),"remote file tree");
    const search = '[data-action="search-in-project"]';
    get(search);
    get('.breadcrumb .remote-host-dot[data-status="unknown"]');
    get('.artifact-remote-bar .remote-host-dot[data-status="unknown"]');
    assert.ok(get('.artifact-remote-bar').textContent?.includes(host.name));
    assert.equal(get('#device-info button[aria-pressed="true"]').textContent?.trim(), host.name);
    assert.equal(all("#device-info .menu-divider").length, 2);
    const key = (el: Element, key: string, mods = {}) =>
      el.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods }));
    const tab = (name: string) => get('[data-artifact-tab="'+name+'"]');
    for (const [from, arrow, to] of [
      ["files","ArrowRight","changes"], ["changes","ArrowLeft","files"],
      ["files","End","preview"], ["preview","Home","files"],
    ]) {
      key(tab(from), arrow);
      await wait(()=>tab(to).getAttribute("aria-selected")==="true" && focused===tab(to), "tab "+arrow);
    }
    await wait(()=>document.querySelector(".artifact-tree-dir"), "remote directory");
    const folder = get(".artifact-tree-dir");
    key(folder, "ArrowRight");
    await wait(()=>folder.getAttribute("aria-expanded")==="true", "expand directory");
    key(folder, "ArrowDown");
    assert.ok(focused === get('[data-file-path="deep/hidden.txt"]'));
    key(focused, "ArrowUp");
    assert.ok(focused === folder);
    key(folder, "ArrowLeft");
    await wait(()=>folder.getAttribute("aria-expanded")==="false", "collapse directory");
    const filter = '[data-action="find-file"]';
    fill(filter, "hidden");
    await wait(()=>folder.getAttribute("aria-expanded")==="true", "filter reveals matching child");
    key(folder, "ArrowLeft");
    await wait(()=>folder.getAttribute("aria-expanded")==="false" && !document.querySelector('[data-file-path="deep/hidden.txt"]'), "collapse filtered directory");
    key(folder, "ArrowRight");
    await wait(()=>folder.getAttribute("aria-expanded")==="true" && document.querySelector('[data-file-path="deep/hidden.txt"]'), "reopen filtered directory");
    fill(filter, "");
    await wait(()=>folder.getAttribute("aria-expanded")==="false", "restore unfiltered collapse state");
    await mkdir(resolve(dir,"dev/deep/sub"));
    const enter = '[data-action="enter-remote-dir"]', up = '[data-action="remote-cwd-up"]';
    assert.equal(document.querySelector(up),null);
    get(enter).click();
    await wait(()=>server.store.getSession(session.id)?.remoteCwd==="~/deep" && document.querySelector('[data-file-path="hidden.txt"]') && !area().disabled,"enter remote subdirectory and refresh");
    await openHostsPalette();
    fill(paletteInput,"~/deep");
    await wait(()=>document.querySelector('[data-item-id="session:'+session.id+'"]')?.textContent?.includes(host.name) && !document.querySelector('[data-item-id="remote-host:'+host.id+'"]'),"search remote session by cwd");
    key(get(paletteInput),"Escape");
    await wait(()=>!document.querySelector(paletteInput),"close remote session results");
    const cwdButtons = [up, enter, '[data-composer-action="select-cwd"]'];
    const cwdButtonsLocked = (locked: boolean) => cwdButtons.every(selector => get<HTMLButtonElement>(selector).disabled === locked);
    tab("terminal").click();
    await wait(()=>document.querySelector(".artifact-term-input"),"terminal in ~/deep");
    truncateTerminal=true;
    fill(".artifact-term-input","while [ ! -f done ]; do sleep 0.02; done; printf history");
    await wait(()=>!get<HTMLButtonElement>('[data-action="terminal-run"]').disabled,"EOF command ready");
    get('[data-action="terminal-run"]').click();
    await wait(()=>document.querySelector('.artifact-term-status[data-status="running"]'),"server reports running before EOF");
    const beforeEof=runListReads;
    await Bun.write(resolve(dir,"dev/deep/done"),"");
    await wait(()=>terminalEof,"server exited but only start delivered");
    await rm(resolve(dir,"dev/deep/done"));
    truncateTerminal=false;
    await wait(()=>runListReads>beforeEof && document.querySelector('.artifact-term-status[data-status="exited"]') &&
      get<HTMLButtonElement>('[data-action="terminal-stop"]').disabled,"reconcile early EOF with server status");
    tab("files").click();
    await wait(()=>document.querySelector(enter) && cwdButtonsLocked(false),"unlock after terminal EOF");
    console.log("PASS · terminal SSE ending after start reconciles exited status and unlocks cwd");
    tab("terminal").click();
    await wait(()=>document.querySelector(".artifact-term-input"),"return to terminal after EOF");
    fill(".artifact-term-input","echo started && sleep 30");
    await wait(()=>!get<HTMLButtonElement>('[data-action="terminal-run"]').disabled,"command ready");
    const composerCwd=()=>get<HTMLButtonElement>('[data-composer-action="select-cwd"]');
    submitStatus=0;
    holdSubmit=true;
    get('[data-action="terminal-run"]').click();
    await wait(()=>remoteStarts===3,"delay terminal submission");
    tab("files").click();
    await wait(()=>document.querySelector(enter),"directories during submission");
    assert.ok(cwdButtonsLocked(true),"lock all cwd actions during submission");
    get('[aria-label="关闭 Artifacts"]').click();
    await wait(()=>!document.querySelector(".artifact-panel"),"close panel before POST reaches server");
    await Bun.sleep(40);
    assert.ok(composerCwd().disabled,"empty run list cannot unlock a pending submission");
    assert.equal(submitStatus,0);
    const beforeSubmitResponse=runListReads;
    holdSubmit=false;
    releaseSubmit.resolve();
    await wait(()=>submitStatus===201 && runListReads>beforeSubmitResponse,"refresh runs after detached submission");
    assert.ok(composerCwd().disabled,"keep Composer locked after detached POST succeeds");
    get(".artifacts-toggle").click();
    await wait(()=>document.querySelector(enter),"reopen files after detached submission");
    await wait(()=>tab("terminal").querySelector(".artifact-count"),"running terminal in background");
    assert.ok(cwdButtonsLocked(true),"lock all cwd actions while running");
    assert.equal(server.store.getSession(session.id)?.remoteCwd,"~/deep");
    tab("terminal").click();
    await wait(()=>document.querySelector('.artifact-term-status[data-status="running"]'),"detached command still running");
    get('.artifact-term-status[data-status="running"]').closest("button")!.click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent?.includes("started"),"command started");
    console.log("PASS · closing the panel during POST keeps Composer locked through 201 and running");
    get('.artifact-term-status[data-status="exited"]').closest("button")!.click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent==="history" &&
      get<HTMLButtonElement>('[data-action="terminal-stop"]').disabled,"view completed task while another runs");
    tab("files").click();
    await wait(()=>document.querySelector(enter),"directories after viewing history");
    assert.ok(cwdButtonsLocked(true),"history selection cannot unlock the running workspace");
    get('[aria-label="关闭 Artifacts"]').click();
    await wait(()=>!document.querySelector(".artifact-panel"),"unmount running workspace");
    const manage=async()=>{
      buttons("管理远程主机…")[0].click();
      await wait(()=>document.querySelector(".settings-body .row-title-btn"),"host list");
    };
    assert.ok(composerCwd().disabled,"Composer stays locked with panel closed");
    await manage();
    get(".settings-body .row-title-btn").click();
    const hostNameField='.settings-body input[name="name"]';
    await wait(()=>document.querySelector(hostNameField),"rename host with running task");
    fill(hostNameField,"Renamed cloud");
    get('[data-action="save-remote-host"]').click();
    await wait(()=>document.querySelector(".breadcrumb")?.textContent?.includes("Renamed cloud"),"host renamed");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal") && !area().disabled,"close after rename");
    assert.ok(composerCwd().disabled,"renaming a host must not clear its terminal lock");
    console.log("PASS · host rename preserves the running terminal lock with panel closed");
    row(directId).click();
    await wait(()=>row(directId).classList.contains("active") && !composerCwd().disabled,"another session stays unlocked");
    row(session.id).click();
    await wait(()=>row(session.id).classList.contains("active") && !area().disabled,"return to running workspace");
    assert.ok(composerCwd().disabled,"restored session still owns its lock");
    const beforeRemount=runListReads;
    get(".artifacts-toggle").click();
    await wait(()=>document.querySelector(enter) && runListReads>beforeRemount,"remount files and refresh runs");
    assert.ok(cwdButtonsLocked(true),"remounted workspace stays locked");
    tab("terminal").click();
    await wait(()=>document.querySelector('.artifact-term-status[data-status="running"]'),"restore running task");
    get('.artifact-term-status[data-status="running"]').closest("button")!.click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent?.includes("started"),"reattach running task");
    console.log("PASS · remote cwd remains locked across history selection and panel unmount/remount");
    get('[data-action="terminal-stop"]').click();
    await wait(()=>document.querySelector('.artifact-term-status[data-status="stopped"]'),"stop in original scope");
    tab("files").click();
    await wait(()=>document.querySelector(enter) && cwdButtonsLocked(false),"unlock after stop");
    console.log("PASS · remote cwd locked during terminal submission and execution, unlocked after stop");
    tab("terminal").click();
    await wait(()=>document.querySelector(".artifact-term-input"),"terminal before background completion");
    fill(".artifact-term-input","printf waiting; while [ ! -f done ]; do sleep 0.02; done");
    await wait(()=>!get<HTMLButtonElement>('[data-action="terminal-run"]').disabled,"background command ready");
    get('[data-action="terminal-run"]').click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent==="waiting","background task started");
    get('[aria-label="关闭 Artifacts"]').click();
    await wait(()=>!document.querySelector(".artifact-panel"),"close before natural exit");
    assert.ok(composerCwd().disabled);
    root.unmount();
    const beforeReload=runListReads;
    holdReplay=true;
    root=mount();
    await wait(()=>document.querySelector(".session-item.active")?.getAttribute("data-session-id")===session.id &&
      !area().disabled && staleReplay && runListReads>beforeReload,"reload checks remote runs before opening panel");
    assert.equal(document.querySelector(".artifact-panel"),null);
    assert.ok(composerCwd().disabled,"lock while initial run status is unknown");
    holdReplay=false;
    releaseRuns.resolve();
    await wait(()=>runListReads>beforeReload+1,"continue checking running task after reload");
    assert.ok(composerCwd().disabled,"restored running task locks Composer");
    staleReplay=undefined;
    releaseRuns=Promise.withResolvers<void>();
    buttons("Renamed cloud")[0].click();
    await wait(()=>buttons("在此主机新建会话").length,"restore device selection after reload");
    console.log("PASS · App reload checks running tasks and locks Composer without ArtifactPanel");
    await Bun.write(resolve(dir,"dev/deep/done"),"");
    await wait(()=>!composerCwd().disabled,"unlock Composer on background exit without reopening");
    await rm(resolve(dir,"dev/deep/done"));
    // Client B talks to the same server without delivering its terminal events to A.
    const otherClient=async(runId?:string)=>{
      const response=await server.fetch(new Request("http://localhost/api/ext/remote-hosts/"+(runId?"stop":"run"),{
        method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({sessionId:session.id,hostId:host.id,cwd:"~/deep",...(runId?{runId}:{command:"sleep 30"})}),
      }));
      assert.equal(response.status,runId?200:201);
      const data=await response.json();
      if(runId) assert.equal(data.stopped,true);
      else assert.equal(data.status,"running");
      return data.runId;
    };
    for(const event of ["focus","visibilitychange"]){
      const runId=await otherClient();
      assert.ok(!composerCwd().disabled,"other client starts without notifying this window");
      const beforeFocus=runListReads;
      if(event==="focus") window.dispatchEvent(new window.Event(event));
      else {
        Object.defineProperty(document,"visibilityState",{configurable:true,value:"visible"});
        try { document.dispatchEvent(new window.Event(event)); }
        finally { Reflect.deleteProperty(document,"visibilityState"); }
      }
      await wait(()=>runListReads>beforeFocus+1 && composerCwd().disabled,event+" keeps polling other client's task");
      await otherClient(runId);
      await wait(()=>!composerCwd().disabled,event+" releases lock after other client stops");
    }
    console.log("PASS · focus and visible visibilitychange reconcile another client's runs with the panel closed");
    get(".artifacts-toggle").click();
    await wait(()=>document.querySelector(enter) && cwdButtonsLocked(false),"reopen after background completion");
    console.log("PASS · remote terminal lock is session-scoped and clears after exit with panel closed");
    tab("terminal").click();
    const runButton=()=>get<HTMLButtonElement>('[data-action="terminal-run"]');
    const runCommand=async(command:string)=>{
      fill(".artifact-term-input",command);
      await wait(()=>!runButton().disabled,"ready to run "+command);
      runButton().click();
    };
    await wait(()=>document.querySelector(".artifact-term-input"),"open history test terminal");
    await runCommand("printf long-running; sleep 30");
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent==="long-running","long task started");
    for(let i=1;i<=6;i++){
      await runCommand("printf short-"+i);
      await wait(()=>document.querySelector(".artifact-term-output")?.textContent==="short-"+i &&
        document.querySelector('.artifact-term-run-row.active [data-status="exited"]'),"short task "+i+" exited");
    }
    assert.equal(all('.artifact-term-run-row [data-status="exited"]').length,6);
    assert.ok(composerCwd().disabled);
    get('.artifact-term-run-row [data-status="running"]').closest("button")!.click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent==="long-running","reattach older task");
    get('[data-action="terminal-stop"]').click();
    await wait(()=>document.querySelector(".artifact-term-body > .artifact-meta")?.textContent?.includes("stopped") &&
      !composerCwd().disabled,"stop older task and unlock Composer");
    tab("files").click();
    await wait(()=>document.querySelector(enter) && cwdButtonsLocked(false),"all cwd actions unlocked after stopping older task");
    console.log("PASS · running task remains visible and stoppable after six newer completed commands");
    const externalRun=await otherClient();
    assert.ok(cwdButtonsLocked(false),"local state still idle before directory change");
    const beforeExternalPatch=patches, beforeExternalCheck=runListReads;
    get(up).click();
    await expectError("远程终端任务正在运行");
    assert.ok(runListReads>beforeExternalCheck);
    assert.equal(patches,beforeExternalPatch,"preflight blocks PATCH while another client is running");
    assert.equal(server.store.getSession(session.id)?.remoteCwd,"~/deep");
    assert.ok(cwdButtonsLocked(true));
    await otherClient(externalRun);
    await wait(()=>cwdButtonsLocked(false),"preflight lock released after other client stops");
    console.log("PASS · remote cwd preflight detects another client's running task and prevents PATCH");
    holdReplay=true;
    rerun();
    await wait(()=>staleReplay,"hold replay before cwd change");
    holdReplay=false;
    tab("files").click();
    await wait(()=>document.querySelector(enter) && cwdButtonsLocked(false),"ready to patch with replay pending");
    const beforePatch=remoteStarts;
    holdCwdPatch = true;
    get(up).click();
    await wait(()=>get<HTMLButtonElement>(up).disabled && get<HTMLButtonElement>(enter).disabled,"lock both cwd actions during patch");
    tab("terminal").click();
    await wait(()=>document.querySelector(".artifact-term-input"),"terminal during cwd patch");
    fill(".artifact-term-input","pwd");
    releaseRuns.resolve();
    await Bun.sleep(25);
    assert.equal(remoteStarts,beforePatch,"delayed replay cannot start in old cwd");
    assert.ok(staleReplay?.aborted);
    staleReplay=undefined;
    releaseRuns=Promise.withResolvers<void>();
    assert.ok(runButton().disabled);
    assert.ok(get<HTMLButtonElement>(".artifact-term-quick-btn").disabled);
    runButton().click();
    get(".artifact-term-form").dispatchEvent(new window.Event("submit",{bubbles:true,cancelable:true}));
    get(".artifact-term-quick-btn").click();
    const beforeReplay=runListReads;
    rerun();
    await Bun.sleep(25);
    assert.equal(runListReads,beforeReplay,"no replay lookup while patching cwd");
    assert.equal(remoteStarts,beforePatch,"no command submission while patching cwd");
    tab("files").click();
    await wait(()=>document.querySelector(enter),"return to files during patch");
    releaseCwdPatch.resolve();
    holdCwdPatch = false;
    await wait(()=>server.store.getSession(session.id)?.remoteCwd==="~" && document.querySelector('[data-file-path="remote.txt"]') && !area().disabled,"up to home");
    get('[data-action="remote-open-terminal"]').click();
    await wait(()=>document.querySelector(".artifact-term-input"),"open terminal from remote bar");
    fill(".artifact-term-input","pwd");
    await wait(()=>!runButton().disabled && !get<HTMLButtonElement>(".artifact-term-quick-btn").disabled,"commands enabled in new cwd");
    console.log("PASS · pending cwd PATCH blocks run, submit, quick commands and replay until the new cwd is bound");
    get('[data-action="artifact-manage-hosts"]').click();
    await wait(()=>document.querySelector(".settings-body .row-title-btn"),"artifact host settings");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal"),"close artifact settings");
    console.log("PASS · remote cwd patch, locked shortcuts, parent and remote bar actions");
    tab("changes").click();
    await wait(()=>all(".artifact-change-row").length===3, "remote untracked changes");
    const changes = all(".artifact-change-row .artifact-file-btn");
    key(changes[0], "ArrowDown");
    assert.ok(focused===changes[1]);
    key(changes[1], "ArrowUp");
    assert.ok(focused===changes[0]);
    get('.artifact-change-row [data-action="open-change-file"]').click();
    await wait(()=>document.querySelector(".artifact-preview")?.textContent?.includes("hidden-content"),"untracked file preview");
    let copiedPath = "";
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async (value:string)=>{copiedPath=value;}}});
    const copyPath = '.artifact-preview-bar [data-action="copy-file-path"]';
    try {
      get(copyPath).click();
      await wait(()=>get(copyPath).textContent==="已复制","copy preview path");
      assert.equal(copiedPath,"deep/hidden.txt");
      await Bun.sleep(2100);
      assert.equal(get(copyPath).textContent,"复制路径");
      get(copyPath).click();
      await wait(()=>get(copyPath).textContent==="已复制","copy path again");
      get('[data-file-path="remote.txt"].artifact-file-btn').click();
      await wait(()=>get(copyPath).textContent==="复制路径" && get(".artifact-preview-bar code").textContent==="remote.txt","clear copy state on file change");
    } finally {
      Reflect.deleteProperty(navigator,"clipboard");
    }
    get(".artifact-tree-dir").click();
    await wait(()=>document.querySelector('[data-file-path="deep/hidden.txt"]'),"show previous file");
    get('.artifact-file-btn[data-file-path="deep/hidden.txt"]').click();
    await wait(()=>document.querySelector(".artifact-preview")?.textContent?.includes("hidden-content"),"restore preview before search");
    key(document.body, "P", {ctrlKey:true, altKey:true});
    await wait(()=>focused===get(search),"remote search shortcut");
    await Bun.write(resolve(dir, "fail-read"), "");
    fill(search, "REMOTE-only");
    await wait(()=>document.querySelector(".artifact-error button"),"SSH search error");
    await rm(resolve(dir, "fail-read"));
    get(".artifact-error button").click();
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes("remote.txt:1"),"remote search retry");
    assert.ok(get(".artifact-search-hit").textContent?.includes("remote-only-content"));
    get(".artifact-search-hit .artifact-file-btn").click();
    await wait(()=>document.querySelector(".artifact-preview")?.textContent?.includes("remote-only-content"),"remote hit preview");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value==="@remote.txt ","mention search result");
    fill(search, "missing-content");
    await wait(()=>document.querySelector(".artifact-search-hit")===null && get(".artifact-panel").textContent?.includes("没有匹配结果"),"empty search");
    fill(search, "");
    await Bun.write(resolve(dir,"hold-read"), "");
    await type("@rem");
    await wait(()=>document.querySelector(".mention-status")?.textContent?.includes("SSH"),"loading SSH tree");
    key(area(),"Escape");
    await wait(()=>!document.querySelector(".mention-popover"),"dismiss loading");
    await Bun.write(resolve(dir,"fail-read"), "");
    await rm(resolve(dir,"hold-read"));
    await type("@remo");
    await wait(()=>document.querySelector(".mention-status")?.textContent?.includes("502"),"SSH mention error");
    key(area(),"Escape");
    await wait(()=>!document.querySelector(".mention-popover"),"dismiss error");
    await rm(resolve(dir,"fail-read"));
    const refreshFiles = () => get('.artifact-panel [title="刷新工作区"]').click();
    holdTree = true;
    await type("@old");
    await wait(()=>oldTreePending,"old autocomplete response in flight");
    await Bun.write(resolve(dir,"dev/new.txt"),"new-cache-content");
    refreshFiles();
    await type("@new");
    await wait(()=>document.querySelector('[data-mention-path="new.txt"]'),"new autocomplete response");
    const afterRefresh = reads.length;
    releaseTree.resolve();
    await Bun.sleep(30);
    await send("read @new.txt");
    assert.equal(reads.length, afterRefresh, "send uses the refreshed tree cache");
    assert.ok(runs.at(-1)?.prompt.includes("new-cache-content"), "old tree cannot replace the newer cache");

    const deepPath = "a/b/c/d/e/f/deep.txt";
    await mkdir(resolve(dir,"dev/a/b/c/d/e/f"),{recursive:true});
    const newPath = "a/b/c/d/e/f/new @file.txt";
    await Bun.write(resolve(dir,"dev",newPath),"created-after-cache");
    fill(search,"created-after-cache");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(newPath),"new file beyond cached tree");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value===`@"${newPath}" `,"insert new quoted path");
    await send(area().value.trim());
    assert.equal(reads.length, afterRefresh, "no tree refresh needed to send a selected search hit");
    assert.ok(fileReads.some(([path,status])=>path===newPath && status===200));
    assert.ok(runs.at(-1)?.prompt.includes(`<referenced_files>\n<file path="${newPath}">\ncreated-after-cache\n</file>`));

    const cachedReads = mentionTreeReads;
    const note = "a/b/c/d/e/f/notes(1)";
    await Bun.write(resolve(dir,"dev",note),"pending-draft-note");
    await Bun.write(resolve(dir,"dev",note.slice(0,-1)),"wrong-draft-note");
    const previousReplies = all(".msg-assistant").length;
    holdDraftFile = true;
    await type("first @new.txt");
    get(".composer .btn-primary").click();
    await wait(()=>!holdDraftFile && !area().value,"first draft waiting for file");
    fill(search,"pending-draft-note");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(note+":1"),"next draft hit");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value===`@"${note}" `,"insert while first draft is sending");
    releaseDraftFile.resolve();
    await wait(()=>all(".msg-assistant").length===previousReplies+1 && !document.querySelector(".msg-streaming"),"first draft done");
    assert.ok(runs.at(-1)?.prompt.includes("new-cache-content"));
    assert.equal(area().value,`@"${note}" `);
    const beforeSecond = fileReads.length;
    await send(area().value.trim());
    assert.deepEqual(fileReads.slice(beforeSecond),[[note,200]],"first send must not consume next draft's selection");
    assert.ok(runs.at(-1)?.prompt.includes(`<referenced_files>\n<file path="${note}">\npending-draft-note\n</file>`));

    fill(search,"created-after-cache");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(newPath),"select for restored draft");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value===`@"${newPath}" `,"draft before session switch");
    buttons("在此主机新建会话")[0].click();
    await wait(()=>!row(session.id).classList.contains("active") && !area().disabled && !area().value,"switch to another session");
    const beforeOther = fileReads.length;
    await send(`read @"${newPath}"`);
    assert.equal(fileReads.length,beforeOther,"the other session does not inherit the selected path");
    assert.equal(runs.at(-1)?.prompt,`read @"${newPath}"`);
    row(session.id).click();
    await wait(()=>row(session.id).classList.contains("active") && !area().disabled && area().value===`@"${newPath}" `,"restore draft");
    const beforeRestored = fileReads.length;
    await send(area().value.trim());
    assert.equal(mentionTreeReads,cachedReads,"both drafts use the original complete tree cache");
    assert.deepEqual(fileReads.slice(beforeRestored),[[newPath,200]],"restored draft keeps its explicit selection");
    assert.ok(runs.at(-1)?.prompt.includes(`<referenced_files>\n<file path="${newPath}">\ncreated-after-cache\n</file>`));
    fill(search,"pending-draft-note");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(note+":1"),"select for retry");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value===`@"${note}" `,"draft before failed read");
    await rm(resolve(dir,"dev",note));
    get(".composer .btn-primary").click();
    await expectError("404");
    assert.equal(area().value,`@"${note}" `);
    await Bun.write(resolve(dir,"dev",note),"retried-note");
    await send(area().value.trim());
    assert.ok(runs.at(-1)?.prompt.includes(`<file path="${note}">\nretried-note\n</file>`));
    console.log("PASS · explicit mentions survive a pending send and switching sessions with a cached tree");

    const pair = `@"${note}" @"${newPath}" `;
    const selectHit = async (query: string, path: string) => {
      fill(search,query);
      await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(path+":1"),"hit "+path);
      get(".artifact-search-hit .artifact-mention-btn").click();
      await wait(()=>area().value.endsWith(`@"${path}" `),"quoted hit "+path);
    };
    await selectHit("retried-note",note);
    await selectHit("created-after-cache",newPath);
    assert.equal(area().value,pair);
    get("#more-tabs .stash-btn").click();
    await wait(()=>!area().value && buttons("恢复暂存").length,"stash selected files");
    get("#more-tabs .stash-btn").click();
    await wait(()=>area().value===pair,"restore selected files");
    const checkPair = (before: number, label: string) => {
      assert.equal(mentionTreeReads,cachedReads,label+" uses the original complete cache");
      assert.deepEqual(fileReads.slice(before),[[note,200],[newPath,200]],label);
      assert.ok(runs.at(-1)?.prompt.startsWith(`<referenced_files>\n<file path="${note}">\nretried-note\n</file>\n<file path="${newPath}">\ncreated-after-cache\n</file>\n</referenced_files>`),label);
    };
    const beforeStashSend = fileReads.length;
    await send(area().value.trim());
    checkPair(beforeStashSend,"restored stash keeps both selections");
    for (const replace of [false,true]) {
      await selectHit("retried-note",note);
      await selectHit("created-after-cache",newPath);
      const beforeEof = fileReads.length;
      const users = all(".msg-user").length;
      earlyEof = Promise.withResolvers<void>();
      get(".composer .btn-primary").click();
      await wait(()=>all(".msg-user").length===users+1 && !area().value,"real user frame before EOF");
      checkPair(beforeEof,"submitted selections before EOF");
      const next = "a/b/c/d/e/f/next?";
      if (replace) {
        await Bun.write(resolve(dir,"dev",next),"newer-draft-content");
        await type("replacement ");
        await selectHit("newer-draft-content",next);
      }
      earlyEof.resolve();
      earlyEof = undefined;
      await expectError("提前结束");
      await wait(()=>!document.querySelector(".composer .btn-danger") && !area().disabled,"ready after EOF");
      assert.equal(area().value,replace ? `replacement @"${next}" ` : pair);
      const beforeRetry = fileReads.length;
      await send(area().value.trim());
      if (replace) {
        assert.deepEqual(fileReads.slice(beforeRetry),[[next,200]]);
        assert.ok(runs.at(-1)?.prompt.includes(`<file path="${next}">\nnewer-draft-content\n</file>`));
      } else checkPair(beforeRetry,"retry after EOF keeps both selections");
    }
    console.log("PASS · quoted punctuation and cached selections survive stash and early EOF without replacing a newer draft");

    const specialPaths = ["two words.txt","module@2.txt",deepPath];
    for (const path of specialPaths) await Bun.write(resolve(dir,"dev",path),"unique-match "+path);
    refreshFiles();
    fill(search,"unique-match");
    await wait(()=>all(".artifact-search-hit").length===3,"quoted and deep search results");
    for (const path of specialPaths) {
      const hit = all(".artifact-search-hit").find(hit=>hit.textContent?.includes(path + ":1"))!;
      hit.querySelector<HTMLButtonElement>(".artifact-mention-btn")!.click();
      await wait(()=>area().value.includes(path),"insert "+path);
    }
    await send(area().value.trim());
    const referenced = runs.at(-1)!.prompt;
    assert.ok(referenced.startsWith("<referenced_files>"));
    for (const path of specialPaths)
      assert.ok(referenced.includes(`<file path="${path}">\nunique-match ${path}\n</file>`),path);
    const exactPath = "a/b/c/d/e/f/notes (1)";
    const clippedPath = exactPath.slice(0,-1);
    await Bun.write(resolve(dir,"dev",exactPath),"exact-note-content");
    await Bun.write(resolve(dir,"dev",clippedPath),"wrong-note-content");
    fill(search,"exact-note-content");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes(exactPath),"deep path with closing punctuation");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value===`@"${exactPath}" `,"insert exact path");
    await send(area().value.trim());
    assert.ok(fileReads.some(([path,status])=>path===exactPath && status===200));
    assert.ok(!fileReads.some(([path])=>path===clippedPath));
    assert.ok(runs.at(-1)?.prompt.includes(`<file path="${exactPath}">\nexact-note-content\n</file>`));
    assert.ok(!runs.at(-1)?.prompt.includes("wrong-note-content"));
    fill(search,"");
    await rm(resolve(dir,"dev/a"),{recursive:true});
    refreshFiles();
    releaseTree = Promise.withResolvers<void>();
    oldTreePending = false;
    holdTree = true;
    await type("@rem");
    await wait(()=>oldTreePending,"hold autocomplete before refresh");
    await rm(resolve(dir,"dev/remote.txt"));
    await Bun.write(resolve(dir,"dev/rem-new.txt"),"updated autocomplete");
    refreshFiles();
    await wait(()=>document.querySelector('[data-mention-path="rem-new.txt"]'),"refresh open autocomplete without typing");
    assert.equal(heldTreeSignal?.aborted,true);
    releaseTree.resolve();
    await Bun.sleep(30);
    assert.ok(document.querySelector('[data-mention-path="rem-new.txt"]'));
    assert.equal(document.querySelector('[data-mention-path="remote.txt"]'),null);
    key(area(),"Escape");
    await rm(resolve(dir,"dev/rem-new.txt"));
    await Bun.write(resolve(dir,"dev/remote.txt"),"remote-only-content");
    console.log("PASS · exact quoted path, explicit hit after cached tree, refresh and cancel active autocomplete");
    for (let i=0; i<501; i++) await Bun.write(resolve(dir,"dev/pad-"+i),"");
    await symlink(resolve(dir,"ssh"),resolve(dir,"dev/outside.txt"));
    refreshFiles();
    await wait(()=>document.querySelector(".artifact-tree .artifact-file-btn") && document.querySelector(".artifact-meta .badge"),"refreshed truncated tree");
    await send("read @one.txt @two.txt @three.txt @four.txt @five.txt @deep/hidden.txt");
    assert.ok(runs.at(-1)?.prompt.includes('<file path="deep/hidden.txt">\nhidden-content'));
    for (const missing of ["one","two","three","four","five"])
      assert.ok(fileReads.some(([path,status])=>path===missing+".txt" && status===404));
    console.log("PASS · filtered tree navigation, stale cache, quoted and deep mentions, speculative miss budget");
    await send("read @deep/hidden.txt @missing.txt @not-a-file");
    assert.ok(runs.at(-1)?.prompt.includes('<referenced_files>\n<file path="deep/hidden.txt">\nhidden-content'));
    assert.ok(fileReads.some(([path,status])=>path==="missing.txt" && status===404));
    assert.ok(!fileReads.some(([path])=>path==="not-a-file"));
    const beforeDenied = runs.length;
    await type("read @outside.txt");
    get(".composer .btn-primary").click();
    await expectError("403");
    assert.equal(runs.length,beforeDenied);
    assert.equal(area().value,"read @outside.txt");
    for (let i=0; i<501; i++) await rm(resolve(dir,"dev/pad-"+i));
    refreshFiles();
    await wait(()=>document.querySelector('.artifact-file-btn[data-file-path="late.txt"]') && !document.querySelector('.artifact-meta .badge'),"restore small workspace");
    console.log("PASS · remote search, retry, keyboard navigation, untracked preview, SSH mention states and truncated tree");
    get('.artifact-file-btn[data-file-path="remote.txt"]').click();
    await wait(()=>document.querySelector(".artifact-preview")?.textContent?.includes("remote-only-content"),"remote file");
    await send("read @remote.txt");
    assert.ok(runs.at(-1)?.prompt.includes("remote-only-content"));
    const firstReads=reads.slice();
    assert.ok(firstReads.length>=2,"panel and @file tree requests are cancellable");
    fill(search,"remote-only-content");
    await wait(()=>document.querySelector(".artifact-search-hit")?.textContent?.includes("remote.txt:1"),"old host hit");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value==="@remote.txt ","old host draft");
    get("#more-tabs .stash-btn").click();
    await wait(()=>!area().value && buttons("恢复暂存").length,"stash before host change");
    get(".artifact-search-hit .artifact-mention-btn").click();
    await wait(()=>area().value==="@remote.txt ","separate active draft before host change");
    fill(search,"");
    get('.artifact-file-btn[data-file-path="late.txt"]').click();
    await wait(()=>lateFile,"hold the old host's file response");
    assert.equal(lateFile?.aborted,false);
    await manage();
    get(".settings-body .row-title-btn").click();
    await wait(()=>document.querySelector('.settings-body input[name="host"]'),"edit SSH host");
    fill('.settings-body input[name="host"]',"next");
    fill('.settings-body input[name="name"]',"Updated cloud");
    await Bun.sleep(10);
    failHostList=true;
    get('[data-action="save-remote-host"]').click();
    await wait(()=>server.store.remoteHosts.get(host.id)?.host==="next" &&
      document.querySelector(".settings-body [role=alert]")?.textContent?.includes("host list unavailable"),"PUT succeeds but host list returns 503");
    releaseFile.resolve();
    assert.ok(lateFile?.aborted,"PUT invalidates the old file request even if GET fails");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>document.querySelector('.artifact-file-btn[data-file-path="updated.txt"]'),"reload tree after host edit");
    assert.ok(get(".breadcrumb").textContent?.includes("Updated cloud"),"PUT response updates host metadata");
    failHostList=false;
    assert.equal(document.querySelector(".artifact-preview"),null);
    assert.equal(document.querySelector('[data-file-path="remote.txt"]'),null);
    assert.ok(firstReads.every(signal=>signal.aborted),"old connection reads cancelled");
    assert.equal(area().value,"@remote.txt ");
    const beforeHostSend = fileReads.length;
    await send(area().value.trim());
    assert.equal(fileReads.length,beforeHostSend,"old selection must not trigger a read on the new host");
    assert.equal(runs.at(-1)?.prompt,"@remote.txt");
    get("#more-tabs .stash-btn").click();
    await wait(()=>area().value==="@remote.txt ","restore old host stash text");
    await send(area().value.trim());
    assert.equal(fileReads.length,beforeHostSend,"stashed selection must not trigger a read on the new host");
    assert.equal(runs.at(-1)?.prompt,"@remote.txt");
    await type("read @upd");
    await wait(()=>document.querySelector('[data-mention-path="updated.txt"]'),"invalidate @file cache after host edit");
    await send("read @updated.txt");
    assert.ok(runs.at(-1)?.prompt.includes("updated-host-content"));
    console.log("PASS · host PUT cancels stale preview and reloads Files and @file despite a 503 list refresh");
    get('[data-artifact-tab="changes"]').click();
    await wait(()=>document.querySelector(".artifact-panel .artifact-empty")?.textContent?.includes("Git"),"remote changes");
    get('[data-artifact-tab="terminal"]').click();
    await wait(()=>document.querySelector(".artifact-term-input"),"remote terminal");
    fill(".artifact-term-input","printf remote-output");
    await wait(()=>!get<HTMLButtonElement>('[data-action="terminal-run"]').disabled,"remote command ready");
    get('[data-action="terminal-run"]').click();
    const finished=()=>document.querySelector(".artifact-term-output")?.textContent?.includes("remote-output") && get<HTMLButtonElement>('[data-action="terminal-stop"]').disabled;
    await wait(()=>remoteStarts===12 && finished(),"remote terminal SSE");
    rerun();
    await wait(()=>remoteStarts===13 && finished() && all(".artifact-term-run-row").length===2,"remote runLastAction");
    assert.equal(all('#backend-select optgroup[label="远程主机 Agent"] option').length,3);
    choose("#backend-select",offlineSshBackend);
    await wait(()=>server.store.getSession(session.id)?.backendId===offlineSshBackend && !area().disabled,"remote backend");
    await send("offline remote question");
    assert.equal(runs.at(-1)?.backendId,offlineSshBackend);
    assert.equal(lastReply().querySelector(".msg-body")?.textContent,"remote reply");
    choose("#backend-select","local:harness");
    await wait(()=>server.store.getSession(session.id)?.backendId==="local:harness" && !area().disabled,"return to local backend");
    console.log("PASS · SSH terminal SSE, runLastAction and remote Codex conversation");
    for(const mode of ["commit","preview"]) {
      assert.equal(tab(mode).getAttribute("data-remote-unsupported"),"true");
      tab(mode).click();
      await wait(()=>document.querySelector('[data-artifact-tab="'+mode+'"][aria-selected="true"]') && get(".artifact-panel").textContent?.includes("远程工作区暂不支持"),mode);
    }
    const cwdInput='#device-info input[aria-label="远程工作目录"]';
    const changeDefault=async(cwd:string)=>{
      await manage();
      get(".settings-body .row-title-btn").click();
      const field='.settings-body input[name="defaultCwd"]';
      await wait(()=>document.querySelector(field),"edit default directory");
      fill(field,cwd);
      await Bun.sleep(10);
      get('[data-action="save-remote-host"]').click();
      await wait(()=>document.querySelector(".settings-body .row-title-btn")?.closest(".setting-row")?.textContent?.includes(cwd),"updated directory in host list");
      get('[aria-label="关闭设置"]').click();
      await wait(()=>!document.querySelector(".settings-modal") && !buttons("在此主机新建会话")[0].disabled,"close directory settings");
    };
    const createAt=async(expected:string)=>{
      const previous=get(".session-item.active").getAttribute("data-session-id");
      buttons("在此主机新建会话")[0].click();
      await wait(()=>document.querySelector(`.session-item.active:not([data-session-id="${previous}"])`) && !area().disabled,"new remote session");
      const created=server.store.getSession(get(".session-item.active").getAttribute("data-session-id")!);
      assert.equal(created?.remoteHostId,host.id);
      assert.equal(created.remoteCwd,expected);
    };
    const originalPanel=get(".artifact-panel");
    await changeDefault("~/project");
    assert.notEqual(get(".artifact-panel"),originalPanel,"PUT advances workspace version even with the same SSH address and session path");
    await createAt("~/project");
    assert.equal(get<HTMLInputElement>(cwdInput).value,"~/project");
    assert.equal(server.store.getSession(session.id)?.remoteCwd,"~");
    fill(cwdInput,"~/custom");
    await changeDefault("~/other");
    assert.equal(get<HTMLInputElement>(cwdInput).value,"~/custom");
    await createAt("~/custom");
    const recent = '#device-info .device-recent-cwds button[title="~/project"]';
    get(recent).click();
    await wait(()=>get<HTMLInputElement>(cwdInput).value==="~/project","choose recent remote cwd");
    assert.equal(all("#device-info .menu-divider").length,2);
    assert.equal(all('#device-info button[aria-pressed="true"]').length,1);
    await createAt("~/project");
    const recentId = get(".session-item.active").getAttribute("data-session-id")!;
    await wait(()=>!composerCwd().disabled,"new session confirmed idle");
    composerCwd().click();
    await wait(()=>document.querySelector('[data-menu="cwd"] button[title="~/custom"]'),"composer recent directories");
    get('[data-menu="cwd"] button[title="~/other"]').click();
    await wait(()=>server.store.getSession(recentId)?.remoteCwd==="~/other" && !area().disabled,"composer patches host default");
    console.log("PASS · recent directories create sessions and Composer switches to host default");
    get("#device-info button").click();
    await wait(()=>!document.querySelector(cwdInput),"select local device");
    buttons("Updated cloud")[0].click();
    await wait(()=>document.querySelector<HTMLInputElement>(cwdInput)?.value==="~/other","reset override on device switch");
    row(session.id).click();
    await wait(()=>row(session.id).classList.contains("active") && !area().disabled,"restore original remote session");
    console.log("PASS · new sessions follow edited host defaults, preserve manual directories and reset on device switch");
    const temporary=server.store.remoteHosts.create({name:"Temporary cloud",host:"dev",defaultCwd:"~"});
    await manage();
    buttons("刷新").find(b=>b.closest(".settings-body"))!.click();
    const device=(name:string)=>buttons(name).find(b=>b.closest("#device-info"));
    await wait(()=>device(temporary.name),"second host in sidebar");
    device(temporary.name)!.click();
    await wait(()=>device(temporary.name)?.getAttribute("aria-pressed")==="true","select host to delete");
    delayedDelete=temporary.id;
    buttons(temporary.name).find(b=>b.closest(".settings-body"))!.closest(".setting-row")!
      .querySelector<HTMLButtonElement>('[data-action="delete-remote-host"]')!.click();
    await wait(()=>document.querySelector(".inline-confirm"),"confirm delayed deletion");
    assertNoCurtain(".settings-modal button", ".inline-confirm button");
    get('.inline-confirm [data-action="confirm-reset"]').click();
    await wait(()=>deletePending,"DELETE completed on server");
    device("Updated cloud")!.click();
    await wait(()=>document.querySelector<HTMLInputElement>(cwdInput)?.value==="~/other","switch while DELETE pending");
    fill(cwdInput,"~/changed");
    await wait(()=>get<HTMLInputElement>(cwdInput).value==="~/changed","override new host cwd");
    releaseDelete.resolve();
    await wait(()=>!device(temporary.name) && all(".settings-body .row-title-btn").length===1,"deleted host removed");
    assert.equal(device("Updated cloud")!.getAttribute("aria-pressed"),"true");
    assert.equal(get<HTMLInputElement>(cwdInput).value,"~/changed");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal"),"close after delayed deletion");
    console.log("PASS · delayed DELETE preserves the newly selected host and cwd override");
    get('[data-artifact-tab="terminal"]').click();
    await wait(()=>all(".artifact-term-run-row").length===2,"restore remote history");
    holdReplay=true;
    rerun();
    await wait(()=>staleReplay,"hold remote replay");
    get('[data-artifact-tab="preview"]').click();
    await wait(()=>get('[data-artifact-tab="preview"]').getAttribute("aria-selected")==="true","preview before unbind");
    await manage();
    get('[data-action="delete-remote-host"]').click();
    await wait(()=>document.querySelector(".inline-confirm"),"remove host");
    failHostList=true;
    get('.inline-confirm [data-action="confirm-reset"]').click();
    await wait(()=>!document.querySelector(".session-remote-tag") && !server.store.getSession(session.id)?.remoteHostId,"remote to local");
    await wait(()=>document.querySelector(".settings-body [role=alert]")?.textContent?.includes("host list unavailable"),"DELETE succeeds but host list returns 503");
    assert.equal(get("#device-info button").getAttribute("aria-pressed"),"true");
    assert.equal(document.querySelector(cwdInput),null);
    assert.equal(buttons("Updated cloud").filter(b=>b.closest("#device-info")).length,0);
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal"),"close failed host list");
    document.dispatchEvent(new window.KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true,cancelable:true}));
    await wait(()=>document.querySelector('[data-item-id="action:remote-hosts"]'),"palette after deletion");
    assert.equal(document.querySelector('[data-item-id="remote-host:'+host.id+'"]'),null);
    assert.ok(!all(".command-palette-group").some(group=>group.textContent==="远程主机"));
    console.log("PASS · DELETE plus failed host refresh clears device selection and palette");
    failHostList=false;
    get('[data-item-id="action:remote-hosts"]').click();
    await wait(()=>document.querySelector(".settings-body .artifact-empty")?.textContent?.includes("~/.ssh/config"),"host empty state");
    get('[aria-label="关闭设置"]').click();
    await wait(()=>!document.querySelector(".settings-modal"),"close host manager");
    assert.ok(staleReplay?.aborted,"workspace change cancels remote history lookup");
    releaseRuns.resolve();
    await Bun.sleep(25);
    assert.equal(remoteStarts,13);
    assert.deepEqual(local,[]);
    assert.equal(get('[data-artifact-tab="preview"]').getAttribute("aria-selected"),"true");
    get('[data-artifact-tab="terminal"]').click();
    await wait(()=>document.querySelector(".artifact-term-input"),"local terminal");
    fill(".artifact-term-input","echo local-replay");
    await wait(()=>!get<HTMLButtonElement>('[data-action="terminal-run"]').disabled,"local command ready");
    get('[data-action="terminal-run"]').click();
    await wait(()=>document.querySelector(".artifact-term-output")?.textContent?.includes("local-replay"),"seed local history");
    const starts=()=>local.filter(url=>url==="/api/ext/workspace-runner/run").length;
    assert.equal(starts(),1);
    rerun();
    await wait(()=>starts()===2 && document.querySelector(".artifact-term-output")?.textContent?.includes("local-replay"),"local replay once");
    get(".studio-toggle").click();
    await wait(()=>!document.querySelector(".artifact-panel"),"unmount local terminal");
    get(".studio-toggle").click();
    await wait(()=>document.querySelector(".artifact-term-run-row"),"restore history without rerunning");
    assert.equal(starts(),2);
    get('[data-composer-action="select-cwd"]').click();
    await wait(()=>document.querySelector(".workspace-cwd-input"),"edit local cwd");
    fill(".workspace-cwd-input",dir);
    await Bun.sleep(10);
    buttons("保存目录")[0].click();
    const newLists=()=>local.filter(url=>url.startsWith("/api/ext/workspace-runner/list?") && new URL(url,"http://localhost").searchParams.get("cwd")===dir);
    await wait(()=>newLists().length,"new workspace history");
    assert.equal(newLists().length,1,"only the normal terminal list fetch, no replay lookup");
    assert.equal(starts(),2);
    tab("files").click();
    await wait(()=>document.querySelector(dirTerminal),"local directory actions");
    assert.equal(document.querySelector(enter),null);
    const localDev = all(".artifact-tree-dir-row").find(el=>el.querySelector(".artifact-name")?.textContent==="dev/")!;
    localDev.querySelector<HTMLButtonElement>('[data-action="dir-terminal"]')!.click();
    await wait(()=>document.querySelector<HTMLInputElement>(".artifact-term-input")?.value==="cd './dev' && ","local cd prefix");
    assert.equal(starts(),2);
    console.log("PASS · remote device, session binding, Files, @file, Changes and local execution guards");
  } finally {
    for (const proto of prototypes) Reflect.deleteProperty(proto,"focus");
    await rm(resolve(dir,"hold-read"), {force:true});
    offlineSshBackend=undefined;
    releaseCwdPatch.resolve();
    releaseSubmit.resolve();
    releaseRuns.resolve();
    releaseDelete.resolve();
    releaseTree.resolve();
    releaseDraftFile.resolve();
    earlyEof?.resolve();
    releaseFile.resolve();
    root.unmount();
    intercept=undefined;
    await server.close();
    await rm(dir,{recursive:true,force:true});
  }
}

// R19 · isolate settings and drafts from prior workbench fixtures.
{
  const oldKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const settingsApp = await createVidecyApp({
    cwd: process.cwd(),
    pluginsDir: resolve("plugins"),
    dbPath: ":memory:",
    watchPlugins: false,
  });
  const snapshot = async () => (await settingsApp.fetch(new Request("http://localhost/api/settings"))).json();
  const gate = Promise.withResolvers<void>();
  const initial = await snapshot();
  let firstSettingsRead = true;
  persistent.clear();
  storage.clear();
  const credentials = [crypto.randomUUID(), crypto.randomUUID()];
  intercept = async (url, init) => {
    if (url === "/api/settings" && firstSettingsRead) {
      firstSettingsRead = false;
      await gate.promise;
      return Response.json(initial);
    }
    const res = await settingsApp.fetch(new Request("http://localhost" + url, init));
    if (url.startsWith("/api/settings/")) {
      const text = await res.clone().text();
      for (const value of credentials) assert.ok(!text.includes(value));
    }
    return res;
  };
  function key(target: string, key: string, mods: Partial<KeyboardEvent> = {}) {
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(event, { key, ...mods });
    get(target).dispatchEvent(event);
    return event;
  }
  async function fill(selector: string, value: string) {
    const input = get<HTMLInputElement>(selector);
    const proto = input.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await Bun.sleep(10);
  }
  const chat = ".composer textarea";
  const modal = '.settings-modal[role="dialog"][aria-modal="true"]';
  const tab = async (name: string) => {
    get('[data-settings-tab="' + name + '"]').click();
    await wait(() => document.querySelector('.settings-body[data-section="' + name + '"]'), "settings " + name);
  };
  const singleDialog=()=>assert.equal(all('[role="dialog"][aria-modal="true"]').length,1);
  async function drill(id="api:deepseek"){
    const selector='[data-open-provider="'+id+'"]';
    await wait(()=>document.querySelector(selector),"provider list");
    get(selector).click();
    await wait(()=>document.querySelector('[data-provider="'+id+'"]'),"drill "+id);
    singleDialog();
  }
  async function backLevel(){
    key(modal,"Escape");
    await wait(()=>!document.querySelector("[data-breadcrumb]"),"back to list");
    singleDialog();
  }
  async function confirmAction(name:string){
    action(name);
    await wait(()=>document.querySelector(".inline-confirm"),"confirm "+name);
    singleDialog();
    get('.inline-confirm [data-action="confirm-reset"]').click();
  }
  async function addHook(){
    action("add-hook");
    await wait(()=>document.querySelector('.settings-body [name="promptText"]'),"hook editor");
    singleDialog();
  }
  const saved = () => !document.querySelector('.settings-body[aria-busy="true"]');
  const action = (name: string) => get('.settings-body [data-action="' + name + '"]').click();
  let root = mount();
  try {
    await wait(
      () => document.querySelector(chat) && !area().disabled && all("#backend-select option").length > 2,
      "R19 bootstrap",
    );
    get(".theme-toggle").click();
    await wait(() => document.documentElement.getAttribute("data-theme") === "dark", "early toggle");
    gate.resolve();
    key(chat, ",", { ctrlKey: true });
    await wait(() => document.querySelector(modal + " select"), "Ctrl+, opens settings");
    assert.equal(all("[data-settings-tab]").length, 25);
    assert.equal(all(".settings-nav-more [data-settings-tab]").length,11);
    function togglePhase5(name: string) {
      const box = get<HTMLInputElement>('input[name="' + name + '"]');
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked")!.set!.call(box, !box.checked);
      box.dispatchEvent(new window.Event("click", { bubbles: true }));
    }
    assert.match(get(".settings-body").textContent!, /Windows 桌面端专属/);
    assert.ok(document.querySelector('fieldset[disabled] input[name="launchAtLogin"]'));
    await tab("remoteHosts");
    action("add-remote-host");
    await wait(() => document.querySelector('.settings-body input[name="host"]'), "SSH editor");
    await fill('.settings-body input[name="name"]', "Test cloud");
    await fill('.settings-body input[name="host"]', "dev.local");
    action("save-remote-host");
    await wait(() => document.querySelector("#device-info")?.textContent?.includes("Test cloud") && saved(), "host switcher refresh");
    await wait(() => document.querySelector('[data-action="delete-remote-host"]'), "host list");
    await confirmAction("delete-remote-host");
    await wait(() => !get("#device-info").textContent?.includes("Test cloud") && saved(), "host removed");
    await tab("network");
    togglePhase5("preferIpv4");
    await wait(
      () => settingsApp.store.getSetting<any>("settings:network")?.preferIpv4 && saved(),
      "Phase 5 IPv4 persisted",
    );
    togglePhase5("preferIpv4");
    await wait(
      () => !settingsApp.store.getSetting<any>("settings:network")?.preferIpv4 && saved(),
      "IPv4 restored",
    );
    await tab("data");
    await wait(() => document.querySelector("[data-storage]"), "Phase 5 DB stats");
    action("prune-preview");
    await wait(() => get(".settings-body").textContent!.includes("符合条件"), "dry-run");
    singleDialog();
    await tab("secrets");
    assert.ok(document.querySelector("[data-secret-backend]"));
    const previousBridge = window.__VIDECY_DESKTOP__;
    const synced: boolean[] = [];
    window.__VIDECY_DESKTOP__ = {
      isDesktop: true,
      platform: "windows",
      syncSettings: async (s: any) => {
        synced.push(s.launchAtLogin);
      },
    };
    await tab("general");
    togglePhase5("launchAtLogin");
    await wait(
      () => saved() && synced[0] && settingsApp.store.getSetting<any>("settings:desktop")?.launchAtLogin,
      "native bridge sync",
    );
    togglePhase5("launchAtLogin");
    await wait(() => saved() && synced[1] === false, "desktop toggle restored");
    window.__VIDECY_DESKTOP__ = previousBridge;
    console.log("PASS · Phase 5 · 25/11 tabs, network, storage, pruning, encryption, Windows bridge");

    assert.deepEqual(all('select[name="defaultBackendId"] optgroup').map(el=>el.getAttribute("label")),["local","api","cli","acp"]);
    const search = '[data-action="settings-search"]';
    const indexed = settingsApp.store.createMemory({ title: "index", content: "test", scope: "global", pinned: false, tags: [] });
    const digest = new Bun.CryptoHasher("sha256").update("index\ntest").digest("hex");
    settingsApp.store.memoryEmbeddings.upsert(indexed.id, initial.memory.embeddingModel, digest, new Float32Array([1]));
    for (const [name,item,plugin,loaded] of [
      ["people","people","people-notes",'input[placeholder="搜索姓名、角色或渠道身份"]'],
      ["channels","channels.showInSidebar","channel-bridge",'input[name="showInSidebar"]'],
      ["personalAgent","personalAgent.enabled","personal-agent",'input[name="enabled"]'],
      ["imageGen","imageGen.defaultModel","image-gen",'select[name="aspectRatio"]'],
      ["memory","memory.sleepEnabled","memory-maintenance",'input[name="sleepEnabled"]'],
    ]) {
      if(name!=="memory") assert.equal(document.querySelector('[data-settings-tab="'+name+'"]'),null);
      await fill(search,item);
      get('[data-setting-result="'+item+'"]').click();
      const enable='[data-enable-plugin="'+plugin+'"]';
      await wait(()=>document.querySelector(enable)&&saved(),"gate "+name);
      singleDialog();
      get(enable).click();
      await wait(()=>saved()&&document.querySelector(".settings-body "+loaded),"enable "+name);
      assert.ok(document.querySelector('.settings-nav-more [data-settings-tab="'+name+'"]'));
      singleDialog();
      if(name==="channels"){
        togglePhase5("allowTools");
        await wait(()=>document.querySelector(".inline-confirm"),"channel tool warning");
        singleDialog();
        assert.equal((await snapshot()).channels.allowTools,false);
        get('.inline-confirm [data-action="confirm-reset"]').click();
        await wait(()=>saved()&&settingsApp.store.getSetting<any>("settings:channels")?.allowTools,"confirm channel tools");
        togglePhase5("allowTools");
        await wait(()=>saved()&&settingsApp.store.getSetting<any>("settings:channels")?.allowTools===false,"disable channel tools");
      }else if(name==="personalAgent"){
        assert.equal(all('.settings-body select[name^="permission-"]').length,5);
        for(const enabled of [true,false]){
          togglePhase5("enabled");
          await wait(()=>saved()&&settingsApp.store.getSetting<any>("settings:personalAgent")?.enabled===enabled,"toggle agent");
        }
      }
    }
    const indexText = () => get(".settings-body").textContent!;
    await wait(() => indexText().includes("索引 1 / 1 · 待重建 0"), "current index");
    const embeddingField = 'input[name="embeddingModel"]';
    await fill(embeddingField, "other-model");
    get(embeddingField).dispatchEvent(new window.Event("focusout", { bubbles: true }));
    await wait(() => saved() && indexText().includes("索引 0 / 1 · 待重建 1"), "stale model index");
    get('[data-setting="memory.embeddingModel"] [data-action="reset-setting"]').click();
    await wait(() => saved() && indexText().includes("索引 1 / 1 · 待重建 0"), "restored model index");
    settingsApp.store.deleteMemory(indexed.id);
    console.log("PASS · Phase 6 · five plugin gates, live tabs, channel confirmation and agent permissions");
    await tab("general");
    for (const label of ["Git","网络搜索","插件"]) {
      await fill(search,label);
      await wait(()=>get<HTMLDetailsElement>(".settings-nav-more").open&&document.querySelector("[data-setting-result]"),label);
      singleDialog();
    }
    await fill(search,"温度");
    assert.ok(document.querySelector('[data-setting-result="chat.temperature"]'));
    await fill(search,"zzz-none");
    assert.match(get(".settings-body").textContent!,/未找到/);
    key(search,"Escape");
    await wait(()=>get<HTMLInputElement>(search).value==="" && document.querySelector(modal),"clear search first");
    const skillsRoot = await mkdtemp(resolve(tmpdir(), "videcy-skills-ui-"));
    try {
      await Bun.write(resolve(skillsRoot, "phase-three/SKILL.md"), "offline skill");
      await settingsApp.pluginHost.setPluginConfig("user:local-skills", { dirs: [skillsRoot] });
      const fixture = async (path: string, body: object) => {
        const res = await settingsApp.fetch(
          new Request("http://localhost/api/" + path, { method: "POST", body: JSON.stringify(body) }),
        );
        assert.equal(res.status, 201, path);
      };
      await fixture("projects", { name: "离线项目", path: skillsRoot });
      await fixture("ext/scheduler/jobs", {
        sessionId: settingsApp.store.listSessions()[0]!.id,
        name: "离线任务",
        prompt: "demo",
        intervalSeconds: 600,
        enabled: false,
      });
      for (const [page, label] of [
        ["agents", "独立评审"],
        ["projects", "注册项目"],
        ["projects", "离线项目"],
        ["skills", "phase-three"],
        ["mcp", "添加服务器"],
        ["mcp", "JSON 导入"],
        ["mcp", "filesystem"],
        ["plugins", "配置"],
        ["scheduler", "新建任务"],
        ["scheduler", "离线任务"],
        ["git", ""],
        ["webSearch", ""],
      ]) {
        await tab(page);
        singleDialog();
        if (!label) {
          assert.ok(document.querySelector(".settings-body [data-setting]"));
          continue;
        }
        if (label === "filesystem")
          all(".settings-body button")
            .find((b) => b.textContent === "常用模板")!
            .click();
        if (page === "plugins") await fill('.settings-body input[placeholder="搜索插件"]', "user:local-skills");
        const button = () => all(".settings-body button").find((b) => b.textContent?.trim() === label);
        await wait(button, "Phase 3 " + label);
        button()!.click();
        await wait(() => document.querySelector("[data-breadcrumb]"), "breadcrumb " + label);
        singleDialog();
        if (label === "filesystem") assert.equal(get<HTMLInputElement>(".settings-body input").value, "filesystem");
        if (page === "plugins") {
          assert.deepEqual(
            JSON.parse(get<HTMLTextAreaElement>('.settings-body textarea[aria-label="配置 JSON"]').value).dirs,
            [skillsRoot],
          );
          assert.equal(get<HTMLTextAreaElement>(".settings-body .setting-row textarea").value, skillsRoot);
        }
        await backLevel();
      }
      await tab("agents");
      await wait(() => all(".settings-body button").some((b) => b.textContent === "删除"), "expert list");
      all(".settings-body button")
        .find((b) => b.textContent === "删除")!
        .click();
      await wait(() => document.querySelector(".inline-confirm"), "inline preset deletion");
      singleDialog();
      key(modal, "Escape");
      await wait(() => !document.querySelector(".inline-confirm"), "dismiss deletion");
      singleDialog();
      console.log("PASS · Phase 4 · 25 tabs, More search, eight pages, breadcrumbs, single dialog, inline confirmation");
    } finally {
      await settingsApp.pluginHost.setPluginConfig("user:local-skills", {});
      await rm(skillsRoot, { recursive: true, force: true });
    }
    await tab("appearance");
    assert.deepEqual(all('select[name="fontSize"] option').map(node=>node.textContent),["小 · 14px","中 · 15px","大 · 16px"]);
    assert.equal(document.documentElement.getAttribute("data-theme"), "dark");
    choose('.settings-body select[name="theme"]', "light");
    await wait(()=>saved()&&document.documentElement.getAttribute("data-theme")==="light","apply light");
    for (const [name, value, attr] of [
      ["theme", "dark", "theme"],
      ["density", "compact", "density"],
      ["fontSize", "lg", "font-size"],
    ]) {
      choose('.settings-body select[name="' + name + '"]', value);
      await wait(() => saved() && document.documentElement.getAttribute("data-" + attr) === value, "apply " + name);
    }
    await tab("general");
    choose('.settings-body select[name="defaultBackendId"]', "api:openai");
    await wait(
      () => saved() && settingsApp.store.getSetting<any>("settings:general")?.defaultBackendId === "api:openai",
      "save default",
    );
    assert.deepEqual((await snapshot()).general, {
      theme: "dark",
      density: "compact",
      fontSize: "lg",
      defaultBackendId: "api:openai",
      confirmSessionDelete: true,
      language:"zh-CN",translateTargetLanguage:"auto",autoResumeRateLimit:false,
      recapOnReturn:false,recapAwayMinutes:30,
    });
    key(modal, "Escape");
    await wait(() => !document.querySelector(modal), "close settings");
    get("[data-action=new-session]").click();
    await wait(
      () => get<HTMLSelectElement>("#model-picker #backend-select").value === "api:openai" && !area().disabled,
      "new with configured backend",
    );
    get(".settings-toggle").click();
    await wait(() => document.querySelector(modal), "gear opens settings");
    await tab("keybindings");
    for (const shortcut of [
      "⌘K",
      "⌘,",
      "⌘⇧F",
      "⌘B",
      "⌘⌥⇧A",
      "⌘⇧I",
      "⌘⇧E",
      "⌘S",
      "⌘⇧P",
      "Enter",
      "Shift+Enter",
      "@",
      "/",
      "Esc",
    ]) {
      assert.ok(get(".settings-body").textContent?.includes(shortcut), shortcut);
    }
    get(".settings-backdrop").click();
    await wait(() => !document.querySelector(modal), "backdrop closes settings");
    get(".command-palette-trigger").click();
    await wait(() => all(".command-palette-group").length === 5, "R19 palette groups");
    get('[data-item-id="action:settings"]').click();
    await wait(
      () => document.querySelector(modal) && !document.querySelector(".command-palette"),
      "palette settings action",
    );
    key(modal, "k", { metaKey: true });
    await wait(() => document.querySelector(".command-palette"), "palette over settings");
    assert.equal(all('[role="dialog"][aria-modal="true"]').length,1);
    key(".command-palette-input", "Escape");
    await wait(() => !document.querySelector(".command-palette"), "close topmost");
    assert.ok(document.querySelector(modal));
    console.log("PASS · R19 settings entry points, modal order, keybindings, appearance race and default backend");

    await tab("providers");
    await fill('[data-action="provider-search"]',"deepseek");
    assert.ok(!document.querySelector('[data-open-provider="api:openai"]'));
    await fill('[data-action="provider-search"]',"");
    assert.ok(document.querySelector('[data-open-provider="api:openai"]'));
    for(const kind of ["api","acp"]){
      action("new-"+kind);
      await wait(()=>document.querySelector('[data-provider="new-'+kind+'"]'),"new provider");
      singleDialog();
      await backLevel();
    }
    await drill();
    const deepseek = '[data-provider="api:deepseek"] ';
    const keyField = deepseek + 'input[name="apiKey"]';
    const available = () => get('#backend-select option[value="api:deepseek"]').textContent?.startsWith("●");
    assert.equal(available(), false);
    assert.equal(get(keyField).getAttribute("type"), "password");
    await fill(deepseek + 'input[name="baseUrl"]', "http://localhost:1234/v1/");
    await fill(deepseek + 'input[name="defaultModel"]', "r19-model");
    await fill(keyField, credentials[0]!);
    action("save-provider");
    await wait(() => saved() && available() && !get<HTMLInputElement>(keyField).value, "provider live refresh");
    assert.ok(get(deepseek.trim()).textContent?.includes("••••"));
    const view = (await snapshot()).providers.find((p: { id: string }) => p.id === "api:deepseek");
    assert.equal(view.baseUrl, "http://localhost:1234/v1");
    assert.equal(view.defaultModel, "r19-model");
    action("reset-url");
    await wait(
      () => get<HTMLInputElement>(deepseek + 'input[name="baseUrl"]').value !== view.baseUrl && saved(),
      "reset URL",
    );
    const defaultUrl = initial.providers.find((p: { id: string }) => p.id === "api:deepseek").baseUrl;
    assert.equal(get<HTMLInputElement>(deepseek + 'input[name="baseUrl"]').value, defaultUrl);
    await fill(deepseek + 'input[name="defaultModel"]', "r19-after-reset");
    action("save-provider");
    const storedProvider = () => settingsApp.store.getSetting<any>("settings:providers")["api:deepseek"];
    await wait(() => saved() && storedProvider().defaultModel === "r19-after-reset", "save after URL reset");
    assert.equal(storedProvider().baseUrl, undefined);
    assert.ok(available());
    await confirmAction("clear-key");
    await wait(() => saved() && !available(), "provider cleared");

    await tab("secrets");
    const secretInput = '.settings-body input[name="value"]';
    assert.equal(get(secretInput).getAttribute("type"), "password");
    await fill('.settings-body input[name="key"]', "R19_DEPLOY");
    await fill(secretInput, credentials[1]!);
    action("save-secret");
    await wait(
      () => document.querySelector('[data-secret="R19_DEPLOY"]') && !get<HTMLInputElement>(secretInput).value,
      "write secret",
    );
    const secretMetadata = (await snapshot()).secrets[0];
    assert.deepEqual(secretMetadata, {
      key: "R19_DEPLOY", updatedAt: secretMetadata.updatedAt, encrypted: true, decryptError: false,
    });
    assert.ok(Number.isSafeInteger(secretMetadata.updatedAt));
    assert.ok(!JSON.stringify(secretMetadata).includes("enc:v1:"));
    assert.ok(!JSON.stringify(secretMetadata).includes(credentials[1]!));
    await fill('.settings-body input[name="key"]', "R19_DEPLOY");
    await fill(secretInput, credentials[1]!);
    await fill('.settings-body input[name="note"]',"CI 备注");
    action("save-secret");
    await wait(()=>get('[data-secret="R19_DEPLOY"]').textContent?.includes("CI 备注") && saved(),"secret note");
    assert.equal((await snapshot()).secrets[0].note,"CI 备注");
    for (const value of credentials) {
      assert.ok(!document.body.innerHTML.includes(value));
      assert.ok(!JSON.stringify([...persistent, ...storage]).includes(value));
    }
    await tab("memory");
    const field = (name:string) => '.settings-body [name="' + name + '"]';
    await fill(field("title"),"R21 memory");
    await fill(field("content"),"offline recall");
    await fill(field("tags"),"Demo, test");
    action("save-memory");
    await wait(() => saved() && document.querySelector("[data-memory]"),"create memory");
    const memory = settingsApp.store.listMemories()[0]!;
    assert.deepEqual(memory.tags,["demo","test"]);
    await fill(field("q"),"unmatched");
    await wait(() => !document.querySelector("[data-memory]"),"filter out memory");
    await fill(field("q"),"DEMO");
    await wait(() => document.querySelector("[data-memory]"),"search tag");
    action("edit-memory");
    await wait(() => get<HTMLInputElement>(field("title")).value === memory.title,"edit memory");
    await fill(field("content"),"updated recall");
    action("save-memory");
    await wait(() => saved() && get("[data-memory]").textContent?.includes("updated recall"),"update memory");
    for (const pinned of [true,false]) {
      action("pin-memory");
      await wait(() => saved() && settingsApp.store.getMemory(memory.id)?.pinned === pinned,"toggle memory pin");
    }
    await confirmAction("delete-memory");
    await wait(() => saved() && !document.querySelector("[data-memory]") && settingsApp.store.countMemories()===0,"delete memory");

    await tab("hooks");
    await addHook();
    await fill(field("name"),"R21 prompt");
    await fill(field("promptText"),"readonly test");
    action("save-hook");
    await wait(() => saved() && document.querySelector("[data-hook]"),"create hook");
    action("edit-hook");
    await wait(() => document.querySelector<HTMLInputElement>(field("name"))?.value==="R21 prompt","edit hook");
    await fill(field("name"),"Edited prompt");
    action("save-hook");
    await wait(() => saved() && get("[data-hook]").textContent?.includes("Edited prompt"),"update hook");
    for (const enabled of [false,true,false]) {
      action("toggle-hook");
      await wait(() => saved() && settingsApp.store.listHooks()[0]?.enabled===enabled,"toggle hook");
    }
    action("test-hook");
    await wait(() => saved() && get("[data-hook-logs]").textContent?.includes("readonly test"),"test disabled injection");
    await confirmAction("delete-hook");
    await wait(() => saved() && !document.querySelector("[data-hook]"),"delete injection");
    await addHook();
    await fill(field("name"),"R21 command");
    choose(field("event"),"after_run");
    await wait(() => document.querySelector(field("command")),"switch to command");
    assert.ok(get<HTMLOptionElement>(field("actionType")+' option[value="inject_prompt"]').disabled);
    await fill(field("command"),"echo "+credentials[1]);
    action("save-hook");
    await wait(() => saved() && document.querySelector("[data-hook]"),"create command");
    action("edit-hook");
    await wait(() => document.querySelector<HTMLInputElement>(field("name"))?.value === "R21 command","edit command");
    assert.ok(get<HTMLTextAreaElement>(field("command")).value.includes("[REDACTED]"));
    await fill(field("name"),"Renamed command");
    action("save-hook");
    await wait(() => saved() && get("[data-hook]").textContent?.includes("Renamed command"),"rename command");
    assert.ok(settingsApp.store.listHooks()[0]?.command === "echo "+credentials[1],"rename preserves masked command");
    action("test-hook");
    await wait(() => saved() && get("[data-hook-logs]").textContent?.includes("[REDACTED]"),"redacted test log");
    assert.ok(!get(".settings-body").textContent?.includes(credentials[1]!));
    assert.equal(settingsApp.store.listHookLogs()[0]?.status,"ok");
    await confirmAction("delete-hook");
    await wait(() => saved() && !document.querySelector("[data-hook]") && !settingsApp.store.countHooks(),"delete command");
    console.log("PASS · R21 Memory CRUD, search, pin, Hooks editing, toggling, testing and redacted logs");
    await tab("secrets");
    action("delete-secret");
    await wait(() => !document.querySelector('[data-secret="R19_DEPLOY"]'), "delete secret");
    assert.deepEqual((await snapshot()).secrets, []);
    console.log("PASS · R19 live providers, write-only secrets and browser storage isolation");

    await tab("prompts");
    await fill('.settings-body input[name="name"]', "/Review");
    await fill('.settings-body input[name="title"]', "Code review");
    await fill('.settings-body input[name="description"]', "inspect");
    await fill('.settings-body textarea[name="content"]', "Review my code");
    action("save-prompt");
    await wait(() => document.querySelector('[data-prompt="review"]'), "create template");
    action("edit-prompt");
    await wait(() => get<HTMLInputElement>('.settings-body input[name="name"]').value === "review", "edit template");
    await fill('.settings-body textarea[name="content"]', "Check the diff");
    action("save-prompt");
    await wait(
      () => settingsApp.store.getSetting<any[]>("settings:prompts")?.[0]?.content === "Check the diff" && saved(),
      "update template",
    );
    let focused = false;
    const focus = area().focus;
    Object.defineProperty(area(), "focus", {
      configurable: true,
      value: () => {
        focused = true;
        focus.call(area());
      },
    });
    action("insert-prompt");
    await wait(() => focused, "focus composer after insert");
    Reflect.deleteProperty(area(), "focus");
    await wait(() => !document.querySelector(modal) && area().value === "Check the diff", "insert from modal");
    const count = runs.length;
    for (const accept of ["Enter", "Tab"]) {
      await type("before /rev");
      assert.ok(document.querySelector('.prompt-popover[role="listbox"]'));
      key(chat, "ArrowDown");
      key(chat, accept);
      await wait(
        () => area().value === "before Check the diff" && !document.querySelector(".prompt-popover"),
        "complete " + accept,
      );
      assert.equal(runs.length, count);
    }
    await type("/rev");
    get(".cmd-pill").click();
    await wait(() => !document.querySelector(".prompt-popover"), "command replaces completion draft");
    await type("/inspect");
    assert.ok(document.querySelector(".prompt-popover"));
    key(chat, "Escape");
    await wait(() => !document.querySelector(".prompt-popover"), "dismiss completion");
    choose("#model-picker #backend-select", "local:harness");
    await wait(
      () => !area().disabled && get<HTMLSelectElement>("#model-picker #backend-select").value === "local:harness",
      "offline slash backend",
    );
    await type("/help");
    assert.equal(document.querySelector(".prompt-popover"), null);
    key(chat, "Enter");
    await wait(
      () =>
        runs.length === count + 1 && document.querySelector(".messages")?.textContent?.includes("Mounted Slash Commands"),
      "slash command",
    );
    key(chat, "Unidentified", { metaKey: true, code: "Comma" });
    await wait(() => document.querySelector(modal), "Cmd+Comma");
    await tab("prompts");
    action("delete-prompt");
    await wait(() => !document.querySelector('[data-prompt="review"]'), "delete template");
    assert.deepEqual((await snapshot()).prompts, []);
    console.log("PASS · R19 prompt CRUD, insert, Enter/Tab completion, Escape and /help dispatch");
    await tab("appearance");
    const settingsFetch = intercept!;
    const delayed = Promise.withResolvers<void>();
    const savedFont = Promise.withResolvers<void>();
    intercept = async (url, init) => {
      const response = await settingsFetch(url, init)!;
      if (url === "/api/settings/general" && JSON.parse(String(init?.body)).fontSize) {
        savedFont.resolve();
        await delayed.promise;
      }
      return response;
    };
    choose('.settings-body select[name="fontSize"]', "sm");
    await savedFont.promise;
    key(modal, "Escape");
    await wait(() => !document.querySelector(modal), "close during save");
    get(".theme-toggle").click();
    await wait(() => document.documentElement.getAttribute("data-theme") === "light", "theme after pending font save");
    delayed.resolve();
    await wait(() => document.documentElement.getAttribute("data-font-size") === "sm", "late font change applied");
    assert.equal(document.documentElement.getAttribute("data-theme"), "light");
    assert.equal((await snapshot()).general.theme, "light");
    get(".settings-toggle").click();
    await wait(() => document.querySelector(modal + " select"), "reopen settings after late save");
    await tab("appearance");
    assert.equal(get<HTMLSelectElement>('.settings-body select[name="theme"]').value, "light");
    console.log("PASS · R19 late font response preserves a newer theme and merges the font change");

    const firstSave = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    intercept = async (url, init) => {
      const response = await settingsFetch(url, init)!;
      if (url === "/api/settings/general" && JSON.parse(String(init?.body)).fontSize === "md") {
        firstSave.resolve();
        await releaseSave.promise;
      }
      return response;
    };
    choose('.settings-body select[name="fontSize"]', "md");
    await firstSave.promise;
    key(modal, "Escape");
    await wait(() => !document.querySelector(modal), "close while medium font save pending");
    get(".settings-toggle").click();
    await wait(() => document.querySelector(modal + " select"), "new settings instance");
    await tab("appearance");
    choose('.settings-body select[name="fontSize"]', "lg");
    await Bun.sleep(20);
    const pendingFont = (await snapshot()).general.fontSize;
    releaseSave.resolve();
    await wait(() => document.documentElement.getAttribute("data-font-size") === "lg", "newer font saved");
    assert.equal(pendingFont, "md", "the second save waits for the first response");
    await Bun.sleep(30);
    assert.equal(document.documentElement.getAttribute("data-font-size"), "lg");
    assert.equal((await snapshot()).general.fontSize, "lg");
    console.log("PASS · R19 stale response cannot revert a newer save of the same setting");

    // Delay dispatch (before the real API sees the PUT), not just its response.
    const themeGate = Promise.withResolvers<void>();
    const themes: string[] = [];
    intercept = async (url, init) => {
      if (url === "/api/settings/general") {
        themes.push(JSON.parse(String(init?.body)).theme);
        if (themes.length === 1) await themeGate.promise;
      }
      return settingsFetch(url, init)!;
    };
    key(modal, "A", { ctrlKey: true, altKey: true, shiftKey: true });
    await wait(
      () => themes.length === 1 && document.documentElement.getAttribute("data-theme") === "dark",
      "theme pending",
    );
    choose('.settings-body select[name="theme"]', "light");
    await Bun.sleep(20);
    const sentBeforeRelease = themes.length;
    themeGate.resolve();
    await wait(() => themes.length === 2 && saved(), "queued theme persisted");
    await Bun.sleep(20);
    assert.equal(sentBeforeRelease, 1);
    assert.deepEqual(themes, ["dark", "light"]);
    assert.equal((await snapshot()).general.theme, "light");
    assert.equal(document.documentElement.getAttribute("data-theme"), "light");
    console.log("PASS · R19 shortcut and modal serialize theme PUTs before SQLite writes");

    async function reopen(section: string) {
      if(document.querySelector("[data-breadcrumb]"))await backLevel();
      key(modal, "Escape");
      await wait(() => !document.querySelector(modal), "close during " + section);
      get(".settings-toggle").click();
      await wait(() => document.querySelector(modal), "reopen during " + section);
      await tab(section);
      if(section==="providers")await drill();
    }

    const font = '.settings-body select[name="fontSize"]';
    const confirmed = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const fontWrites: string[] = [];
    intercept = async (url, init) => {
      if (url !== "/api/settings/general") return settingsFetch(url, init)!;
      fontWrites.push(JSON.parse(String(init?.body)).fontSize);
      if (fontWrites.length === 2) return Response.json({ error: "write failed" }, { status: 503 });
      const response = await settingsFetch(url, init)!;
      if (fontWrites.length === 1) {
        confirmed.resolve();
        await respond.promise;
      }
      return response;
    };
    choose(font, "md");
    await confirmed.promise;
    await reopen("appearance");
    choose(font, "sm");
    respond.resolve();
    await wait(() => saved() && document.querySelector('.settings-body [role="alert"]')?.textContent?.includes("503"),
      "failed queued font write");
    assert.deepEqual(fontWrites, ["md", "sm"]);
    assert.equal((await snapshot()).general.fontSize, "md");
    assert.equal(document.documentElement.getAttribute("data-font-size"), "md");
    assert.equal(get<HTMLSelectElement>(font).value, "md");
    choose(font, "lg");
    await wait(() => saved() && fontWrites.length === 3 && get<HTMLSelectElement>(font).value === "lg", "font queue recovers");
    assert.equal((await snapshot()).general.fontSize, "lg");
    console.log("PASS · R19 failed queued write restores the last confirmed General value and permits retry");

    const shortcutGate = Promise.withResolvers<void>();
    let shortcutWrites = 0;
    intercept = async (url, init) => {
      if (url !== "/api/settings/general") return settingsFetch(url, init)!;
      if (++shortcutWrites === 2) return Response.json({ error: "write failed" }, { status: 503 });
      const response = await settingsFetch(url, init)!;
      await shortcutGate.promise;
      return response;
    };
    key(modal, "A", { ctrlKey: true, altKey: true, shiftKey: true });
    await wait(() => document.documentElement.getAttribute("data-theme") === "dark", "first shortcut");
    key(modal, "A", { ctrlKey: true, altKey: true, shiftKey: true });
    await wait(() => document.documentElement.getAttribute("data-theme") === "light", "optimistic shortcut");
    shortcutGate.resolve();
    await wait(() => shortcutWrites === 2 && document.documentElement.getAttribute("data-theme") === "dark",
      "failed shortcut rolls back");
    assert.equal((await snapshot()).general.theme, "dark");
    assert.equal(get<HTMLSelectElement>('.settings-body select[name="theme"]').value, "dark");
    console.log("PASS · R19 failed optimistic shortcut restores the previous successful theme");

    await tab("providers");
    await drill();
    const baseField = deepseek + 'input[name="baseUrl"]';
    const saveButton = deepseek + '[data-action="save-provider"]';
    const address = "https://new-address.invalid/v1";
    const urlGate = Promise.withResolvers<void>();
    let urlHeld = false;
    intercept = async (url, init) => {
      const response = await settingsFetch(url, init)!;
      if (url.startsWith("/api/settings/providers/")) {
        urlHeld = true;
        await urlGate.promise;
      }
      return response;
    };
    await fill(baseField, address);
    action("save-provider");
    await wait(() => urlHeld, "hold URL write");
    await reopen("providers");
    assert.ok(get<HTMLInputElement>(keyField).disabled);
    assert.ok(get<HTMLButtonElement>(saveButton).disabled);
    urlGate.resolve();
    await wait(() => !get<HTMLButtonElement>(saveButton).disabled, "URL confirmed");
    assert.equal(get<HTMLInputElement>(baseField).value, address);
    await fill(baseField, address + "?invalid");
    action("save-provider");
    await wait(() => document.querySelector('.settings-body [role="alert"]') && saved(), "invalid URL rejected");
    assert.ok(!get<HTMLButtonElement>(saveButton).disabled);
    await reopen("providers");
    assert.equal(get<HTMLInputElement>(baseField).value, address);
    console.log("PASS · R19 reopened provider waits for a confirmed URL and unlocks on failure");

    for (const section of ["providers", "prompts", "secrets"]) {
      intercept = settingsFetch;
      await tab(section);
      if (section === "providers") {
        await drill();
        await fill(keyField, credentials[0]!);
        action("save-provider");
        await wait(() => saved() && available(), "configure before delayed clear");
      }
      const release = Promise.withResolvers<void>();
      let writes = 0;
      let held = false;
      intercept = async (url, init) => {
        if (!url.startsWith("/api/settings/" + section)) return settingsFetch(url, init)!;
        const order = ++writes;
        const response = await settingsFetch(url, init)!;
        if (order === 1) {
          held = true;
          await release.promise;
        }
        return response;
      };
      let issued = 0;
      for (const name of ["older", "newer"]) {
        if (section === "providers") {
          if (name === "older") await confirmAction("clear-key");
          else {
            for (const actionName of ["save-provider", "reset-url", "clear-key"]) {
              const button = get<HTMLButtonElement>(deepseek + '[data-action="' + actionName + '"]');
              assert.ok(button.disabled, "pending provider " + actionName + " must stay locked after reopening");
              button.click();
            }
            await backLevel();
            await drill("api:openai");
            assert.ok(!get<HTMLButtonElement>('[data-provider="api:openai"] [data-action="save-provider"]').disabled);
            await backLevel();
            await drill();
            issued = writes;
            release.resolve();
            await wait(() => !get<HTMLButtonElement>(deepseek + '[data-action="save-provider"]').disabled,
              "provider unlocks on completion");
            await fill(keyField, credentials[1]!);
            action("save-provider");
          }
        } else if (section === "prompts") {
          await fill('.settings-body input[name="name"]', name);
          await fill('.settings-body input[name="title"]', name);
          await fill('.settings-body textarea[name="content"]', "template " + name);
          action("save-prompt");
        } else {
          await fill('.settings-body input[name="key"]', name.toUpperCase());
          await fill(secretInput, credentials[1]!);
          action("save-secret");
        }
        if (name === "older") {
          await wait(() => held, "hold first " + section + " response");
          await reopen(section);
        }
      }
      await Bun.sleep(20);
      if (section !== "providers") {
        issued = writes;
        release.resolve();
      }
      await wait(() => writes === 2 && saved(), "finish " + section + " writes");
      await Bun.sleep(20);
      const current = await snapshot();
      if (section === "providers") {
        const mask = current.providers.find((p: { id: string }) => p.id === "api:deepseek").apiKeyMask;
        assert.ok(mask.endsWith(credentials[1]!.slice(-4)));
        assert.ok(get(deepseek.trim()).textContent?.includes(mask));
        await wait(available, "provider available after delayed clear");
      } else if (section === "prompts") {
        assert.equal(current.prompts.length, 2);
        assert.equal(all("[data-prompt]").length, 2);
        assert.ok(document.querySelector('[data-prompt="newer"]'));
      } else {
        assert.equal(current.secrets.length, 2);
        assert.equal(all("[data-secret]").length, 2);
        assert.ok(document.querySelector('[data-secret="NEWER"]'));
      }
      assert.equal(issued, 1, "same-section writes must stay ordered across dialogs");
      console.log("PASS · R19 " + section + " writes survive close and reopen with delayed responses");
    }

    for (const section of ["memory", "hooks"]) {
      const memory = section === "memory";
      const endpoint = memory ? "/api/memories" : "/api/hooks";
      const card = memory ? "[data-memory]" : "[data-hook]";
      const gate = Promise.withResolvers<void>();
      let held = false;
      let reopenedRead = false;
      intercept = async (url, init) => {
        if (url === endpoint && init?.method === "POST") {
          held = true;
          await gate.promise;
        }
        const response = await settingsFetch(url,init)!;
        if (held && url.startsWith(endpoint) && (!init?.method || init.method === "GET")) reopenedRead = true;
        return response;
      };
      await tab(section);
      await wait(saved, "load " + section);
      if(!memory)await addHook();
      await fill(field(memory ? "title" : "name"),"Delayed R21");
      await fill(field(memory ? "content" : "promptText"),"new data");
      action(memory ? "save-memory" : "save-hook");
      await wait(() => held, "hold " + section + " before server write");
      await reopen(section);
      await wait(() => reopenedRead && saved(), "read old " + section + " while write pending");
      assert.equal(all(card).length,0);
      gate.resolve();
      await wait(() => all(card).length === 1 && get(card).textContent?.includes("Delayed R21"),
        "reopened " + section + " receives prior dialog write");
      const releaseToggle = Promise.withResolvers<void>();
      const patches: object[] = [];
      intercept = async (url, init) => {
        if (url.startsWith(endpoint + "/") && init?.method === "PUT") {
          patches.push(JSON.parse(String(init.body)));
          if (patches.length === 1) await releaseToggle.promise;
        }
        return settingsFetch(url, init)!;
      };
      action(memory ? "pin-memory" : "toggle-hook");
      await wait(() => patches.length === 1, "hold toggle before " + section + " edit");
      await reopen(section);
      await wait(() => all(card).length === 1, "read previous toggle state");
      action(memory ? "edit-memory" : "edit-hook");
      const label = memory ? "title" : "name";
      await wait(() => document.querySelector<HTMLInputElement>(field(label))?.value === "Delayed R21", "start editing stale record");
      await fill(field(label), "Renamed R21");
      releaseToggle.resolve();
      await wait(() => saved() && get(card).textContent?.includes(memory ? "取消置顶" : "当前状态 · 未启用"), "confirm toggle");
      action(memory ? "save-memory" : "save-hook");
      await wait(() => saved() && get(card).textContent?.includes("Renamed R21"), "save edited field only");
      assert.deepEqual(patches[1], {[label]:"Renamed R21"});
      if (memory) assert.equal(settingsApp.store.listMemories()[0]!.pinned, true);
      else assert.equal(settingsApp.store.listHooks()[0]!.enabled, false);
      console.log("PASS · R21 " + section + " edits preserve a toggle from the previous dialog");
      await confirmAction(memory ? "delete-memory" : "delete-hook");
      await wait(() => saved() && !document.querySelector(card),"clean up delayed " + section);
      console.log("PASS · R21 " + section + " write refreshes reopened settings");
    }

    for (const manual of [true, false]) {
      root.unmount();
      // Fail both the mount GET and the first SSE sync before testing dialog retries.
      let attempts = 0;
      intercept = async (url, init) => {
        if (url === "/api/settings" && ++attempts <= (manual ? 3 : 2)) {
          return Response.json({ error: "temporary outage" }, {status:503});
        }
        return settingsApp.fetch(new Request("http://localhost" + url, init));
      };
      root = mount();
      await wait(() => attempts === 2 && document.querySelector(chat) && !area().disabled, "failed initial settings load");
      get(".settings-toggle").click();
      if (manual) {
        await wait(() => document.querySelector('.settings-body [role="alert"]')?.textContent?.includes("503"), "settings error");
        assert.equal(attempts, 3);
        get('.settings-body [data-action="retry-settings"]').click();
      }
      await wait(() => document.querySelector(modal + " select"), "settings retry succeeds");
      await tab("appearance");
      assert.equal(attempts, manual ? 4 : 3);
      assert.equal(document.querySelector('.settings-body [role="alert"]'), null);
      assert.equal(get<HTMLSelectElement>('.settings-body select[name="fontSize"]').value, "lg");
    }
    console.log("PASS · R19 failed settings load retries on open and supports explicit retry after 503");
    await tab("providers");
    await drill();
    for(const name of ["p2-alpha","p2-beta"]){
      await fill(field("manualModel"),name);
      action("add-model");
      await wait(()=>document.querySelector('[data-model="'+name+'"]'),"add model");
    }
    await fill(field("modelSearch"),"beta");
    assert.equal(all("[data-model]").length,1);
    const selected=()=>get<HTMLInputElement>('[data-model="p2-beta"] input').checked;
    action("invert-models");
    await wait(()=>!selected(),"invert filtered models");
    action("select-models");
    await wait(selected,"select all filtered models");
    const check=get<HTMLInputElement>('[data-model="p2-beta"] input');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"checked")!.set!.call(check,false);
    check.dispatchEvent(new window.Event("click",{bubbles:true}));
    await wait(()=>!selected(),"toggle single model");
    await fill(field("modelSearch"),"");
    action("save-models");
    await wait(()=>saved()&&settingsApp.kernel.getBackend("api:deepseek")?.models?.length===1,"save enabled models");
    assert.deepEqual(settingsApp.kernel.getBackend("api:deepseek")?.models,["p2-alpha"]);
    action("model-options");
    await wait(()=>document.querySelector("[data-model-options]"),"third level");
    singleDialog();
    key(modal,"Escape");
    await wait(()=>document.querySelector(deepseek.trim()),"back to provider");
    singleDialog();
    await backLevel();
    const usageSession=settingsApp.store.createSession({cwd:process.cwd(),backendId:"api:deepseek"});
    settingsApp.store.appendMessage({sessionId:usageSession.id,role:"assistant",content:"usage",backendId:"api:deepseek",model:"p2-alpha",meta:{usage:{inputTokens:1000}}});
    await tab("usage");
    await wait(()=>all(".usage-panel svg").length===2,"usage charts");
    assert.ok(document.querySelector(".usage-panel svg rect"));
    action("price-model");
    await wait(()=>document.querySelector('[data-model-options="p2-alpha"]'),"pricing link");
    singleDialog();
    const pricing = {inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheWritePerMillion: 3};
    for (const [name, rate] of Object.entries(pricing)) await fill(field(name), String(rate));
    action("save-model");
    await wait(()=>saved()&&document.querySelector(deepseek.trim()),"model saved");
    assert.deepEqual(storedProvider().models.find((m: {id: string}) => m.id === "p2-alpha").pricing, pricing);
    action("select-models");
    await wait(selected, "re-enable second model after pricing");
    action("save-models");
    await wait(() => saved() && settingsApp.kernel.getBackend("api:deepseek")?.models?.length === 2, "resave model list");
    assert.deepEqual(storedProvider().models.map((m: {id: string}) => m.id), ["p2-alpha", "p2-beta"]);
    assert.deepEqual(storedProvider().models[0].pricing, pricing);
    assert.ok(available());
    const catalog = Array.from({length:201}, (_, i) => ({id:(i < 197 ? "batch-" : "remote-")+i}));
    intercept = (url, init) => url.endsWith("/models")
      ? Promise.resolve(Response.json({data:catalog})) : settingsFetch(url,init);
    action("fetch-models");
    await wait(() => saved() && !!document.querySelector('[data-model="remote-200"]'), "large catalog");
    await fill(field("modelSearch"), "remote-200");
    action("select-models");
    await wait(() => get<HTMLInputElement>('[data-model="remote-200"] input').checked, "select last remote model");
    action("save-models");
    await wait(() => saved() && (storedProvider().models.length === 3 || !!document.querySelector('.settings-body [role="alert"]')), "save selection");
    assert.deepEqual(storedProvider().models.map((m: {id:string}) => m.id), ["p2-alpha","p2-beta","remote-200"]);
    assert.deepEqual(storedProvider().models[0].pricing, pricing);
    console.log("PASS · Phase 2 large catalog persists only selected candidates, preserving configured models");
    action("fetch-models");
    await wait(() => saved() && !!document.querySelector('[data-model="batch-196"]'), "refetch catalog");
    await fill(field("modelSearch"), "batch-");
    assert.equal(all("[data-model]").length, 197);
    action("select-models");
    await wait(() => get<HTMLInputElement>('[data-model="batch-196"] input').checked, "select batch");
    action("save-models");
    await wait(() => saved() && storedProvider().models.length === 200, "fill model capacity");
    const fullModels = storedProvider().models;
    action("fetch-models");
    await wait(() => saved() && !!document.querySelector('[data-model="remote-199"]'), "fetch at capacity");
    await fill(field("modelSearch"), "p2-beta");
    action("invert-models");
    await wait(() => !selected(), "disable configured model");
    await fill(field("modelSearch"), "remote-199");
    action("select-models");
    await wait(() => get<HTMLInputElement>('[data-model="remote-199"] input').checked, "choose replacement");
    action("save-models");
    await wait(() => saved() && !!document.querySelector('.settings-body [role="alert"]')?.textContent?.includes("200"),
      "disabled configurations still consume capacity");
    assert.deepEqual(storedProvider().models, fullModels);
    await fill(field("modelSearch"), "p2-beta");
    const removeModel = '[data-model="p2-beta"] [data-action="remove-model"]';
    get(removeModel).click();
    await wait(() => !!document.querySelector(".inline-confirm"), "confirm model removal");
    singleDialog();
    key(modal, "Escape");
    await wait(() => !document.querySelector(".inline-confirm"), "cancel model removal");
    assert.equal(selected(), false);
    await confirmAction("remove-model");
    await wait(() => !document.querySelector('[data-model="p2-beta"]'), "remove from draft");
    assert.deepEqual(storedProvider().models, fullModels);
    action("save-models");
    await wait(() => saved() && storedProvider().models.at(-1)?.id === "remote-199", "replace at capacity");
    assert.deepEqual(storedProvider().models, [
      ...fullModels.filter((m: {id:string}) => m.id !== "p2-beta"), {id:"remote-199",enabled:true},
    ]);
    assert.equal(storedProvider().models.length, 200);
    assert.deepEqual(storedProvider().models[0].pricing, pricing);
    intercept = settingsFetch;
    console.log("PASS · Phase 2 replace a configured model at capacity without losing metadata or pricing");
    await tab("usage");
    await wait(()=>document.querySelector(".usage-panel")?.textContent?.includes("$0.002"),"historical pricing");
    await tab("memory");
    action("clear-memories");
    await wait(()=>document.querySelector(".inline-confirm"),"clear scope confirmation");
    singleDialog();
    key(modal,"Escape");
    await wait(()=>!document.querySelector(".inline-confirm"),"cancel scope clear");
    singleDialog();
    await tab("providers");
    action("open-plugins");
    await wait(()=>!document.querySelector(modal)&&document.querySelector(".plugin-card"),"Plugin Studio from settings");
    console.log("PASS · Phase 2 provider filtering, bulk model controls, single dialog drill-down, pricing and usage SVG, Plugin Studio");
  } finally {
    gate.resolve();
    root.unmount();
    intercept = undefined;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
    await settingsApp.close();
  }
}

// Phase 1 · real settings writes, SSE, sessions and run manager. Only the offline backend controls timing.
{
  persistent.clear();
  storage.clear();
  const server = await createVidecyApp({cwd:process.cwd(),pluginsDir:resolve("plugins"),dbPath:":memory:",watchPlugins:false});
  await server.kernel.mountPlugin({name:"verify:settings",setup(ctx) {
    ctx.registerTool({name:"mcp__approval",description:"approval probe",parameters:{type:"object"},execute:()=>"approved"});
    ctx.registerBackend({id:"test:b",kind:"local",name:"Offline",description:"Offline",available:()=>true,
      async run(req,emit) {
        emit({type:"text_delta",text:"reply "+req.prompt});
        if (req.prompt==="hold" && !req.signal.aborted)
          await new Promise<void>(resolve=>req.signal.addEventListener("abort",()=>resolve(),{once:true}));
        emit({type:"done",finishReason:req.signal.aborted?"aborted":"stop"});
      },
    });
  }});
  const create = (title:string)=>server.store.createSession({title,cwd:process.cwd(),backendId:"test:b"}).id;
  const trace = create("Trace");
  server.store.appendMessage({sessionId:trace,role:"assistant",content:"**bold**",meta:{
    thinking:"thought",usage:{inputTokens:15},toolCalls:[
      {id:"ok",name:"ok",input:{},output:"ok",status:"ok"},
      {id:"err",name:"err",input:{},output:"error",status:"error",isError:true},
    ],
  }});
  server.store.appendMessage({sessionId:trace,role:"user",content:"image",meta:{attachments:[{
    id:"preview",name:"preview.png",mimeType:"image/png",size:68,dataUrl:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  }]}});
  const empty = create("Empty");
  const api = (url:string,init?:RequestInit)=>server.fetch(new Request("http://localhost"+url,init));
  intercept = api;
  async function write(ns:string,body:object,method="PUT") {
    const response = await api("/api/settings/"+ns,{method,body:JSON.stringify(body)});
    assert.ok(response.ok,ns+" "+response.status);
  }
  const attr = (name:string)=>document.documentElement.getAttribute("data-"+name);
  const key = (target:HTMLElement,key:string,mods:Partial<KeyboardEvent>={})=>{
    const event = new window.Event("keydown",{bubbles:true,cancelable:true});
    Object.assign(event,{key,...mods});
    target.dispatchEvent(event);
  };
  const modal = ".settings-modal";
  const single = ()=>assert.equal(all('[role="dialog"][aria-modal="true"]').length,1);
  const action = (name:string)=>get('[data-action="'+name+'"]').click();
  const tab = async (name:string)=>{
    get('[data-settings-tab="'+name+'"]').click();
    await wait(()=>document.querySelector('.settings-body[data-section="'+name+'"]'),name);
    single();
  };
  const open = async (name:string)=>{
    get(".settings-toggle").click();
    await wait(()=>document.querySelector(modal),"open");
    await tab(name);
  };
  const close = async ()=>{
    key(get(modal),"Escape");
    await wait(()=>!document.querySelector(modal),"close");
  };
  let change!:()=>void;
  const media = {matches:false,addEventListener:(_:string,fn:()=>void)=>{change=fn;},removeEventListener:()=>{}};
  window.matchMedia = (query:string)=>{assert.equal(query,"(prefers-color-scheme: dark)");return media;};
  let copied="";
  Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async (value:string)=>{copied=value;}}});
  const {flushSync} = await import("react-dom");
  localStorage.setItem("videcy:theme","soft-dark");
  await write("general",{confirmSessionDelete:false});
  const connect = Promise.withResolvers<void>();
  const firstSync = Promise.withResolvers<void>();
  let initialRead = true;
  intercept = async (url,init)=>{
    if (url==="/api/events") await connect.promise;
    if (url==="/api/settings") {
      if (!initialRead) await firstSync.promise;
      initialRead = false;
    }
    return api(url,init);
  };
  let root!: ReturnType<typeof mount>;
  flushSync(()=>{ root=mount(); });
  try {
    // Inspect the first commit before the settings GET can replace the cached preference.
    assert.equal(attr("theme"),"soft-dark");
    assert.equal(attr("theme-pref"),"soft-dark");
    await wait(()=>document.querySelector(".suggested-prompts button") && !area().disabled,"empty suggestions");
    assert.equal(attr("theme"),"light");
    assert.equal(document.querySelector(".device .online"),null);
    await write("general",{confirmSessionDelete:true,theme:"dark"});
    connect.resolve();
    try {
      await wait(()=>document.querySelector(".device .online") && !deleteButton(trace).disabled,"first SSE open");
      deleteButton(trace).click();
      await wait(()=>document.querySelector("[data-confirm-delete]") || !server.store.getSession(trace),"delete during first sync");
      assert.ok(server.store.getSession(trace),"first SSE sync must not use a stale delete preference");
      action("cancel-delete");
    } finally {
      firstSync.resolve();
      intercept = api;
    }
    await wait(()=>attr("theme")==="dark" && !document.querySelector("[data-confirm-delete]"),"first SSE sync");
    deleteButton(trace).click();
    await wait(()=>document.querySelector("[data-confirm-delete]"),"confirmation after first SSE sync");
    action("cancel-delete");
    await wait(()=>!document.querySelector("[data-confirm-delete]"),"cancel first delete");
    console.log("PASS · first SSE open synchronizes missed settings and protects deletion until ready");
    const suggestion = get(".suggested-prompts button");
    suggestion.click();
    await wait(()=>area().value===suggestion.textContent,"fill suggestion");
    await type("");
    await write("chat",{showSuggestionsOnEmpty:false,temperature:0.3});
    await wait(()=>!document.querySelector(".suggested-prompts"),"remote SSE preferences");
    await open("chat");
    const more = get<HTMLDetailsElement>(".settings-nav-more");
    const summary = get(".settings-nav-more summary");
    // Domino reflects the open attribute but lacks the native summary activation and toggle event.
    summary.addEventListener("click", e=>{
      if (e.defaultPrevented) return;
      more.open = !more.open;
      more.dispatchEvent(new window.Event("toggle"));
    });
    const search = '[data-action="settings-search"]';
    assert.equal(more.open,false);
    summary.click();
    await tab("general");
    assert.equal(more.open,true);
    summary.click();
    await tab("chat");
    assert.equal(more.open,false);
    await editStudio(search,"密钥");
    await wait(()=>more.open,"search reveals More");
    summary.click();
    await wait(()=>!more.open,"manual collapse while searching");
    await editStudio(search,"记忆");
    await wait(()=>more.open,"another matching search reveals More again");
    get('[data-setting-result="memory"]').click();
    await wait(()=>document.querySelector('[data-section="memory"]') && more.open,"active More section");
    summary.click();
    await tab("chat");
    assert.equal(more.open,false);
    console.log("PASS · Phase 1 first-frame theme and manual/search More navigation");
    const commitField = async (name:string,text:string,expected:string|number)=>{
      const selector = '.settings-body input[name="'+name+'"]';
      await editStudio(selector,text);
      get(selector).dispatchEvent(new window.Event("focusout",{bubbles:true}));
      await wait(()=>server.store.getSetting<any>("settings:chat")[name]===expected &&
        !document.querySelector('.settings-body[aria-busy="true"]'),"commit "+name);
    };
    await commitField("newChatModel","api:openai::gpt-4o","api:openai::gpt-4o");
    await commitField("maxTokens","512",512);
    await commitField("temperature","0.5",0.5);
    const isolated = get<HTMLInputElement>('[name="isolatedByDefault"]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"checked")!.set!.call(isolated,true);
    isolated.dispatchEvent(new window.Event("click",{bubbles:true}));
    await wait(()=>server.store.getSetting<any>("settings:chat").isolatedByDefault &&
      !document.querySelector('.settings-body[aria-busy="true"]'),"toggle isolation");
    await tab("appearance");
    for (const [name,value] of [["theme","soft-dark"],["density","spacious"],["chatWidth","full"],["chatWidth","wide"]]) {
      choose('.settings-body [name="'+name+'"]',value);
      await wait(()=>attr(name==="chatWidth"?"chat-width":name)===value && !document.querySelector('[aria-busy="true"].settings-body'),value);
    }
    choose('.settings-body [name="theme"]',"system");
    await wait(()=>attr("theme-pref")==="system" && attr("theme")==="light","system light");
    media.matches=true;
    change();
    await wait(()=>attr("theme")==="dark","system follows dark");
    media.matches=false;
    change();
    await wait(()=>attr("theme")==="light","system follows light");
    await tab("chat");
    get('[data-setting="chat.temperature"] [data-action="reset-setting"]').click();
    await wait(()=>server.store.getSetting<any>("settings:chat").temperature===null && !document.querySelector('[data-setting="chat.temperature"] button'),"single reset");
    assert.equal(server.store.getSetting<any>("settings:chat").maxTokens,512);
    await tab("appearance");
    action("reset-page");
    await wait(()=>document.querySelector(".inline-confirm"),"inline page reset");
    single();
    key(get(modal),"Escape");
    await wait(()=>!document.querySelector(".inline-confirm"),"escape confirmation");
    single();
    assert.equal(attr("chat-width"),"wide");
    action("reset-page");
    await wait(()=>document.querySelector(".inline-confirm"),"confirm page reset");
    action("confirm-reset");
    await wait(()=>attr("chat-width")==="narrow" && attr("theme-pref")==="light","page reset");
    assert.equal(document.querySelector(".suggested-prompts"),null);
    await tab("general");
    action("reset-all");
    await wait(()=>document.querySelector(".inline-confirm"),"all preferences");
    single();
    action("confirm-reset");
    await wait(()=>document.querySelector(".suggested-prompts"),"global reset");
    await tab("about");
    await wait(()=>document.querySelector('[data-action="copy-version"]'),"about");
    action("copy-version");
    assert.equal(copied,(await import("../package.json")).version);
    assert.ok(get(".settings-body").textContent!.includes(copied));
    assert.deepEqual(all(".settings-body a").map(el=>el.getAttribute("href")),["https://github.com/Hentilix/Videcy","https://github.com/Hentilix/Videcy/issues"]);
    action("view-keybindings");
    await wait(()=>document.querySelector('[data-section="keybindings"]'),"shortcut link");
    choose('select[name="sendShortcut"]',"mod+enter");
    await wait(()=>get(".settings-body table").textContent?.includes("Enter / Shift+Enter"),"shortcut label");
    await write("prompts",{name:"branch",title:"Check",content:"{{branch}} {{target}} {{cwd}} {{date}}"},"POST");
    await tab("prompts");
    await wait(()=>document.querySelector("[data-prompt=branch]"),"remote template");
    const changes = await (await api("/api/ext/workspace-artifacts/changes?sessionId="+empty)).json();
    assert.ok(changes.branch);
    for (let i=0;i<2;i++) {
      action("insert-prompt");
      await wait(()=>document.querySelector('[data-settings-subview="prompt-vars"]') && get<HTMLInputElement>('.settings-body [name="branch"]').value===changes.branch,"branch prefill");
      single();
      if (!i) {
        key(get(modal),"Escape");
        await wait(()=>document.querySelector("[data-prompt=branch]"),"escape variables");
      }
    }
    await editStudio('.settings-body [name="target"]',"src");
    const preview = get(".settings-body pre").textContent!;
    assert.ok(preview.startsWith(changes.branch+" src "+process.cwd()+" "));
    assert.match(preview,/\d{4}-\d\d-\d\d$/);
    action("confirm-insert-prompt");
    await wait(()=>!document.querySelector(modal) && area().value===preview,"resolved template");
    console.log("PASS · Phase 1 search, reset scopes, live theme, suggestions, about and template variables");

    const privateText = crypto.randomUUID();
    await write("secrets/PROMPT_KEY",{value:privateText});
    await write("prompts",{name:"masked",title:"Before",description:"hint "+privateText,content:"keep "+privateText},"POST");
    await open("prompts");
    get('[data-prompt="masked"] [data-action="edit-prompt"]').click();
    await wait(()=>get<HTMLTextAreaElement>('.settings-body [name="content"]').value==="keep [REDACTED]","masked prompt draft");
    assert.equal(get<HTMLInputElement>('.settings-body [name="description"]').value,"hint [REDACTED]");
    let promptPatch: unknown;
    intercept = (url,init)=>{
      if (url.startsWith("/api/settings/prompts/") && init?.method==="PUT") promptPatch=JSON.parse(String(init.body));
      return api(url,init);
    };
    await editStudio('.settings-body [name="title"]',"After");
    action("save-prompt");
    await wait(()=>get('[data-prompt="masked"]').textContent?.includes("After"),"rename masked prompt");
    intercept = api;
    const original = server.store.getSetting<import("../src/core/types").PromptTemplate[]>("settings:prompts")!.find(p=>p.name==="masked")!;
    assert.ok(original.content==="keep "+privateText && original.description==="hint "+privateText,"rename preserves original prompt text");
    assert.deepEqual(promptPatch,{title:"After"});
    await close();
    console.log("PASS · renaming a masked prompt sends only the changed title and preserves SQLite content");

    await type("");
    row(trace).click();
    await wait(()=>document.querySelector(".trace-thinking") && !area().disabled,"loaded trace");
    const expanded = (selector:string)=>get(selector).hasAttribute("open");
    const ok='.trace-tool[data-status="ok"]', err='.trace-tool[data-status="error"]';
    assert.equal(get(".msg-body strong").textContent,"bold");
    assert.ok(document.querySelector(".msg-usage"));
    assert.ok(!expanded(".trace-thinking") && !expanded(ok) && expanded(err));
    await write("chat",{enableMarkdown:false,showTokenUsage:false,autoCollapseReasoning:false});
    await wait(()=>expanded(".trace-thinking") && !document.querySelector(".msg-usage"),"trace settings");
    assert.equal(get('[data-markdown="off"]').textContent,"**bold**");
    assert.equal(document.querySelector(".msg-body strong"),null);
    await write("ui",{toolCardDefaultExpand:"always"});
    await wait(()=>expanded(ok) && expanded(err),"expand tools");
    await write("ui",{toolCardDefaultExpand:"never"});
    await wait(()=>!expanded(ok) && !expanded(err),"collapse tools");
    await write("security",{defaultToolMode:"ask"});
    for (const approved of [false,true]) {
      const result = server.kernel.callTool("mcp__approval",{},{sessionId:trace,cwd:process.cwd(),signal:new AbortController().signal});
      await wait(()=>document.querySelector("[data-tool-approval]"),"approval bar");
      assertNoCurtain("[data-tool-approval] button");
      action(approved?"approve-tool":"reject-tool");
      assert.equal((await result).isError,!approved);
      await wait(()=>!document.querySelector("[data-tool-approval]"),"approval resolved");
    }
    action("preview-image");
    await wait(()=>document.querySelector(".lightbox-dialog"),"image preview");
    key(get(".lightbox-dialog"),",",{ctrlKey:true});
    await wait(()=>document.querySelector(modal),"shortcut from image preview");
    single();
    assert.equal(document.querySelector(".lightbox-dialog"),null);
    action("preview-image");
    await wait(()=>document.querySelector(".lightbox-dialog"),"preview from settings");
    single();
    assert.equal(document.querySelector(modal),null);
    action("close-lightbox");
    await wait(()=>!document.querySelector(".lightbox-dialog"),"close image");
    assert.equal(document.querySelector(modal),null);
    console.log("PASS · settings and image preview replace each other");

    const group = row(trace).closest("section")!.querySelector<HTMLButtonElement>(".group-heading button")!;
    group.click();
    await wait(()=>group.getAttribute("aria-expanded")==="false" && !document.querySelector(".session-item.active"),"collapse active project");
    get('[data-composer-action="more-options"]').click();
    await wait(()=>document.querySelector('.composer-menu[data-menu="options"]'),"Composer options");
    all(".composer-menu button").find(button=>button.textContent?.trim()==="删除")!.click();
    await wait(()=>!document.querySelector(".composer-menu"),"Composer delete");
    assert.equal(group.getAttribute("aria-expanded"),"true");
    assert.equal(get("[data-confirm-delete]").getAttribute("data-confirm-delete"),trace);
    action("cancel-delete");
    await wait(()=>!document.querySelector("[data-confirm-delete]"),"cancel Composer deletion");
    assert.ok(server.store.getSession(trace));
    console.log("PASS · Composer deletion reveals confirmation in a collapsed project");

    deleteButton(empty).click();
    await wait(()=>document.querySelector("[data-confirm-delete]"),"delete confirmation");
    action("cancel-delete");
    await wait(()=>!document.querySelector("[data-confirm-delete]"),"cancel deletion");
    assert.ok(server.store.getSession(empty));
    await write("general",{confirmSessionDelete:false,theme:"dark"});
    await wait(()=>attr("theme")==="dark","direct delete enabled");
    events.close();
    events.onerror!();
    await wait(()=>!document.querySelector(".device .online"),"settings stream offline");
    await write("general",{confirmSessionDelete:true,theme:"soft-dark"});
    assert.equal(attr("theme"),"dark");
    const releaseSettings = Promise.withResolvers<void>();
    intercept = async (url,init)=>{
      if (url==="/api/settings") await releaseSettings.promise;
      return api(url,init);
    };
    events.controller = new AbortController();
    void events.listen("/api/events");
    try {
      await wait(()=>document.querySelector(".device .online") && !deleteButton(empty).disabled,"stream reconnected");
      deleteButton(empty).click();
      await wait(()=>document.querySelector("[data-confirm-delete]") || !server.store.getSession(empty),"delete during refresh");
      assert.ok(server.store.getSession(empty),"stale settings must not allow deletion");
      action("cancel-delete");
    } finally {
      releaseSettings.resolve();
      intercept = api;
    }
    await wait(()=>attr("theme")==="soft-dark" && !document.querySelector("[data-confirm-delete]"),"reload missed settings");
    deleteButton(empty).click();
    await wait(()=>document.querySelector("[data-confirm-delete]"),"confirmation after reconnect");
    action("cancel-delete");
    await write("general",{confirmSessionDelete:false,theme:"dark"});
    await wait(()=>attr("theme")==="dark" && !document.querySelector("[data-confirm-delete]"),"direct delete restored");
    console.log("PASS · SSE reconnect protects deletion during refresh and recovers missed settings");
    deleteButton(empty).click();
    await wait(()=>!server.store.getSession(empty) && !area().disabled,"direct delete");
    assert.equal(document.querySelector("[data-confirm-delete]"),null);
    console.log("PASS · Phase 1 live SSE changes, Markdown, usage, reasoning, tool cards, approvals and deletion");

    await type("hold");
    const count = runs.length;
    key(area(),"Enter");
    key(area(),"Enter",{ctrlKey:true,isComposing:true});
    await Bun.sleep(30);
    assert.equal(runs.length,count);
    key(area(),"Enter",{ctrlKey:true});
    await wait(()=>document.querySelector(".msg-streaming") && area().value==="","Mod+Enter");
    await type("queued");
    key(area(),"Enter",{metaKey:true});
    await wait(()=>all(".queue-item").length===1 && area().value==="","queue by default");
    assert.equal(runs.at(-1)!.enqueue,true);
    await write("chat",{followUpBehavior:"steer",sendShortcut:"enter"});
    await wait(()=>document.querySelector('.btn-primary[data-action="steer"]'),"steer primary");
    await type("urgent");
    key(area(),"Enter");
    await wait(()=>runs.length===count+3 && !server.runManager.listRuns().length,"Enter steers");
    assert.equal(runs.at(-1)!.steer,true);
    assert.equal(runs.at(-1)!.enqueue,undefined);
    console.log("PASS · Phase 1 send shortcuts, IME, queue and steer payloads");
  } finally {
    root.unmount();
    delete window.matchMedia;
    Reflect.deleteProperty(navigator,"clipboard");
    intercept=undefined;
    await server.close();
  }
}

// R20 — exercise the mounted workbench against the real routes and a controllable offline stream.
{
  persistent.clear();
  storage.clear();
  const server = await createVidecyApp({cwd:process.cwd(), pluginsDir:resolve("plugins"), dbPath:":memory:", watchPlugins:false});
  const sideSignals: AbortSignal[] = [];
  const resume = Promise.withResolvers<void>();
  await server.kernel.mountPlugin({name:"verify:r20",setup(ctx) {
    ctx.registerBackend({
      id:"test:b", name:"Offline R20", kind:"local", description:"Controlled stream", available:()=>true,
      async run(req, emit) {
        if (req.sessionId.startsWith("sidechat:")) sideSignals.push(req.signal);
        emit({type:"text_delta", text:"reply " + req.prompt});
        if (req.prompt.startsWith("hold") && !req.signal.aborted) {
          await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), {once:true}));
        }
        if (req.prompt === "urgent") await resume.promise;
        emit({type:"done", finishReason:req.signal.aborted ? "aborted" : "stop"});
      },
    });
  }});
  const create = (title:string) => server.store.createSession({title,cwd:process.cwd(),backendId:"test:b"});
  const other = create("Other");
  const {id} = create("R20");
  for (let i=0;i<12;i++) server.store.appendMessage({sessionId:id, role:"user", content:"目标 "+i+"x".repeat(500)});
  const history = () => server.store.listMessages(id);
  intercept = (url,init) => server.fetch(new Request("http://localhost"+url,init));
  const root = mount(true);
  const key = (selector:string, key:string, mods:Partial<KeyboardEvent> = {}) => {
    const event = new window.Event("keydown",{bubbles:true,cancelable:true});
    Object.assign(event,{key,...mods});
    get(selector).dispatchEvent(event);
    return event;
  };
  const pick = async (id:string) => {
    get(".command-palette-trigger").click();
    const selector = '[data-item-id="'+id+'"]';
    await wait(()=>document.querySelector(selector),id);
    get(selector).click();
    await wait(()=>!document.querySelector(".command-palette"),"palette closes");
  };
  const compact = '[data-action="compact-now"]';
  const main = ".composer textarea";
  const side = ".sidechat-panel textarea";
  const bring = '[data-action="sidechat-bring-back"]';
  const ask = async (text:string) => {
    await editStudio(side,text);
    key(side,"Enter");
  };
  const submit = async (text:string) => {
    await type(text);
    get(".composer .btn-primary").click();
  };
  try {
    await wait(()=>document.querySelector(".session-item.active")?.getAttribute("data-session-id") === id &&
      !area().disabled && all(".msg-body").length===12, "R20 session");
    get(".inspector-toggle").click();
    await wait(()=>document.querySelector(compact),"Inspector compact action");
    assert.match(get(".inspector-compaction").textContent!, /8/);
    get(compact).click();
    const compressed = async (n:number, active:number) => {
      await wait(()=>all(".msg-compaction").length===n && all(".msg-body").length===history().length &&
        all('.inspector-list [data-included="true"]').length===active && !area().disabled, "compact "+n);
      assert.match(get(".inspector-list").textContent!, /摘要 · 纳入/);
      assert.match(get(".inspector-list").textContent!, /已压缩/);
      assert.ok(get<HTMLButtonElement>(compact).disabled);
    };
    await compressed(1,5);
    const count = runs.length;
    await submit("/compact keep=2 回归");
    await compressed(2,3);
    assert.equal(area().value,"");
    assert.equal(runs.length,count);
    assert.match(history().at(-1)!.content,/回归/);
    await send("A");
    await send("B");
    await pick("command:compact");
    await compressed(3,5);
    await submit("hold main");
    await wait(()=>document.querySelector(".msg-streaming")?.textContent?.includes("reply hold main") &&
      document.querySelector<HTMLButtonElement>(compact)?.disabled, "running disables compact");
    await submit("/compact");
    await wait(()=>document.querySelector(".chat-error")?.textContent?.includes("409"),"compact locked");
    assert.equal(area().value,"/compact");
    assert.equal(runs.length,count+3);
    console.log("PASS · R20 Inspector, composer and palette compact, history refresh and run lock");

    get(".sidechat-toggle").click();
    await wait(()=>document.querySelector(side) && !document.querySelector(".inspector-panel"),"Side Chat opens");
    get(".artifacts-toggle").click();
    await wait(()=>document.querySelector(".artifact-panel") && !document.querySelector(side),"exclusive artifacts");
    assert.ok(key(main,"ß",{metaKey:true,altKey:true}).defaultPrevented);
    await wait(()=>document.querySelector(side) && !document.querySelector(".artifact-panel"),"Mac Side Chat");
    key(main,"x",{ctrlKey:true,altKey:true,code:"KeyS"});
    await wait(()=>!document.querySelector(side),"physical S");
    await pick("action:sidechat");
    await wait(()=>document.querySelector(side),"palette Side Chat");
    get(".sidechat-panel .btn-primary.btn-curtain");
    const before = history(), writes = patches;
    await type("draft");
    choose(".sidechat-panel select","local:harness");
    await editStudio(side,"side one");
    assert.equal(key(side,"Enter",{isComposing:true}).defaultPrevented,false);
    assert.equal(key(side,"Enter",{shiftKey:true}).defaultPrevented,false);
    assert.ok(key(side,"Enter").defaultPrevented);
    await wait(()=>document.querySelector(bring),"first answer");
    await ask("side two");
    await wait(()=>all(bring).length===2,"second answer");
    assert.match(get(".sidechat-panel").textContent!,/History turns: 2/);
    assert.equal(patches,writes);
    assert.equal(server.store.getSession(id)?.backendId,"test:b");
    assert.deepEqual(history(),before);
    assert.ok(server.runManager.isRunning(id));
    assert.ok(![...persistent.values(),...storage.values()].some(value=>value.includes("side two")));
    all(bring)[1]!.click();
    await wait(()=>area().value.startsWith("draft\n\n来自「Side Chat") && area().value.includes("side two"),"append quote");
    choose(".sidechat-panel select","test:b");
    await ask("hold side");
    await wait(()=>sideSignals.length===1 && document.querySelector(".sidechat-panel .btn-danger"),"side running");
    get(".sidechat-panel .btn-danger.btn-curtain-danger");
    get(".sidechat-panel .btn-danger").click();
    await wait(()=>sideSignals[0]!.aborted && !document.querySelector(".sidechat-panel .btn-danger"),"side stopped");
    assert.ok(server.runManager.isRunning(id));
    await ask("hold second");
    await wait(()=>sideSignals.length===2,"new side stream");
    get('[data-session-id="'+other.id+'"].session-item').click();
    await wait(()=>sideSignals[1]!.aborted && !area().disabled && !area().value && !document.querySelector(bring),"isolated session");
    get('[data-session-id="'+id+'"].session-item').click();
    await wait(()=>area().value.includes("side two") && all(bring).length===2 && document.querySelector('[data-action="steer"]'),"return session");
    get(".sidechat-panel header .btn").click();
    await wait(()=>!document.querySelector(bring) && area().value.includes("side two"),"clear side only");
    console.log("PASS · R20 Side Chat entry points, temporary follow-up, stop, session isolation and Bring back");

    await submit("Q1");
    await wait(()=>!area().value,"enqueue Q1");
    await submit("Q2");
    await wait(()=>!area().value,"enqueue Q2");
    await type("urgent");
    get('[data-action="steer"]').click();
    await wait(()=>!area().value && document.querySelector(".msg-streaming")?.textContent?.includes("reply urgent"),"steer resubscribe");
    assert.equal(history().at(-2)?.meta?.finishReason,"aborted");
    resume.resolve();
    await wait(()=>!document.querySelector(".msg-streaming") && !area().disabled && lastReply().textContent?.includes("reply Q2"),"FIFO restored");
    assert.deepEqual(history().slice(-6).filter(m=>m.role==="user").map(m=>m.content),["urgent","Q1","Q2"]);
    await submit("hold again");
    await wait(()=>document.querySelector(".msg-streaming")?.textContent?.includes("reply hold again"),"second hold");
    await type("keyboard");
    key(main,"Enter",{metaKey:true,shiftKey:true});
    await wait(()=>!area().value && !document.querySelector(".msg-streaming") && lastReply().textContent?.includes("reply keyboard"),"shortcut steer");
    const steers = runs.slice(count).filter(r=>["urgent","keyboard"].includes(r.prompt));
    assert.deepEqual(steers.map(r=>r.prompt),["urgent","keyboard"]);
    for (const request of steers) {
      assert.equal(request.steer,true);
      assert.ok(!("enqueue" in request));
    }
    assert.equal(history().at(-3)?.meta?.finishReason,"aborted");
    console.log("PASS · R20 Steer button and shortcut, stream handoff, interrupted text and FIFO");

    // R22 — reuse the offline backend and real event stream for both dispatch modes.
    // Domino toggles after click dispatch. Browsers expose the new value to React during click.
    const checkBox = (selector:string) => {
      const box = get<HTMLInputElement>(selector);
      assert.ok(!box.disabled && !box.checked);
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"checked")!.set!.call(box,true);
      box.dispatchEvent(new window.Event("click",{bubbles:true}));
    };
    const board = '.board-modal[role="dialog"][aria-modal="true"]';
    const action = (name:string) => get('[data-action="'+name+'"]').click();
    const opened = () => wait(()=>document.querySelector(board) && all("[data-board-column]").length===4,"open board");
    const closed = () => wait(()=>!document.querySelector(board),"close board");
    const active = (sessionId:string) => document.querySelector(".session-item.active")?.getAttribute("data-session-id")===sessionId;
    get(".board-toggle").click();
    await opened();
    assert.deepEqual(all("[data-board-column]").map(el=>el.getAttribute("data-board-column")),["todo","in_progress","review","done"]);
    key(board,"Escape");
    await closed();
    await pick("action:board");
    await opened();
    get(".board-backdrop").click();
    await closed();
    assert.ok(key(main,"K",{ctrlKey:true,shiftKey:true}).defaultPrevented);
    await opened();
    key(board,"x",{metaKey:true,shiftKey:true,code:"KeyK"});
    await closed();
    get(".board-toggle").click();
    await opened();
    console.log("PASS · R22 Board button, palette, shortcuts, backdrop and Escape");

    const createCard = async (title:string) => {
      action("new-card");
      await wait(()=>document.querySelector('.board-modal [name="title"]'),"card form");
      await editStudio('.board-modal [name="title"]',title);
      action("save-card");
      await wait(()=>document.querySelector("[data-board-card]")?.textContent?.includes(title),"created card");
    };
    await createCard("draft task");
    action("edit-card");
    await wait(()=>document.querySelector('.board-modal [name="description"]'),"edit card");
    await editStudio('.board-modal [name="description"]',"edited task");
    action("save-card");
    await wait(()=>document.querySelector("[data-board-card]")?.textContent?.includes("edited task"),"edited card");
    for (const status of ["in_progress","review","done","todo"]) {
      choose('[data-action="move-status"]',status);
      await wait(()=>document.querySelector('[data-board-column="'+status+'"] [data-board-card]') &&
        server.store.listBoardCards()[0].status===status,"move "+status);
    }
    action("delete-card");
    await wait(()=>!document.querySelector("[data-board-card]") && !server.store.countBoardCards(),"delete card");
    console.log("PASS · R22 create, edit, move across four columns and delete");

    await createCard("hold board");
    choose('.board-modal [name="backendId"]',"test:b");
    await Bun.sleep(15);
    action("dispatch-card");
    await closed();
    const bound = () => server.store.listBoardCards()[0].sessionId!;
    const standalone = bound();
    await wait(()=>active(standalone) && document.querySelector(".msg-streaming")?.textContent?.includes("reply hold board"),"standalone dispatch");
    assert.equal(server.store.getSession(standalone)?.parentSessionId,undefined);
    assert.equal(server.store.listBoardCards()[0].status,"in_progress");
    get(".board-toggle").click();
    await wait(()=>document.querySelector(".board-card .session-run-dot"),"board running indicator");
    action("open-card-session");
    await closed();
    server.runManager.cancel(standalone);
    await wait(()=>!server.runManager.isRunning(standalone) && !document.querySelector(".msg-streaming"),"stop standalone");
    get(".board-toggle").click();
    await wait(()=>document.querySelector("[data-board-card]"),"reopen card");
    checkBox('.board-modal [name="asWorker"]');
    checkBox('.board-modal [name="isolated"]');
    await Bun.sleep(15);
    action("dispatch-card");
    await closed();
    const worker = bound();
    await wait(()=>active(worker) && document.querySelector(".worker-origin")?.textContent?.includes("隔离盲审"),"worker dispatch");
    assert.equal(server.store.getSession(worker)?.parentSessionId,standalone);
    assert.equal(get(".session-item.active").getAttribute("data-backend"),"test:b");
    assert.equal(get(".session-item.active .session-worker-tag").textContent,"board");
    assert.equal(all(".workers-bar").length,0);
    get(".board-toggle").click();
    await opened();
    assert.ok(get<HTMLInputElement>('.board-modal [name="asWorker"]').disabled);
    key(board,"Escape");
    await closed();
    action("open-lead-session");
    await wait(()=>active(standalone) && document.querySelector('[data-worker-id="'+worker+'"]'),"return to Lead");
    assert.match(get(".workers-bar").textContent!,/Workers \(1\/8\)/);
    console.log("PASS · R22 independent and isolated Worker dispatch, live status, child guard and Lead return");

    action("new-worker");
    await wait(()=>document.querySelector('.workers-bar [name="prompt"]'),"worker form");
    await editStudio('.workers-bar [name="prompt"]',"check task");
    await editStudio('.workers-bar [name="role"]',"QA");
    checkBox('.workers-bar [name="isolated"]');
    await Bun.sleep(15);
    action("spawn-worker");
    await wait(()=>all("[data-worker-id]").length===2,"worker created");
    const second = server.store.listWorkers(standalone)[1];
    assert.equal(second.workerRole,"QA");
    assert.equal(second.isolated,true);
    get('[data-worker-id="'+second.id+'"] [data-action="open-worker"]').click();
    await wait(()=>active(second.id) && document.querySelector(".worker-origin")?.textContent?.includes("QA"),"open worker");
    action("open-lead-session");
    await wait(()=>active(standalone) && all("[data-worker-id]").length===2,"back to worker list");
    server.runManager.cancel(worker);
    await wait(()=>document.querySelector('[data-worker-id="'+worker+'"][data-status="idle"]'),"worker end event");
    console.log("PASS · R22 inline Worker creation, switch, return and SSE refresh");

    const originalFetch = intercept!;
    const writeGate = Promise.withResolvers<void>();
    const cardPatches: object[] = [];
    intercept = async (url, init) => {
      if (url.startsWith("/api/board/cards/") && init?.method==="PUT") {
        cardPatches.push(JSON.parse(String(init.body)));
        if (cardPatches.length===1) await writeGate.promise;
      }
      return originalFetch(url,init)!;
    };
    get(".board-toggle").click();
    await wait(()=>document.querySelector("[data-board-card]"),"board before delayed update");
    choose('[data-action="move-status"]',"review");
    await wait(()=>cardPatches.length===1,"delayed PUT");
    key(board,"Escape");
    await closed();
    get(".board-toggle").click();
    await wait(()=>document.querySelector('[data-board-column="in_progress"] [data-board-card]'),"reopen before commit");
    action("edit-card");
    await wait(()=>document.querySelector('.board-modal [name="title"]'),"open stale editor");
    await editStudio('.board-modal [name="title"]',"edited after reopen");
    writeGate.resolve();
    await wait(()=>document.querySelector('[data-board-column="review"] [data-board-card]'),"late PUT refreshes reopened board");
    action("save-card");
    await wait(()=>document.querySelector('[data-board-column="review"] [data-board-card]')?.textContent?.includes("edited after reopen"),"preserve status");
    assert.deepEqual(cardPatches,[{status:"review"},{title:"edited after reopen"}]);
    assert.equal(server.store.listBoardCards()[0].status,"review");
    intercept = originalFetch;
    key(board,"Escape");
    await closed();
    console.log("PASS · R22 delayed Board write refreshes reopened dialog and stale edit sends only the diff");

    for (let n=2;n<8;n++) {
      const response = await originalFetch("/api/sessions/"+standalone+"/workers",{method:"POST",body:JSON.stringify({prompt:"task "+n})});
      assert.equal(response!.status,201);
    }
    const atCapacity = () => get<HTMLButtonElement>('[data-action="new-worker"]').disabled;
    await wait(()=>all("[data-worker-id]").length===8 && atCapacity() && !server.runManager.listRuns().length,"8/8 worker limit");
    const removeWorker = '.session-item[data-session-id="'+second.id+'"] [data-action="delete"]';
    const expandWorkers = document.querySelector<HTMLButtonElement>('[data-parent-id="'+standalone+'"][aria-expanded="false"]');
    expandWorkers?.click();
    await wait(()=>document.querySelector(removeWorker)&&!get<HTMLButtonElement>(removeWorker).disabled,"idle Worker deletable");
    get(removeWorker).click();
    await confirmDelete();
    await wait(()=>!server.store.getSession(second.id) && all("[data-worker-id]").length===7 && !atCapacity(),"delete restores worker capacity");
    assert.match(get(".workers-bar").textContent!,/Workers \(7\/8\)/);
    console.log("PASS · R22 deleting idle Worker refreshes active Lead capacity");
  } finally {
    resume.resolve();
    root.unmount();
    await server.close();
    intercept = undefined;
  }
}

// R23 — exercise the actual composer, HTTP/SSE path and media lifecycle in Domino.
{
  persistent.clear();
  storage.clear();
  const server = await createVidecyApp({cwd:process.cwd(),pluginsDir:resolve("plugins"),dbPath:":memory:",watchPlugins:false});
  const create = (title:string) => server.store.createSession({title,cwd:process.cwd(),backendId:"local:harness"});
  const other = create("Other media");
  const {id} = create("Media");
  server.store.appendMessage({sessionId:id,role:"assistant",content:"## **你好** [世界](https://example.org)\n\n```ts\ncode\n```"});
  const route = (url:string,init?:RequestInit) => server.fetch(new Request("http://localhost"+url,init));
  intercept = route;
  const button = (name:string) => get<HTMLButtonElement>('[data-action="'+name+'"]');
  const switchTo = async (target:string) => {
    const selector = '.session-item[data-session-id="'+target+'"]';
    await wait(()=>document.querySelector(selector),"media session present");
    get(selector).click();
    await wait(()=>document.querySelector(selector+".active") && !area().disabled,"media session selected");
  };
  const previewCount = () => all(".composer .composer-attachments img").length;
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const png = new File([Buffer.from(data,"base64")],"pixel.png",{type:"image/png"});
  const chooseFiles = (...files:File[]) => {
    const input = button("attach-image-input");
    Object.defineProperty(input,"files",{value:files,configurable:true});
    input.dispatchEvent(new window.Event("change",{bubbles:true}));
  };
  const root = mount(true);
  let recognition: Recognition, started = 0, stopped = 0, cancelled = 0;
  class Recognition {
    onresult?: (event:unknown)=>void;
    start() { recognition = this; started++; }
    stop() { stopped++; }
    result(transcript:string,isFinal:boolean) {
      this.onresult?.({resultIndex:0,results:[{0:{transcript},isFinal}]});
    }
  }
  const spoken: Array<{text:string;onend?:()=>void}> = [];
  try {
    await switchTo(id);
    await wait(()=>document.querySelector(".msg-actions"),"assistant loaded");
    assert.equal(button("voice-input").disabled,true);
    assert.match(button("voice-input").title,/Web Speech API/);
    assert.equal(button("speak-message").disabled,true);
    assert.match(button("speak-message").title,/Speech Synthesis/);
    console.log("PASS · R23 unsupported speech controls are disabled with explanations");

    chooseFiles(new File(["bad"],"x.svg",{type:"image/svg+xml"}));
    await expectError("PNG");
    chooseFiles(new File([new Uint8Array(2097153)],"big.png",{type:"image/png"}));
    await expectError("2 MiB");
    chooseFiles(png);
    await wait(()=>previewCount()===1,"file thumbnail");
    const paste = new window.Event("paste",{bubbles:true,cancelable:true});
    Object.assign(paste,{clipboardData:{files:[png]}});
    area().dispatchEvent(paste);
    await wait(()=>previewCount()===2,"pasted thumbnail");
    assert.ok(paste.defaultPrevented);
    button("remove-attachment").click();
    await wait(()=>previewCount()===1,"remove one image");
    const itemsPaste = new window.Event("paste",{bubbles:true,cancelable:true});
    Object.assign(itemsPaste,{clipboardData:{files:[],items:[{kind:"file",type:"image/png",getAsFile:()=>png}]}});
    area().dispatchEvent(itemsPaste);
    await wait(()=>previewCount()===2,"clipboard items");
    button("remove-attachment").click();
    await wait(()=>previewCount()===1,"remove pasted image");
    await switchTo(other.id);
    assert.equal(previewCount(),0);
    await switchTo(id);
    assert.equal(previewCount(),1);
    intercept = (url,init) => url.endsWith("/run") ? Promise.resolve(Response.json({error:"image rejected"},{status:400})) : route(url,init);
    get(".composer .btn-primary").click();
    await expectError("image rejected");
    assert.equal(previewCount(),1);
    intercept = route;
    get(".composer .btn-primary").click();
    await wait(()=>document.querySelector(".msg-attachments img") && !document.querySelector(".msg-streaming"),"image-only message");
    assert.equal(previewCount(),0);
    assert.equal(server.store.listMessages(id)[1].meta?.attachments?.[0]?.dataUrl,"data:image/png;base64,"+data);
    assert.ok(![...persistent.values(),...storage.values()].join("").includes(data));
    button("preview-image").click();
    await wait(()=>document.querySelector(".lightbox-dialog img"),"image dialog");
    assert.equal(get(".lightbox-dialog img").getAttribute("src"),"data:image/png;base64,"+data);
    const esc = new window.Event("keydown",{bubbles:true,cancelable:true});
    Object.assign(esc,{key:"Escape"});
    button("close-lightbox").dispatchEvent(esc);
    await wait(()=>!document.querySelector(".lightbox-backdrop"),"lightbox Escape");
    assert.ok(esc.defaultPrevented);
    assert.ok(document.querySelector(".msg-attachments img"));
    console.log("PASS · R23 select, paste, reject, remove, switch, restore on failure, image-only send and lightbox Escape");

    window.webkitSpeechRecognition = Recognition;
    window.speechSynthesis = {speak:(u:any)=>spoken.push(u),cancel:()=>cancelled++};
    window.SpeechSynthesisUtterance = class { constructor(public text:string) {} };
    await type("草稿");
    button("voice-input").click();
    await wait(()=>started===1 && button("voice-input").getAttribute("aria-pressed")==="true","start dictation");
    recognition!.result("临时",false);
    await wait(()=>document.querySelector(".composer-wrap")?.textContent?.includes("临时"),"interim words");
    assert.equal(area().value,"草稿");
    recognition!.result("听写",true);
    await wait(()=>area().value==="草稿听写","final words");
    button("speak-message").click();
    await wait(()=>spoken.length===1,"speak");
    assert.equal(spoken[0].text,"你好 世界 code");
    button("speak-message").click();
    await wait(()=>button("speak-message").textContent==="朗读" && cancelled>0,"stop reading");
    button("speak-message").click();
    await wait(()=>spoken.length===2,"restart reading");
    spoken[0].onend?.();
    await Bun.sleep(15);
    assert.equal(button("speak-message").textContent,"停止朗读");
    const beforeSwitch = cancelled;
    await switchTo(other.id);
    assert.ok(stopped===1 && cancelled>beforeSwitch);
    recognition!.result("迟到",true);
    await switchTo(id);
    assert.equal(area().value,"草稿听写");
    button("voice-input").click();
    await wait(()=>started===2,"restart dictation");
    get(".composer .btn-primary").click();
    await wait(()=>stopped===2 && !area().value && !document.querySelector(".msg-streaming"),"send stops recognition");
    button("speak-message").click();
    await wait(()=>spoken.length===3,"reading before tab change");
    const beforeTab = cancelled;
    get(".studio-toggle").click();
    await wait(()=>cancelled>beforeTab,"tab change stops speech");
    get(".studio-toggle").click();
    await wait(()=>document.querySelector(".msg-actions") && !area().disabled,"return to chat");
    await server.kernel.mountPlugin({name:"verify:speech", setup(ctx) {
      ctx.onBeforeRun(async ({request}) => {
        if (request.prompt === "hold for speech" && !request.signal.aborted) {
          await new Promise<void>(resolve => request.signal.addEventListener("abort",()=>resolve(),{once:true}));
        }
      });
    }});
    const submitDuringSpeech = async (prompt:string, steer = false) => {
      await type(prompt);
      button("speak-message").click();
      await wait(()=>button("speak-message").textContent==="停止朗读","reading before "+prompt);
      const before = cancelled;
      (steer ? button("steer") : get(".composer .btn-primary")).click();
      assert.equal(cancelled,before+1,"speech cancelled synchronously on "+prompt);
    };
    await submitDuringSpeech("hold for speech");
    await wait(()=>document.querySelector('[data-action="steer"]') && !area().value,"active speech turn");
    await submitDuringSpeech("queued during speech");
    await wait(()=>document.querySelector(".queue-item")?.textContent?.includes("queued during speech") && !area().value,"queued speech turn");
    await submitDuringSpeech("steered during speech",true);
    await wait(()=>!server.runManager.isRunning(id) && !document.querySelector(".msg-streaming"),"speech turns drained");
    assert.deepEqual(server.store.listMessages(id).filter(m=>m.role==="user").slice(-3).map(m=>m.content),
      ["hold for speech","steered during speech","queued during speech"]);
    console.log("PASS · R23 send, enqueue and Steer synchronously stop active speech");

    button("voice-input").click();
    button("speak-message").click();
    await wait(()=>started===3 && spoken.length===7,"media before unmount");
    console.log("PASS · R23 final dictation, stale results, Markdown speech, stop, switch and send cleanup");
  } finally {
    const beforeUnmount = cancelled;
    root.unmount();
    await server.close();
    intercept = undefined;
    delete window.webkitSpeechRecognition;
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    if (started===3) {
      assert.ok(stopped===3 && cancelled>beforeUnmount);
      console.log("PASS · R23 unmount stops both speech APIs");
    }
  }
}

// Project trees, non-destructive composer actions, and IME guards in the mounted workbench.
{
  persistent.clear();
  storage.clear();
  const server=await createVidecyApp({cwd:process.cwd(),pluginsDir:resolve("plugins"),dbPath:":memory:",watchPlugins:false});
  intercept=(url,init)=>server.fetch(new Request("http://localhost"+url,init));
  const create=(title:string,parentSessionId?:string)=>server.store.createSession({title,parentSessionId,cwd:process.cwd(),backendId:"local:harness"});
  const groups=[0,4,5,6].map(n=>{
    const main=create("项目 "+n);
    for(let i=0;i<n;i++)create("子会话 "+n+"-"+i,main.id);
    return main;
  });
  const six=groups[3],five=groups[2];
  const children=(id:string)=>server.store.listSessions().filter(s=>s.parentSessionId===id);
  const sixth=children(six.id)[5];
  server.store.updateSession(groups[0].id,{pinned:true});
  const toggle=(id:string)=>get('[data-parent-id="'+id+'"]');
  const action=(name:string)=>get<HTMLButtonElement>('[data-composer-action="'+name+'"]');
  const toolbar=(name:string)=>get('[data-toolbar-item="'+name+'"]');
  const loaded=()=>document.querySelector(".session-item.active")&&!area().disabled;
  let root=mount();
  try{
    await wait(loaded,"project list");
    assert.deepEqual(all("[data-toolbar-item]").map(b=>b.getAttribute("data-toolbar-item")),
      ["favorite","pin","message-count","outline","run-action","files","changes","commit","terminal","browser","artifacts","sidechat","more-tabs","window-controls"]);
    assert.equal(all('[data-toolbar-item="window-controls"] button[disabled]').length,2);
    assert.deepEqual(all("[data-composer-action]").map(b=>b.getAttribute("data-composer-action")),
      ["attach-file","more-options","select-cwd","reasoning-effort","select-model","optimize-prompt","send"]);
    assert.equal(all(".show-children").length,2);
    assert.equal(all(".session-item").length,16);
    assert.equal(toggle(five.id).textContent,"显示全部（还有 1 条）");
    assert.equal(toggle(six.id).textContent,"显示全部（还有 2 条）");
    toggle(six.id).click();
    await wait(()=>all(".session-item").length===18,"expand six");
    assert.equal(toggle(five.id).getAttribute("aria-expanded"),"false");
    assert.equal(toggle(six.id).textContent,"收起");
    toggle(six.id).click();
    await wait(()=>all(".session-item").length===16,"collapse six");
    get(".command-palette-trigger").click();
    await wait(()=>document.querySelector('[data-item-id="session:'+sixth.id+'"]'),"sixth command palette entry");
    get('[data-item-id="session:'+sixth.id+'"]').click();
    await wait(()=>document.querySelector('[data-session-id="'+sixth.id+'"].active')&&loaded(),"reveal selected child");
    assert.equal(toggle(six.id).getAttribute("aria-expanded"),"true");
    toggle(six.id).click();
    await Bun.sleep(20);
    assert.equal(toggle(six.id).getAttribute("aria-expanded"), "true");
    assert.ok(document.querySelector('[data-session-id="'+sixth.id+'"].active'), "collapse must not hide the selected sixth child");
    assert.equal(toggle(five.id).getAttribute("aria-expanded"), "false");
    get(".sidebar-tools button:nth-child(2)").click();
    await wait(()=>document.querySelector('[data-session-id="'+groups[0].id+'"].active')&&loaded(),"history back");
    toggle(six.id).click();
    await wait(()=>toggle(six.id).getAttribute("aria-expanded")==="false", "collapse after leaving sixth child");
    get(".sidebar-tools button:nth-child(3)").click();
    await wait(()=>document.querySelector('[data-session-id="'+sixth.id+'"].active')&&loaded(),"history forward");
    console.log("PASS · selected sixth child stays visible until selection changes");
    console.log("PASS · 0/4/5/6 children, independent fold, automatic reveal, history and strict control order");
    action("more-options").click();
    await wait(()=>all('[data-menu="options"] button').length===6,"options");
    assert.deepEqual(all('[data-menu="options"] button').map(el=>el.textContent),["让此会话持续工作","定时发送","删除","重复回复","工具与技能","隐身模式"]);
    assert.ok(buttons("重复回复")[0].disabled);
    buttons("隐身模式")[0].click();
    await wait(()=>server.store.getSession(sixth.id)?.isolated&&loaded(),"isolation");
    action("reasoning-effort").click();
    await wait(()=>buttons("高").length,"effort");
    buttons("高")[0].click();
    await wait(()=>server.store.getSession(sixth.id)?.reasoningEffort==="high"&&loaded(),"effort patch");
    const count=runs.length;
    await type("@pack");
    await wait(()=>document.querySelector(".mention-popover"),"IME file picker");
    for(const mods of [{isComposing:true},{keyCode:229},{keyCode:229,ctrlKey:true,shiftKey:true}]){
      const e=new window.Event("keydown",{bubbles:true,cancelable:true});
      Object.assign(e,{key:"Enter",...mods});
      area().dispatchEvent(e);
      assert.equal(e.defaultPrevented,false);
      await Bun.sleep(10);
      assert.equal(area().value,"@pack");
      assert.ok(document.querySelector(".mention-popover"));
    }
    const original="  需要优化\n  保留原文  ";
    await type(original);
    action("optimize-prompt").click();
    await wait(()=>document.querySelector('[data-action="restore-original-prompt"]'),"local optimization");
    assert.match(get(".composer-notice").textContent!,/本地规则整理/);
    await type(area().value+" 编辑");
    get('[data-action="restore-original-prompt"]').click();
    await wait(()=>area().value===original,"restore exact draft");
    assert.equal(runs.length,count);
    const input=area();
    for(const name of ["outline","files","changes","commit","terminal","browser","sidechat","sidechat"]){
      toolbar(name).click();
      await Bun.sleep(30);
      assert.ok(input===area());
      assert.equal(area().value,original);
    }
    await send("重试同一条消息");
    await type("保留新草稿");
    action("more-options").click();
    await wait(()=>buttons("重复回复").length,"repeat available");
    buttons("重复回复")[0].click();
    await wait(()=>server.store.listMessages(sixth.id).length===4&&!document.querySelector(".msg-streaming"),"append repeat");
    assert.equal(area().value,"保留新草稿");
    assert.deepEqual(server.store.listMessages(sixth.id).filter(m=>m.role==="user").map(m=>m.content),["重试同一条消息","重试同一条消息"]);
    action("more-options").click();
    await wait(()=>buttons("让此会话持续工作").length,"continuation option");
    buttons("让此会话持续工作")[0].click();
    await wait(()=>server.store.getSession(sixth.id)?.keepWorking && loaded(),"continuation enabled");
    const gates = Array.from({length:4}, () => Promise.withResolvers<void>());
    let round = 0;
    await server.kernel.mountPlugin({name:"verify:progress", setup(ctx) {
      ctx.onBeforeRun(() => gates[round++].promise);
    }});
    try {
      await type("检查剩余轮次");
      get(".composer .btn-primary").click();
      for (const [i, gate] of gates.entries()) {
        await wait(() => round === i+1 && document.querySelector(".composer-notice")?.textContent?.includes(
          "剩余自动续跑 "+(3-i)+" 轮"), "continuation countdown "+(3-i));
        gate.resolve();
      }
      await wait(()=>!document.querySelector(".msg-streaming") && loaded(),"continuation completed");
      assert.equal(round,4);
      console.log("PASS · live composer displays 3 → 2 → 1 → 0 continuation rounds");
    } finally {
      for (const gate of gates) gate.resolve();
      await server.kernel.unmountPlugin("verify:progress");
    }
    buttons("隐藏工具栏")[0].click();
    await wait(()=>!document.querySelector(".toolbar"),"hide");
    root.unmount();
    root=mount();
    await wait(()=>document.querySelector("[data-action=restore-toolbar]")&&loaded(),"persist hidden");
    get("[data-action=restore-toolbar]").click();
    await wait(()=>all("[data-toolbar-item]").length===14,"restore toolbar");
    console.log("PASS · IME, six options, isolation, effort, restore, append-only repeat, panels, toolbar persistence");
  }finally{
    root.unmount();
    await server.close();
    intercept=undefined;
  }
}

// Desktop window controls must remain usable with the toolbar hidden.
{
  const { TopBar } = await import("../src/web/TopBar");
  const errors: unknown[] = [];
  const controls = '[data-toolbar-item="window-controls"]';
  const root = createRoot(document.getElementById("root")!);
  window.__VIDECY_DESKTOP__ = {
    minimize: async () => { throw new Error("minimize"); },
    toggleMaximize: async () => { throw new Error("toggleMaximize"); },
    close: async () => { throw new Error("close"); },
  };
  try {
    root.render(createElement(TopBar, {
      lang:"zh-CN",features:DEFAULT_UI_SETTINGS.visibleFeatures,
      session: null, count: 0, locked: false, collapsed: false, panel: "none",
      toggleSidebar() {}, setPanel() {}, patch() {}, actions: null, extras: null,
      reportError: error => errors.push(error),
    }));
    await wait(() => document.querySelector(".toolbar > " + controls), "desktop toolbar");
    buttons("隐藏工具栏")[0].click();
    await wait(() => document.querySelector("[data-action=restore-toolbar]"), "desktop hide");
    assert.equal(document.querySelector(".toolbar"), null);
    const actions = all(".topbar > [data-action=restore-toolbar] + " + controls + " button");
    assert.equal(actions.length, 3);
    for (const [index, button] of actions.entries()) {
      button.click();
      await wait(() => errors.length === index + 1, "desktop bridge error: " + button.title);
    }
    assert.deepEqual(errors.map(e => (e as Error).message), ["minimize", "toggleMaximize", "close"]);
    get("[data-action=restore-toolbar]").click();
    await wait(() => document.querySelector(".toolbar > " + controls), "desktop restore");
    assert.equal(all(controls).length, 1);
    console.log("PASS · desktop window controls persist and report bridge failures");
  } finally {
    root.unmount();
    delete window.__VIDECY_DESKTOP__;
    persistent.delete("videcy:toolbar-hidden");
  }
}

// Phase 4 · live settings, key recording and independent session actions.
{
  persistent.clear();
  storage.clear();
  const server = await createVidecyApp({
    cwd: process.cwd(),
    pluginsDir: resolve("plugins"),
    dbPath: ":memory:",
    watchPlugins: false,
  });
  const api = (path: string, init?: RequestInit) => server.fetch(new Request("http://localhost" + path, init));
  intercept = api;
  const write = async (ns: string, body: object, method = "PUT") => {
    const res = await api("/api/settings/" + ns, { method, body: JSON.stringify(body) });
    assert.ok(res.ok, ns + " " + res.status);
  };
  const key = (key: string, mods: Partial<KeyboardEvent> = { ctrlKey: true }) => {
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(event, { key, ...mods });
    (document.querySelector(".settings-modal") ?? area()).dispatchEvent(event);
    return event.defaultPrevented;
  };
  const attr = (name: string) => document.documentElement.getAttribute(name);
  const css = (name: string) => document.documentElement.style.getPropertyValue("--" + name);
  const active = () => get(".session-item.active").getAttribute("data-session-id")!;
  const tab = async (name: string) => {
    get('[data-settings-tab="' + name + '"]').click();
    await wait(() => document.querySelector('.settings-body[data-section="' + name + '"]'), name);
    assert.equal(all('[role="dialog"][aria-modal="true"]').length, 1);
  };
  const ids = Array.from(
    { length: 6 },
    (_, i) => server.store.createSession({ cwd: process.cwd(), backendId: "local:harness", title: "Session " + i }).id,
  );
  server.store.updateSession(ids[0], { pinned: true });
  server.store.appendMessage({ sessionId: ids[0], role: "user", content: "question" });
  server.store.appendMessage({
    sessionId: ids[0],
    role: "assistant",
    content: "$x^2$\n```ts\nlet x = 1\n```",
    meta: { finishReason: "aborted" },
  });
  const root = mount();
  try {
    await wait(
      () => document.querySelector(".code-block") && !area().disabled && document.querySelector(".device .online"),
      "phase4 bootstrap",
    );
    assert.equal(all(".session-item").length, 6);
    assert.equal(document.querySelector(".md-math"), null);
    await write("general", { language: "en-US" });
    await write("chat", { singleDollarMath: true, quickReplySuggestions: true });
    await write("ui", {
      visibleFeatures: { ...DEFAULT_UI_SETTINGS.visibleFeatures, board: false, sidechat: false },
      sidebarWidth: 320,
      replyStyle: "classic",
      strongColor: "#E11D48",
      fontFamily: "Inter",
      codeFontFamily: "Mono",
      terminalFontSize: 18,
      terminalFontFamily: "Console",
      wordWrap: true,
      showLineNumbers: false,
      projectRecentLimit: 2,
      projectThreadSort: "title",
    });
    await wait(
      () => attr("lang") === "en-US" && attr("data-reply-style") === "classic" && document.querySelector(".md-math"),
      "language and math",
    );
    assert.equal(get('[data-composer-action="send"] .btn-primary').title, "Send");
    assert.equal(css("font-sans"), "Inter");
    assert.equal(css("font-mono"), "Mono");
    assert.equal(css("strong-color"), "#E11D48");
    assert.equal(css("sidebar-width"), "320px");
    assert.equal(css("terminal-font-size"), "18px");
    assert.equal(css("terminal-font-family"), "Console");
    assert.equal(document.querySelector(".board-toggle,[data-toolbar-item=sidechat],.code-line-no"), null);
    assert.ok(get('.code-block[data-line-numbers="off"][data-word-wrap="on"]'));
    assert.equal(all(".session-item").length, 2);
    get("[data-project-more]").click();
    await wait(() => all(".session-item").length === 6, "expand recent");
    await write("ui", { sidebarMode: "simple", fontFamily: "", showLineNumbers: true });
    await wait(
      () => document.querySelector(".code-line-no") && !document.querySelector(".group-heading"),
      "simple sidebar",
    );
    assert.ok(!css("font-sans"));
    const selectedNode = get(".msg-body").firstChild!;
    window.getSelection = () => ({ anchorNode: selectedNode, focusNode: selectedNode, toString: () => "example" });
    for (const target of ["ja", "en-US"]) {
      await write("general", { translateTargetLanguage: target, language: target === "ja" ? "zh-CN" : "en-US" });
      await wait(() => attr("lang") === (target === "ja" ? "zh-CN" : "en-US"), "translation target");
      document.dispatchEvent(new window.Event("selectionchange"));
      await wait(() => document.querySelector(".selection-action-bar"), "selection");
      all(".selection-action-bar button")[1].click();
      await wait(() => area().value.includes(target) && area().value.includes("example"), "translation " + target);
    }
    await write("chat", { selectionActions: [], singleDollarMath: false });
    await wait(() => !document.querySelector(".md-math"), "plain markdown");
    document.dispatchEvent(new window.Event("selectionchange"));
    await Bun.sleep(20);
    assert.equal(document.querySelector(".selection-action-bar"), null);
    delete window.getSelection;
    await type("");
    await write("themes", { lightPreset: "solarized-light", darkPreset: "nord" });
    await wait(() => css("surface-main") === "#fdf6e3", "light preset");
    key("A", { ctrlKey: true, altKey: true, shiftKey: true });
    await wait(() => css("surface-main") === "#2e3440", "dark preset");
    await write("custom-themes", { id: "ink", name: "Ink", base: "dark", colors: { accent: "#abcdef" } }, "POST");
    await write("themes", { darkPreset: "ink" });
    await wait(() => css("accent") === "#abcdef", "custom palette");
    await write("custom-themes/ink", {}, "DELETE");
    await wait(() => !css("accent"), "delete active theme");
    await write("voice", { inputEnabled: false });
    await wait(() => !document.querySelector('[data-action="voice-input"]'), "dictation disabled");
    assert.ok(key(","));
    await wait(() => document.querySelector(".settings-modal"), "settings");
    assert.ok(get(".settings-nav h2").textContent?.includes("Settings"));
    for (const name of ["themes", "voice", "tokenSavings", "keybindings"]) await tab(name);
    assert.equal(all("[data-binding]").length, 43);
    const record = '[data-binding="openSettings"] [data-action="record"]';
    get(record).click();
    await wait(() => get(record).getAttribute("aria-pressed") === "true", "record settings");
    key("n");
    await wait(() => document.querySelector('[data-binding="newChat"][data-conflict="true"]'), "conflict");
    key("h");
    await wait(() => get(record).textContent?.includes("⌘H"), "rebound");
    key("Escape", {});
    await wait(() => !document.querySelector(".settings-modal"), "close");
    assert.equal(get(".settings-toggle").title, "设置 (⌘H)");
    assert.equal(key(","), false);
    assert.equal(key("h", { ctrlKey: true, isComposing: true }), false);
    assert.equal(key("h"), true);
    await wait(() => document.querySelector(".settings-modal"), "new shortcut");
    await tab("keybindings");
    get('[data-binding="openSettings"] button:nth-child(1)[data-action="record"]').click();
    await wait(() => get(record).getAttribute("aria-pressed") === "true", "record clear");
    key("Delete", {});
    await wait(() => get(record).textContent?.includes("未绑定"), "clear");
    key("Escape", {});
    await wait(() => !document.querySelector(".settings-modal"), "close cleared");
    assert.equal(key("h"), false);
    await write("reset", { namespace: "keybindings" }, "POST");
    await write("general", { language: "zh-CN" });
    await wait(() => attr("lang") === "zh-CN", "reset settings key");
    assert.ok(key(","));
    await wait(() => document.querySelector(".settings-modal"), "reset binding");
    key("Escape", {});
    await wait(() => !document.querySelector(".settings-modal"), "escape");
    key("u");
    await wait(() => document.querySelector('[data-section="usage"]'), "usage shortcut");
    key("Escape", {});
    await wait(() => !document.querySelector(".settings-modal"), "close usage");
    key("p");
    await wait(() => document.querySelector('[data-action="find-file"]'), "find file");
    key("f", { ctrlKey: true, altKey: true });
    await wait(() => document.querySelector(".artifact-panel.maximized"), "maximize");
    key("Escape", {});
    await wait(() => !document.querySelector(".artifact-panel"), "close panel");
    await write("ui", { confirmStopRunningTerminal: true, terminalFontSize: 19 });
    await wait(() => css("terminal-font-size") === "19px", "stop confirmation enabled");
    key("j");
    await wait(() => document.querySelector(".artifact-term-input"), "terminal shortcut");
    const terminal = get<HTMLInputElement>(".artifact-term-input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      terminal,
      JSON.stringify(process.execPath) + ' -e "setTimeout(()=>{}, 30000)"',
    );
    terminal.dispatchEvent(new window.Event("input", { bubbles: true }));
    await wait(() => !get<HTMLButtonElement>('[data-action="terminal-run"]').disabled, "command ready");
    get('[data-action="terminal-run"]').click();
    const stop = '[data-action="terminal-stop"]';
    await wait(() => !get<HTMLButtonElement>(stop).disabled, "command started");
    get(stop).click();
    await wait(() => document.querySelector("[data-confirm-stop-terminal]"), "inline stop");
    assertNoCurtain("[data-confirm-stop-terminal] button");
    get("[data-confirm-stop-terminal] button").click();
    await wait(() => !document.querySelector("[data-confirm-stop-terminal]"), "cancel stop");
    assert.equal(get<HTMLButtonElement>(stop).disabled, false);
    get(stop).click();
    await wait(() => document.querySelector("[data-confirm-stop-terminal]"), "confirm again");
    all("[data-confirm-stop-terminal] button")[1].click();
    await wait(
      () => document.querySelector(".artifact-term-body .artifact-meta")?.textContent?.includes("stopped"),
      "confirmed stop",
    );
    key("Escape", {});
    await wait(() => !document.querySelector(".artifact-panel"), "close terminal");
    let heard = "";
    const spoken: Array<{ text: string; rate: number; voice: { name: string } }> = [];
    window.SpeechRecognition = class {
      lang = "";
      start() {
        heard = this.lang;
      }
      stop() {}
    };
    window.SpeechSynthesisUtterance = class {
      constructor(public text: string) {}
    };
    window.speechSynthesis = { speak: (u: any) => spoken.push(u), getVoices: () => [{ name: "Example" }], cancel() {} };
    assert.equal(key("v", { ctrlKey: true, shiftKey: true }), false);
    await write("voice", {
      inputEnabled: true,
      language: "ja-JP",
      ttsVoice: "Example",
      ttsRate: 1.25,
      autoReadReplies: true,
      readNotifications: true,
    });
    await wait(() => document.querySelector('[data-action="voice-input"]'), "dictation enabled");
    key("v", { ctrlKey: true, shiftKey: true });
    await wait(() => heard === "ja-JP", "dictation language");
    key("v", { ctrlKey: true, shiftKey: true });
    const id = active(),
      before = server.store.listMessages(id).length;
    const shift = { ctrlKey: true, shiftKey: true };
    key("y", shift);
    await wait(
      () =>
        server.store.listMessages(id).length > before &&
        !area().disabled &&
        document.querySelector(".quick-reply-suggestions button"),
      "retry and suggestions",
    );
    assert.ok(spoken.some((u) => u.rate === 1.25 && u.voice.name === "Example" && u.text.includes("question")));
    const background = server.runManager.submit({ sessionId: ids[2], prompt: "background" });
    assert.equal(background.kind, "stream");
    if (background.kind === "stream") await new Response(background.stream).text();
    await wait(() => spoken.some((u) => u.text === "后台任务完成"), "background speech");
    delete window.SpeechRecognition;
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    get(".quick-reply-suggestions button").click();
    await wait(() => area().value.length > 0, "apply suggestion");
    key("Backspace", shift);
    await wait(() => document.querySelector("[data-confirm-delete]"), "delete confirmation");
    get('[data-action="cancel-delete"]').click();
    assert.ok(server.store.getSession(id));
    key("a", shift);
    await wait(() => server.store.getSession(id)?.archivedAt && active() !== id, "archive thread");
    for (const [i, folder] of ["src", "plugins", "tests"].entries()) {
      const path = resolve(folder);
      const sessionId = ids[i + 1];
      server.store.updateSession(sessionId, { cwd: path });
      server.store.saveWorktree({ path, sessionId, repoRoot: process.cwd(), branch: folder, createdAt: i });
    }
    for (const target of [ids[2], ids[3]]) {
      get('.session-item[data-session-id="' + target + '"]').click();
      await wait(() => active() === target && !area().disabled, "visit managed workspace");
    }
    key("w", { ctrlKey: true, altKey: true });
    await wait(() => active() === ids[2], "return to last visited worktree");
    console.log(
      "PASS · Phase 4 settings SSE, presets, typography, selection, terminal stop confirmation, speech, panels, key recording, conflict, clear, reset, retry, suggestions, delete gate, archive and previous worktree",
    );
  } finally {
    root.unmount();
    intercept = undefined;
    await server.close();
  }
}

// Direction C · Domino has no layout or activeElement tracking. Supply only those DOM primitives.
{
  persistent.clear();
  storage.clear();
  let focused: HTMLElement = document.body;
  const prototypes = ["div", "button", "input", "select", "textarea"].map(tag =>
    Object.getPrototypeOf(document.createElement(tag)));
  for (const prototype of prototypes) {
    Object.defineProperty(prototype, "focus", {
      configurable: true, value(this: HTMLElement) { focused = this; },
    });
  }
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => focused });
  window.HTMLElement.prototype.getClientRects = function () {
    return this.closest("[hidden]") ? [] : [{ width: 10, height: 10 }];
  };
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  intercept = (url, init) => server.fetch(new Request("http://localhost" + url, init));
  const session = server.store.createSession({ title: "Focus", cwd: process.cwd(), backendId: "local:harness" });
  server.store.appendMessage({
    sessionId: session.id, role: "user", content: "image", meta: { attachments: [{
      id: "focus", name: "focus.png", mimeType: "image/png", size: 68,
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    }] },
  });
  const key = (key: string, shiftKey = false) => {
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(event, { key, shiftKey });
    document.activeElement!.dispatchEvent(event);
    assert.ok(event.defaultPrevented, key);
  };
  const single = () => assert.equal(all('[role="dialog"][aria-modal="true"]').length, 1);
  const root = mount();
  try {
    const preview = '[data-action="preview-image"]';
    await wait(() => document.querySelector(preview), "image trigger");
    const treeTrigger = get("#more-tabs [data-action=open-branch-tree]");
    treeTrigger.focus();
    treeTrigger.click();
    await wait(()=>document.querySelector(".branch-tree-node"),"branch tree focus");
    single();
    key("Tab");
    assert.ok(document.activeElement === get('[aria-label="关闭分支树"]'),"first branch control");
    key("Tab",true);
    assert.ok(document.activeElement === get(".branch-tree-node"),"reverse branch wrap");
    key("Tab");
    assert.ok(document.activeElement === get('[aria-label="关闭分支树"]'),"forward branch wrap");
    key("Escape");
    await wait(()=>!document.querySelector(".branch-tree-modal"),"close branch tree");
    assert.ok(document.activeElement === treeTrigger,"branch trigger restored");
    get(".board-toggle").click();
    await wait(() => document.querySelector(".board-modal"), "board");
    get('[data-action="new-card"]').click();
    await wait(() => document.querySelector(".board-editor"), "card editor");
    single();
    const first = get(".board-modal select");
    const last = get(".board-editor button:last-child");
    last.focus();
    key("Tab");
    assert.ok(document.activeElement === first, "forward board wrap");
    key("Tab", true);
    assert.ok(document.activeElement === last, "reverse board wrap");
    key("Escape");
    await wait(() => !document.querySelector(".board-editor"), "cancel draft");
    single();
    assert.ok(document.activeElement === get(".board-modal"), "board focus restored");
    key("Escape");
    await wait(() => !document.querySelector(".board-modal"), "close board");

    const trigger = get(preview);
    trigger.focus();
    trigger.click();
    await wait(() => document.querySelector(".lightbox-dialog"), "lightbox");
    single();
    const close = get('[data-action="close-lightbox"]');
    assert.ok(document.activeElement === close);
    key("Tab");
    key("Tab", true);
    assert.ok(document.activeElement === close);
    key("Escape");
    await wait(() => !document.querySelector(".lightbox-dialog"), "close lightbox");
    assert.ok(document.activeElement === trigger, "image trigger focus restored");

    get(".settings-toggle").click();
    const search = '[data-action="settings-search"]';
    await wait(() => document.querySelector(search), "settings search");
    await editStudio(search, "标题生成规则");
    get('[data-setting-result="models.titleInstructions"]').click();
    const field = '[data-setting="models.titleInstructions"] textarea';
    await wait(() => document.querySelector(field), "multiline title instructions");
    single();
    assert.ok(document.activeElement === get(field), "search focuses textarea");
    const instructions = "第一行\n第二行";
    await editStudio(field, instructions);
    get(field).dispatchEvent(new window.Event("focusout", { bubbles: true }));
    await wait(() => server.store.getSetting<{ titleInstructions: string }>("settings:models")?.titleInstructions === instructions,
      "save multiline title instructions");
    console.log("PASS · Direction C board Tab and layered Escape, lightbox focus and multiline settings search");
  } finally {
    root.unmount();
    for (const prototype of prototypes) delete prototype.focus;
    delete window.HTMLElement.prototype.getClientRects;
    Reflect.deleteProperty(document, "activeElement");
    intercept = undefined;
    await server.close();
  }
}

// Direction C · Plugin Studio unmounts while the workbench retains the unsaved draft.
{
  persistent.clear();
  storage.clear();
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  server.store.createSession({ title: "Studio draft", cwd: process.cwd(), backendId: "local:harness" });
  let reads = 0;
  intercept = (url, init) => {
    if (url.startsWith("/api/plugins/file/") && (init?.method ?? "GET") === "GET") reads++;
    return server.fetch(new Request("http://localhost" + url, init));
  };
  const root = mount();
  try {
    await wait(() => document.querySelector(".session-item.active") && document.querySelector(".composer"), "chat ready");
    get(".studio-toggle").click();
    await enterStudioDeveloper();
    await wait(() => document.querySelector(".file-item.active"), "initial plugin loaded");
    get('[data-action="new-plugin-template"]').click();
    await wait(() => get(".editor-toolbar strong").textContent === "custom-plugin.ts", "new plugin template");
    const source = get<HTMLTextAreaElement>(".code-editor").value + "\n// unsaved changes\n";
    await editStudio(".code-editor", source);
    assert.equal(get<HTMLTextAreaElement>(".code-editor").value, source);
    assert.ok(reads > 0);
    const before = reads;
    get(".studio-toggle").click();
    await wait(() => document.querySelector(".composer"), "return to chat");
    assert.equal(document.querySelector(".plugins-pane, .plugin-editor, .code-editor"), null);
    get(".studio-toggle").click();
    await wait(() => document.querySelector(".code-editor"), "reopen Plugin Studio");
    assert.equal(get(".editor-toolbar strong").textContent, "custom-plugin.ts");
    assert.equal(get<HTMLTextAreaElement>(".code-editor").value, source);
    assert.equal(reads, before, "restoring a draft must not start another plugin file read");
    console.log("PASS · Plugin Studio preserves the unsaved template across chat tab switches without hidden DOM");
  } finally {
    root.unmount();
    intercept = undefined;
    await server.close();
  }
}

// Hold real responses so edits in the other view can race a completed disk write.
{
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-studio-reload-"));
  const path = resolve(dir, "sample.ts");
  const v1 = 'export default {name:"sample", version:"1", setup(){}}';
  const v2 = v1.replace('"1"', '"2"');
  await Bun.write(path, v1);
  const server = await createVidecyApp({ cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false });
  server.store.createSession({ title: "Studio reload", cwd: process.cwd(), backendId: "local:harness" });
  const releaseConfig = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let saving = false, reads = 0;
  intercept = async (url, init) => {
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (url === "/api/plugins/sample/config" && init?.method === "PUT" && res.ok) {
      saving = true;
      await releaseConfig.promise;
    }
    if (url === "/api/plugins/file/sample.ts" && (init?.method ?? "GET") === "GET" && ++reads === 2)
      await releaseRead.promise;
    return res;
  };
  const root = mount();
  const code = () => get<HTMLTextAreaElement>(".code-editor").value;
  const save = () => get<HTMLButtonElement>('.editor-actions [title="Save & Hot-Reload"]');
  async function backToDetail() {
    get('[data-action="exit-dev-studio"]').click();
    await wait(() => document.querySelector('[data-action="reload-plugin"]'), "sample detail");
  }
  async function reload() {
    get('[data-action="reload-plugin"]').click();
    await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("已重载") &&
      !get<HTMLButtonElement>('[data-action="reload-plugin"]').disabled, "sample reloaded");
  }
  try {
    await wait(() => document.querySelector(".session-item.active"), "reload fixture ready");
    get(".studio-toggle").click();
    await enterStudioDeveloper();
    await wait(() => code() === v1, "load sample v1");
    await editStudio(".config-editor", '{"dev":1}');
    await backToDetail();
    buttons("配置管理")[0].click();
    await wait(() => document.querySelector(".plugin-config-form textarea"), "detail JSON");
    assert.equal(get<HTMLTextAreaElement>(".plugin-config-form textarea").value, '{"dev":1}');
    await editStudio(".plugin-config-form textarea", '{"detail":2}');
    get(".plugin-config-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => saving, "hold detail PUT");
    await enterStudioDeveloper();
    assert.equal(get<HTMLTextAreaElement>(".config-editor").value, '{"detail":2}');
    await editStudio(".config-editor", '{"dev":3}');
    releaseConfig.resolve();
    await wait(() => !get<HTMLButtonElement>('[data-action="save-config"]').disabled, "detail PUT settled");
    assert.deepEqual(server.pluginHost.getPluginConfig("sample"), {detail: 2});
    assert.equal(get<HTMLTextAreaElement>(".config-editor").value, '{"dev":3}');
    assert.ok(!document.querySelector(".plugin-editor .notice-ok"), "unsaved edits must not appear saved");
    console.log("PASS · delayed detail config save preserves newer developer edits");

    await backToDetail();
    await Bun.write(path, v2);
    await reload();
    assert.equal(reads, 1, "details must not fetch source");
    await enterStudioDeveloper();
    assert.ok(save().disabled, "cannot save the old source while rereading");
    assert.equal(get<HTMLTextAreaElement>(".config-editor").value, '{"dev":3}');
    await editStudio(".config-editor", '{"dev":4}');
    releaseRead.resolve();
    await wait(() => code() === v2 && !save().disabled, "developer reopens disk v2");
    assert.equal(get<HTMLTextAreaElement>(".config-editor").value, '{"dev":4}');
    save().click();
    await wait(() => document.querySelector(".notice-ok")?.textContent?.includes("Hot-reloaded"), "save v2");
    assert.equal(await Bun.file(path).text(), v2);
    console.log("PASS · detail reload invalidates clean source without losing config or reverting disk");

    const draft = v2 + "\n// unsaved";
    await editStudio(".code-editor", draft);
    await backToDetail();
    await Bun.write(path, v1);
    await reload();
    get('[data-action="enter-dev-studio"]').click();
    await wait(() => document.querySelector(".code-editor"), "return to local draft");
    assert.equal(code(), draft);
    assert.ok(save().disabled);
    assert.ok(get(".plugin-editor [role=alert]").textContent?.includes("草稿"));
    assert.equal(reads, 2);
    assert.equal(await Bun.file(path).text(), v1);
    buttons("丢弃草稿并读取磁盘")[0].click();
    await wait(() => code() === v1 && !save().disabled, "discard draft for disk copy");
    await editStudio(".code-editor", draft);
    await backToDetail();
    await reload();
    await enterStudioDeveloper();
    buttons("用草稿覆盖磁盘")[0].click();
    await wait(() => document.querySelector(".notice-ok") && !save().disabled, "explicit draft overwrite");
    assert.equal(await Bun.file(path).text(), draft);
    console.log("PASS · reload preserves dirty source and requires an explicit overwrite decision");
  } finally {
    releaseRead.resolve();
    releaseConfig.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// A reload invalidates cached source before the POST settles, including setup failures.
for (const scenario of ["delayed", "failed"]) {
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-reload-race-"));
  const path = resolve(dir, "sample.ts");
  const v1 = 'export default {name:"sample", version:"1", setup(){}}';
  const v2 = scenario === "delayed" ? v1.replace('"1"', '"2"')
    : 'export default {name:"sample", version:"2", setup(){throw Error("broken v2")}}';
  await Bun.write(path, v1);
  const server = await createVidecyApp({ cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false });
  server.store.createSession({ title: "Reload " + scenario, cwd: process.cwd(), backendId: "local:harness" });
  const releaseReload = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let status = 0, reads = 0, writes = 0;
  intercept = async (url, init) => {
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (url === "/api/plugins/sample/reload" && init?.method === "POST") {
      status = res.status;
      if (scenario === "delayed") await releaseReload.promise;
    }
    if (url === "/api/plugins/file/sample.ts") {
      if (init?.method === "PUT") writes++;
      if ((init?.method ?? "GET") === "GET" && ++reads === 2) await releaseRead.promise;
    }
    return res;
  };
  const root = mount();
  const code = () => get<HTMLTextAreaElement>(".code-editor").value;
  const save = () => get<HTMLButtonElement>('.editor-actions [title="Save & Hot-Reload"]');
  try {
    await wait(() => document.querySelector(".session-item.active"), "reload race fixture ready");
    get(".studio-toggle").click();
    await enterStudioDeveloper();
    await wait(() => code() === v1, "cache v1");
    get('[data-action="exit-dev-studio"]').click();
    await wait(() => document.querySelector('[data-action="reload-plugin"]'), "return to detail");
    await Bun.write(path, v2);
    get('[data-action="reload-plugin"]').click();
    await wait(() => status !== 0, "real reload response");
    assert.equal(status, scenario === "delayed" ? 200 : 422);
    if (scenario === "failed")
      await wait(() => document.querySelector(".plugin-detail")?.textContent?.includes("broken v2 (422)"), "reload error");
    assert.equal(reads, 1, "details must not fetch source");
    await enterStudioDeveloper();
    assert.ok(save().disabled, scenario + " reload must lock cached source");
    assert.notEqual(code(), v1);
    save().click();
    if (scenario === "delayed") {
      get(".studio-toggle").click();
      await wait(() => document.querySelector(".composer"), "unmount while reload is pending");
      get(".studio-toggle").click();
      await wait(() => document.querySelector(".code-editor"), "remount during reload");
      get(".file-item").click();
      assert.ok(save().disabled, "remount and explicit selection cannot unlock the cached file");
      assert.equal(reads, 1, "no source read before reload settles");
    }
    releaseReload.resolve();
    await wait(() => reads === 2, "fresh GET after reload");
    assert.ok(save().disabled, "save stays locked through the GET");
    releaseRead.resolve();
    await wait(() => code() === v2 && !save().disabled, "v2 ready for editing");
    if (scenario === "failed") {
      await wait(() => document.querySelector(".plugin-editor .notice-err")?.textContent?.includes("broken v2"), "show setup error beside v2");
      const draft = v1 + "\n// local fix";
      await editStudio(".code-editor", draft);
      get('[data-action="exit-dev-studio"]').click();
      await wait(() => document.querySelector('[data-action="reload-plugin"]:not([disabled])'), "return with dirty source");
      status = 0;
      get('[data-action="reload-plugin"]').click();
      await wait(() => status === 422 && document.querySelector(".plugin-detail")?.textContent?.includes("(422)"), "dirty reload failed");
      await enterStudioDeveloper();
      assert.equal(code(), draft);
      assert.ok(save().disabled && buttons("用草稿覆盖磁盘").length === 1);
      assert.equal(reads, 2, "do not overwrite the draft after a failed reload");
    }
    assert.equal(writes, 0);
    assert.equal(await Bun.file(path).text(), v2);
    console.log("PASS · " + scenario + " reload locks v1 until disk v2 is read");
  } finally {
    releaseReload.resolve();
    releaseRead.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Direction C · Delayed Studio DELETE responses must only invalidate the targeted draft.
for (const scenario of ["unmounted", "remounted", "new template", "other file edit", "same file edit"]) {
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-studio-delete-"));
  const source = (name: string) => `export default { name: "user:${name}", setup() {} };`;
  for (const name of ["a", "b"]) await Bun.write(resolve(dir, name + ".ts"), source(name));
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false,
  });
  server.store.createSession({ title: "Studio delete", cwd: process.cwd(), backendId: "local:harness" });
  const release = Promise.withResolvers<void>();
  let pending = false, delivered = false, refreshed = false;
  intercept = async (url, init) => {
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (url === "/api/plugins/file/a.ts" && init?.method === "DELETE" && res.ok) {
      pending = true;
      await release.promise;
      delivered = true;
    } else if (delivered && url === "/api/plugins" && res.ok) {
      refreshed = true;
    }
    return res;
  };
  const root = mount();
  const toggle = () => get(".studio-toggle").click();
  const filename = () => document.querySelector(".editor-toolbar strong")?.textContent;
  const code = () => get<HTMLTextAreaElement>(".code-editor").value;
  try {
    await wait(() => document.querySelector(".session-item.active"), "delete fixture ready");
    toggle();
    await enterStudioDeveloper();
    await wait(() => filename() === "a.ts" && code() === source("a"), "load a.ts");
    get(".editor-actions .btn-danger").click();
    await wait(() => pending, "hold successful DELETE");
    assert.deepEqual(await readdir(dir), ["b.ts"]);
    let expectedFile = "b.ts", expectedSource = source("b");
    if (scenario === "unmounted" || scenario === "remounted") {
      toggle();
      await wait(() => document.querySelector(".composer") && !document.querySelector(".plugin-editor"), "unmount Studio");
      if (scenario === "remounted") {
        toggle();
        await wait(() => document.querySelector(".plugin-editor"), "remount before DELETE resolves");
      }
    } else {
      if (scenario === "new template") {
        get('[data-action="new-plugin-template"]').click();
        await wait(() => filename() === "custom-plugin.ts", "template during DELETE");
        expectedFile = "custom-plugin.ts";
      } else if (scenario === "other file edit") {
        all(".file-item").find(item => item.textContent === "b.ts")!.click();
        await wait(() => filename() === "b.ts", "switch to b.ts during DELETE");
      } else {
        expectedFile = "a.ts";
      }
      expectedSource = code() + "\n// edited during DELETE";
      await editStudio(".code-editor", expectedSource);
    }
    release.resolve();
    await wait(() => refreshed, "refresh after DELETE");
    if (scenario === "unmounted") toggle();
    await wait(() => all(".file-item").length === 1 && get(".file-item").textContent === "b.ts", "only b.ts remains");
    if (expectedFile === "b.ts") await wait(() => filename() === "b.ts", "select b.ts after DELETE " + scenario);
    assert.equal(filename(), expectedFile, scenario);
    assert.equal(code(), expectedSource, scenario);
    console.log("PASS · delayed Plugin Studio DELETE · " + scenario);
  } finally {
    release.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Direction C · A failed or interrupted read must not supersede the pending DELETE.
for (const scenario of ["404", "unmounted read"]) {
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-studio-read-"));
  const source = (name: string) => `export default { name: "user:${name}", setup() {} };`;
  for (const name of ["a", "b"]) await Bun.write(resolve(dir, name + ".ts"), source(name));
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false,
  });
  server.store.createSession({ title: "Studio read", cwd: process.cwd(), backendId: "local:harness" });
  const releaseDelete = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let deleting = false, pending = false, delivered = false, refreshed = false;
  let readStatus: number | undefined;
  const target = scenario === "404" ? "a.ts" : "b.ts";
  intercept = async (url, init) => {
    const isDelete = url === "/api/plugins/file/a.ts" && init?.method === "DELETE";
    if (isDelete) deleting = true;
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (isDelete && res.ok) {
      pending = true;
      await releaseDelete.promise;
      delivered = true;
    } else if (deleting && url === "/api/plugins" && res.ok) {
      // Hold SSE-triggered refreshes so the old file list is still clickable.
      if (!delivered) await releaseDelete.promise;
      else refreshed = true;
    } else if (pending && !delivered && url === "/api/plugins/file/" + target) {
      readStatus = res.status;
      if (scenario === "unmounted read") await releaseRead.promise;
    }
    return res;
  };
  const root = mount();
  const toggle = () => get(".studio-toggle").click();
  const filename = () => document.querySelector(".editor-toolbar strong")?.textContent;
  try {
    await wait(() => document.querySelector(".session-item.active"), "read fixture ready");
    toggle();
    await enterStudioDeveloper();
    await wait(() => filename() === "a.ts", "open a.ts");
    get(".editor-actions .btn-danger").click();
    await wait(() => pending, "hold successful DELETE for read");
    assert.deepEqual(await readdir(dir), ["b.ts"]);
    all(".file-item").find(item => item.textContent === target)!.click();
    if (scenario === "404") await wait(() => document.querySelector(".notice-err"), "failed reread of a.ts");
    else await wait(() => readStatus !== undefined, "hold b.ts response");
    assert.equal(readStatus, scenario === "404" ? 404 : 200);
    assert.equal(filename(), "a.ts");
    toggle();
    await wait(() => document.querySelector(".composer") && !document.querySelector(".plugin-editor"), "leave Studio");
    releaseDelete.resolve();
    await wait(() => refreshed, "metadata after DELETE");
    toggle();
    await wait(() => filename() === "b.ts", "reopen b.ts after " + scenario);
    assert.deepEqual(all(".file-item").map(item => item.textContent), ["b.ts"]);
    assert.equal(get<HTMLTextAreaElement>(".code-editor").value, source("b"));
    console.log("PASS · Plugin Studio DELETE survives " + scenario);
  } finally {
    releaseRead.resolve();
    releaseDelete.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Direction C · A clean reread cannot revive a deletion or displace a later selection.
for (const scenario of ["clean reread", "pending selection"]) {
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-studio-order-"));
  const source = (name: string) => `export default { name: "user:${name}", setup() {} };`;
  for (const name of ["a", "b", "c"]) await Bun.write(resolve(dir, name + ".ts"), source(name));
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false,
  });
  server.store.createSession({ title: "Studio order", cwd: process.cwd(), backendId: "local:harness" });
  const releaseDelete = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let deleting = false, reading = false, deleted = false;
  const reads: string[] = [];
  intercept = async (url, init) => {
    const isDelete = url === "/api/plugins/file/a.ts" && init?.method === "DELETE";
    if (isDelete) {
      deleting = true;
      await releaseDelete.promise;
    }
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (url === "/api/plugins") {
      // Fix directory order across filesystems so b.ts is never the automatic choice.
      const data = await res.json();
      const order = ["a.ts", "c.ts", "b.ts"];
      data.files.sort((x: {filename: string}, y: {filename: string}) => order.indexOf(x.filename) - order.indexOf(y.filename));
      return Response.json(data, { status: res.status });
    }
    if (isDelete) deleted = res.ok;
    else if (deleting && url.startsWith("/api/plugins/file/")) {
      reads.push(url.slice("/api/plugins/file/".length));
      if (url === "/api/plugins/file/b.ts" && res.ok) {
        reading = true;
        await releaseRead.promise;
      }
    }
    return res;
  };
  const root = mount();
  const toggle = () => get(".studio-toggle").click();
  const filename = () => document.querySelector(".editor-toolbar strong")?.textContent;
  const code = () => get<HTMLTextAreaElement>(".code-editor").value;
  try {
    await wait(() => document.querySelector(".session-item.active"), "order fixture ready");
    toggle();
    await enterStudioDeveloper();
    await wait(() => filename() === "a.ts" && code() === source("a"), "initial a.ts");
    get(".editor-actions .btn-danger").click();
    await wait(() => deleting, "delay DELETE before filesystem change");
    if (scenario === "clean reread") {
      const reread = source("a") + "\n// reread from disk";
      await Bun.write(resolve(dir, "a.ts"), reread);
      get(".file-item.active").click();
      await wait(() => code() === reread, "commit clean GET a.ts before DELETE");
    } else {
      all(".file-item").find(item => item.textContent === "b.ts")!.click();
      await wait(() => reading, "delay successful GET b.ts");
    }
    releaseDelete.resolve();
    await wait(() => deleted && all(".file-item").map(item => item.textContent).join() === "c.ts,b.ts", "DELETE and refresh");
    if (scenario === "clean reread") {
      toggle();
      await wait(() => document.querySelector(".composer") && !document.querySelector(".plugin-editor"), "unmount after DELETE");
      toggle();
      await wait(() => filename() === "c.ts", "reopen first remaining file after clean reread");
      assert.equal(code(), source("c"));
    } else {
      releaseRead.resolve();
      await wait(() => filename() === "b.ts", "complete explicit selection after DELETE");
      assert.equal(code(), source("b"));
      assert.deepEqual(reads, ["b.ts"], "no automatic read may preempt the user selection");
    }
    console.log("PASS · Plugin Studio DELETE order · " + scenario);
  } finally {
    releaseDelete.resolve();
    releaseRead.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Direction C · DELETE a.ts must cancel a late reread even when b.ts is selected.
{
  persistent.clear();
  storage.clear();
  const dir = await mkdtemp(resolve(tmpdir(), "videcy-studio-late-read-"));
  const source = (name: string) => `export default { name: "user:${name}", setup() {} };`;
  for (const name of ["a", "b"]) await Bun.write(resolve(dir, name + ".ts"), source(name));
  const server = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: dir, dbPath: ":memory:", watchPlugins: false,
  });
  server.store.createSession({ title: "Late reread", cwd: process.cwd(), backendId: "local:harness" });
  const releaseDelete = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let deleting = false, deleted = false, refreshed = false;
  let lateRead: Response | undefined;
  intercept = async (url, init) => {
    const target = url === "/api/plugins/file/a.ts";
    if (target && init?.method === "DELETE") {
      deleting = true;
      await releaseDelete.promise;
    }
    const res = await server.fetch(new Request("http://localhost" + url, init));
    if (target && init?.method === "DELETE") deleted = res.ok;
    else if (target && deleting) {
      lateRead = res;
      await releaseRead.promise;
    } else if (deleted && url === "/api/plugins" && res.ok) refreshed = true;
    return res;
  };
  const { act } = await import("react");
  const root = mount();
  const toggle = () => get(".studio-toggle").click();
  const filename = () => document.querySelector(".editor-toolbar strong")?.textContent;
  const assertB = () => {
    assert.equal(filename(), "b.ts");
    assert.equal(get<HTMLTextAreaElement>(".code-editor").value, source("b"));
  };
  try {
    await wait(() => document.querySelector(".session-item.active"), "late read fixture ready");
    toggle();
    await enterStudioDeveloper();
    await wait(() => filename() === "a.ts", "open a.ts before DELETE");
    get(".editor-actions .btn-danger").click();
    await wait(() => deleting, "hold DELETE a.ts");
    all(".file-item").find(item => item.textContent === "b.ts")!.click();
    await wait(() => filename() === "b.ts", "switch to b.ts");
    all(".file-item").find(item => item.textContent === "a.ts")!.click();
    await wait(() => lateRead, "hold GET a.ts");
    assert.equal(lateRead!.status, 200);
    releaseDelete.resolve();
    await wait(() => refreshed && all(".file-item").length === 1 && get(".file-item").textContent === "b.ts", "DELETE committed");
    assertB();
    const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        releaseRead.resolve();
        await wait(() => lateRead!.bodyUsed, "consume stale GET a.ts");
      });
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = previous;
    }
    assertB();
    toggle();
    await wait(() => document.querySelector(".composer") && !document.querySelector(".plugin-editor"), "unmount after late GET");
    toggle();
    await wait(() => document.querySelector(".code-editor"), "remount after late GET");
    assertB();
    console.log("PASS · DELETE a.ts invalidates late GET a.ts while b.ts stays selected across remount");
  } finally {
    releaseDelete.resolve();
    releaseRead.resolve();
    root.unmount();
    intercept = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
