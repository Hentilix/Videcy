// Run after bun run build. Only local:harness sessions, a temporary Chrome profile and in-memory SQLite.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createVidecyApp } from "../src/server/app";

const outIndex = Bun.argv.indexOf("--out");
const out = resolve(outIndex < 0 ? "/tmp/videcy-visual-audit" : Bun.argv[outIndex + 1]);
await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(out, "chrome-"));
const cwd = process.cwd();
const app = await createVidecyApp({
  cwd,
  staticDir: resolve("dist/web"),
  pluginsDir: resolve("plugins"),
  dbPath: ":memory:",
  watchPlugins: false,
});
const create = (title: string, parentSessionId?: string, path = cwd) =>
  app.store.createSession({ cwd: path, title, parentSessionId, backendId: "local:harness" }).id;
const empty = create("新建聊天");
const long = create(
  "工作区兼容性验证".repeat(18),
  undefined,
  join(cwd, ...Array(6).fill("very-long-workspace-name-".repeat(5))),
);
const sample = [
  "字体排版与 Cuvii 规范梳理",
  "右侧工具栏 14 项交互设计",
  "输入法与滚动锁定",
  "Git 提交与产物面板",
  "亮暗主题对比",
  "目录导航",
];
function group(title: string, n: number) {
  const id = create(title);
  const children = sample
    .slice(0, n)
    .reverse()
    .map((t) => create(t, id));
  return { id, children };
}
const four = group("离线集成测试", 4);
const five = group("插件面板与快捷键", 5);
const six = group("主界面 UI/UX 极简重构", 6);
const id = six.id;
const paragraph = "正文使用 640px 的阅读宽度，保留中英文之间的自然间距。较长的代码、表格和 Git Diff 可以向两侧展开。";
const table =
  "| 模块 | 最小宽度 | 默认宽度 | 间距 | 行高 | 英文字体 | 中文字体 | 渲染状态 | 检查结果 |\n|---|---|---|---|---|---|---|---|---|\n| 阅读区 | 320 | 640 | 24 | 1.6 | SF Pro Text | 苹方 | 已渲染 | 通过 |";
const code = (lang: string, text: string) => ["```" + lang, text, "```"].join("\n");
function append(role: "user" | "assistant", content: string) {
  app.store.appendMessage({ sessionId: id, role, content, backendId: "local:harness" });
}
for (let i = 1; i <= 15; i++) {
  append("user", "请检查第 " + i + " 组排版在窄窗口下的表现。");
  append(
    "assistant",
    [
      "## 阅读宽度与换行",
      paragraph.repeat(3),
      table,
      code("ts", "const measure = Math.min(availableWidth, 860);"),
      code("diff", "@@ -1 +1 @@\n-const size = 17;\n+const size = 15;"),
    ].join("\n\n"),
  );
}
append("user", "请帮我梳理 Videcy 主界面的色彩与排版规范，保留唯一交互蓝。");
append(
  "assistant",
  [
    "工作区使用纯白色，侧栏用浅灰区分层级。正文采用深炭灰，发送按钮使用交互蓝。",
    code(
      "css",
      ":root {\n  --surface-main: #FFFFFF;\n  --surface-sidebar: #F5F5F7;\n  --text-primary: #1D1D1F;\n  --accent: #0066CC;\n}",
    ),
  ].join("\n\n"),
);
app.store.updateSession(id, { pinned: true });
let failure = 0,
  delay = false;
let server: ReturnType<typeof Bun.serve> | undefined;
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let ws: WebSocket | undefined;
const sleep = Bun.sleep;
try {
  assert(await Bun.file("dist/web/index.html").exists(), "请先运行 bun run build");
  chrome = Bun.spawn(
    [
      process.env.CHROME_BIN || "chromium",
      "--headless",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-crashpad-for-testing",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "about:blank",
    ],
    { stderr: "inherit", stdout: "ignore" },
  );
  const portFile = Bun.file(join(profile, "DevToolsActivePort"));
  for (let i = 0; i < 150 && !(await portFile.exists()); i++) {
    if (chrome.signalCode || chrome.exitCode !== null)
      throw Error("Chromium 在 CDP 就绪前退出 " + (chrome.signalCode ?? chrome.exitCode));
    await sleep(100);
  }
  assert(await portFile.exists(), "Chromium 未创建 CDP 端口");
  const port = (await portFile.text()).split("\n")[0];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (delay && path.endsWith("/messages")) await sleep(1300);
      if (failure && path.endsWith("/run"))
        return Response.json({ error: "发送失败，请检查请求后重试" }, { status: failure });
      return app.fetch(req);
    },
  });
  const targets = (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()) as {
    type: string;
    webSocketDebuggerUrl: string;
  }[];
  const socket = (ws = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl));
  await new Promise<void>((ok, fail) => {
    socket.onopen = () => ok();
    socket.onerror = fail;
  });
  let seq = 0;
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<any>>>();
  const exceptions: string[] = [];
  socket.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Runtime.exceptionThrown")
      exceptions.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    const task = pending.get(m.id);
    if (!task) return;
    pending.delete(m.id);
    if (m.error) task.reject(Error(m.error.message));
    else task.resolve(m.result);
  };
  async function call(method: string, params = {}) {
    const id = ++seq,
      task = Promise.withResolvers<any>();
    pending.set(id, task);
    socket.send(JSON.stringify({ method, id, params }));
    const timer = setTimeout(() => task.reject(Error("CDP timeout " + method)), 15000);
    try {
      return await task.promise;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  async function evaluate(expression: string) {
    const response = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails)
      throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  }
  async function wait(expression: string) {
    for (let i = 0; i < 160; i++) {
      if (await evaluate(expression)) return;
      await sleep(50);
    }
    throw Error("未满足 " + expression + " " + (await evaluate("document.body.innerText.slice(-300)")));
  }
  const q = (selector: string) => "document.querySelector(" + JSON.stringify(selector) + ")";
  async function click(selector: string) {
    await wait(q(selector) + " && !" + q(selector) + ".disabled");
    await evaluate(q(selector) + ".click()");
    await sleep(100);
  }
  const toolbar = (name: string) => click('[data-toolbar-item="' + name + '"]');
  const composer = (name: string) => click('[data-composer-action="' + name + '"]');
  const row = (sid: string) => '[data-session-id="' + sid + '"]';
  const area = q(".composer textarea");
  const messages = q(".messages");
  async function type(value: string) {
    await evaluate(
      "(()=>{const el=" +
        area +
        ';el.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(el,' +
        JSON.stringify(value) +
        ');el.dispatchEvent(new Event("input",{bubbles:true}))})()',
    );
    await sleep(80);
  }
  async function shot(name: string) {
    await evaluate("document.fonts.ready.then(()=>true)");
    await sleep(200);
    assert(
      await evaluate(
        'document.documentElement.scrollWidth<=innerWidth && [".topbar",".session-list",".messages"].every(s=>{const e=document.querySelector(s);return e.scrollWidth<=e.clientWidth+1})',
      ),
      name + " 溢出",
    );
    const { data } = await call("Page.captureScreenshot", { format: "png", fromSurface: true });
    const file = join(out, name + ".png");
    await Bun.write(file, Buffer.from(data, "base64"));
    console.log("PNG", file);
  }
  const resize = (width: number, height: number) =>
    call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await call("Runtime.enable");
  await call("Page.enable");
  await resize(1440, 900);
  await call("Page.navigate", { url: String(server.url) });
  await wait(q(row(id) + ".active") + " && document.querySelectorAll('.msg').length===32 && !" + area + ".disabled");
  await wait("document.querySelectorAll('[data-toolbar-item]').length===14");
  assert.deepEqual(
    await evaluate("Array.from(document.querySelectorAll('[data-toolbar-item]'),e=>e.dataset.toolbarItem)"),
    [
      "favorite",
      "pin",
      "message-count",
      "outline",
      "run-action",
      "files",
      "changes",
      "commit",
      "terminal",
      "browser",
      "artifacts",
      "sidechat",
      "more-tabs",
      "window-controls",
    ],
  );
  assert(
    await evaluate(
      "new Set([...document.querySelectorAll('[data-toolbar-item]')].map(e=>e.getBoundingClientRect().top)).size===1",
    ),
  );
  assert.equal(
    await evaluate("document.querySelectorAll('[data-toolbar-item=window-controls] button:disabled').length"),
    2,
  );
  await shot("01-light");
  for (const group of [four, five, six]) {
    const selector = '[data-parent-id="' + group.id + '"]';
    assert.equal(await evaluate("Boolean(" + q(selector) + ")"), group !== four);
  }
  const expand = '[data-parent-id="' + id + '"]';
  await click(expand);
  assert.equal(await evaluate(q('[data-parent-id="' + five.id + '"]') + ".ariaExpanded"), "false");
  await shot("02-tree");
  await click(expand);
  await evaluate(messages + ".scrollTop=220");
  await wait(q('[data-action="scroll-to-bottom"]') + "!==null");
  assert(
    await evaluate(
      "document.querySelector('.msg-assistant .msg-body').clientWidth===640 && document.querySelector('.md-table-wrap').offsetWidth===860 && document.querySelector('.code-block').offsetWidth===860",
    ),
  );
  await shot("03-reading");
  const release = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({
    name: "audit:stream",
    setup(ctx) {
      ctx.registerBackend({
        kind: "local",
        id: "audit:stream",
        name: "Audit",
        description: "Offline controlled stream",
        available: () => true,
        async run(req, emit) {
          emit({ type: "text_delta", text: "正在检查" });
          await Promise.race([release.promise, Bun.sleep(6000)]);
          emit({ type: "text_delta", text: "排版。" });
          emit({ type: "done", finishReason: "stop" });
        },
      });
      ctx.onBeforeRun(({ request }) => {
        if (request.prompt === "检查滚动位置") request.backendId = "audit:stream";
      });
    },
  });
  const running = app.runManager.submit({ sessionId: id, prompt: "检查滚动位置" });
  assert.equal(running.kind, "stream");
  try {
    await wait(q(".msg-streaming .msg-body") + '?.textContent.includes("正在检查")');
    assert.equal(await evaluate(messages + ".scrollTop"), 220);
  } finally {
    release.resolve();
  }
  await wait("!" + q(".msg-streaming") + " && document.querySelectorAll('.msg').length===34");
  assert.equal(await evaluate(messages + ".scrollTop"), 220);
  await type("@package");
  await wait(q(".mention-popover") + "!==null");
  await evaluate(
    "(()=>{const el=" +
      area +
      ';el.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));for(const extra of [{},{isComposing:true},{keyCode:229}])el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,...extra}));el.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}))})()',
  );
  assert.equal(await evaluate(area + ".value"), "@package");
  await type("保留半截草稿与光标");
  await evaluate(
    '(()=>{const canvas=document.createElement("canvas");canvas.width=8;canvas.height=8;return new Promise(resolve=>canvas.toBlob(blob=>{const dt=new DataTransfer();dt.items.add(new File([blob],"image.png",{type:"image/png"}));const input=document.querySelector("[data-action=attach-image-input]");input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}));resolve(true)}))})()',
  );
  await wait(q(".composer-attachments img") + "!==null");
  await evaluate(area + ".setSelectionRange(2,5)");
  const snapshot = () =>
    evaluate(
      "[" +
        area +
        ".value," +
        area +
        ".selectionStart," +
        area +
        ".selectionEnd," +
        messages +
        ".scrollTop,document.querySelector('.composer-attachments img')?.src]",
    );
  const before = await snapshot();
  await click("[data-action=toggle-composer-expand]");
  await shot("04-expanded");
  assert.deepEqual(await snapshot(), before);
  await click("[data-action=toggle-composer-expand]");
  for (const name of ["outline", "files", "changes", "commit", "terminal", "browser", "sidechat"]) {
    await toolbar(name);
    await wait(
      q(
        name === "outline"
          ? ".outline-panel"
          : name === "sidechat"
            ? ".sidechat-panel"
            : '[data-artifact-tab="' + (name === "browser" ? "preview" : name) + '"][aria-selected="true"]',
      ) + "!==null",
    );
    await shot("05-" + name);
    assert.deepEqual(await snapshot(), before, name);
  }
  await toolbar("sidechat");
  assert.deepEqual(await snapshot(), before);
  await click("[data-action=remove-attachment]");
  await composer("optimize-prompt");
  await wait(q("[data-action=restore-original-prompt]") + "!==null");
  await type("修改后的文本");
  await click("[data-action=restore-original-prompt]");
  assert.equal(await evaluate(area + ".value"), before[0]);
  await composer("more-options");
  assert.equal(await evaluate("document.querySelectorAll('[data-menu=options]>button').length"), 6);
  await shot("06-options");
  await composer("more-options");
  await click("[data-action=scroll-to-bottom]");
  await wait(messages + ".scrollHeight-" + messages + ".clientHeight-" + messages + ".scrollTop<2");
  await click(".theme-toggle");
  await wait('document.documentElement.dataset.theme==="dark"');
  await shot("07-dark");
  await click(".theme-toggle");
  await resize(960, 760);
  await wait(q('[data-overflow-item="artifacts"]') + "!==null");
  await toolbar("outline");
  await wait(q(".outline-panel") + "!==null");
  assert(await evaluate(`(() => {
    const el = document.querySelector(".outline-panel");
    const rect = el.getBoundingClientRect();
    return getComputedStyle(el).position === "absolute" && rect.width <= window.innerWidth
      && rect.width === Math.min(400, el.offsetParent.clientWidth);
  })()`), "960px 对话目录应使用宽度受限的悬浮抽屉");
  await shot("08-narrow-outline");
  await toolbar("outline");
  await toolbar("more-tabs");
  await shot("08-narrow");
  await click("#more-tabs>button:last-child");
  await wait(q("[data-action=restore-toolbar]") + "!==null");
  await call("Page.reload");
  await sleep(350);
  await wait(q("[data-action=restore-toolbar]") + "&&" + area + "&&!" + area + ".disabled");
  await shot("09-hidden");
  await click("[data-action=restore-toolbar]");
  await resize(1440, 900);
  delay = true;
  await click(row(empty));
  await wait(q(".skeleton") + "!==null");
  await shot("10-loading");
  delay = false;
  await wait(q(".empty-state") + "&&!" + area + ".disabled");
  await shot("11-empty");
  await click(row(long));
  await wait("!" + area + ".disabled");
  await shot("12-long");
  await type("保留失败的草稿");
  for (const status of [400, 404, 409, 500]) {
    failure = status;
    await click(".composer .btn-primary");
    await wait(q(".chat-error") + '?.textContent.includes("' + status + '")');
    assert.equal(await evaluate(area + ".value"), "保留失败的草稿");
    await shot("13-error-" + status);
    await click(".chat-error button");
  }
  assert.deepEqual(exceptions, []);
  console.log("PASS · Chromium visual audit");
} finally {
  ws?.close();
  server?.stop(true);
  if (chrome) {
    if (chrome.exitCode === null && !chrome.signalCode) chrome.kill();
    await chrome.exited;
  }
  await app.close();
  await rm(profile, { recursive: true, force: true });
}
