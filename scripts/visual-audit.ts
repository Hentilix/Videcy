// Run after bun run build. Only local:harness sessions, a temporary Chrome profile and in-memory SQLite.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { presets } from "../src/core/theme-registry";
import { createVidecyApp } from "../src/server/app";

type RGB = [number, number, number];
function parseCssColor(value: string, under?: RGB): RGB {
  const match = /^(rgba?\(|color\(srgb )([\d.,\s/+-]+)\)$/.exec(value);
  assert(match, "不支持的颜色 " + value);
  const channels = match[2].trim().split(/[,\s/]+/).map(Number);
  assert([3, 4].includes(channels.length) && channels.every(Number.isFinite), value);
  const [r, g, b, alpha = 1] = channels;
  const scale = match[1].startsWith("color") ? 255 : 1;
  // Detect tinted accents from their raw channels. Composite only for contrast.
  return [r, g, b].map((v, i) => under ? v * scale * alpha + under[i] * (1 - alpha) : v * scale) as RGB;
}
const isBlue = ([r, g, b]: RGB) => b > r + 45 && b > g + 15;
function contrastRatio(fg: RGB, bg: RGB) {
  function luminance(rgb: RGB) {
    const [r, g, b] = rgb.map(channel => {
      const v = channel / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  }
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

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
  "| 模块 | 最小宽度 | 默认宽度 | 间距 | 行高 | 英文字体 | 中文字体 | 渲染状态 | 检查结果 |\n|---|---|---|---|---|---|---|---|---|\n| 阅读区 | 320 | `640` | 24 | 1.6 | SF Pro Text | 苹方 | 已渲染 | 通过 |";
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
  async function shot(name: string, panels: string[] = []) {
    await evaluate("document.fonts.ready.then(()=>true)");
    await sleep(200);
    const regions = [".topbar", ".session-list", ...panels];
    // Studio replaces the chat pane entirely.
    if (!panels.includes(".plugins-pane")) regions.push(".messages");
    assert(await evaluate("document.documentElement.scrollWidth<=innerWidth"), name + " 页面溢出");
    const invalid = await evaluate(`(${JSON.stringify(regions)}).filter(s => {
      const nodes = document.querySelectorAll(s);
      return !nodes.length || [...nodes].some(e => e.scrollWidth > e.clientWidth + 1);
    })`);
    assert.deepEqual(invalid, [], name + " 区域缺失或溢出");
    const { data } = await call("Page.captureScreenshot", { format: "png", fromSurface: true });
    const file = join(out, name + ".png");
    await Bun.write(file, Buffer.from(data, "base64"));
    console.log("PNG", file);
  }
  const resize = (width: number, height: number) =>
    call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const mouse = (x: number, y: number) => call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const moveMouseAway = () => mouse(1, 1);
  async function hoverCenter(selector: string) {
    const [x, y] = await evaluate(`(() => {
      const el = ${q(selector)};
      el.scrollIntoView({block:"nearest", inline:"nearest"});
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (!rect.width || !rect.height || !el.contains(document.elementFromPoint(x, y)))
        throw Error("无法悬停 " + el.outerHTML.slice(0, 120));
      return [x, y];
    })()`);
    await mouse(x, y);
    await wait(q(selector) + '.matches(":hover")');
  }
  async function inspectCurtain(selector: string, mid = false) {
    return evaluate(`(() => {
      const el = ${q(selector)};
      const style = getComputedStyle(el), before = getComputedStyle(el, "::before");
      const details = [...el.querySelectorAll("*")].filter(node =>
        !node.closest("svg") && node.checkVisibility({opacityProperty:true, visibilityProperty:true}) &&
        [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.data.trim())
      );
      const timing = s => [s.transitionProperty, s.transitionDuration, s.transitionDelay, s.transitionTimingFunction];
      return {
        timing: ${mid} && [
          timing(before), timing(style),
          ...[...details, ...el.querySelectorAll("svg")].map(node => timing(getComputedStyle(node))),
        ],
        isolation: style.isolation, overflow: style.overflow, color: style.color,
        svg: [...el.querySelectorAll("svg")].map(icon => getComputedStyle(icon).color),
        details: details.map(node => {
          const s = getComputedStyle(node);
          return [node.localName + "." + node.className, s.color, s.backgroundColor];
        }),
        beforeBg: before.backgroundColor, zIndex: before.zIndex, duration: before.transitionDuration,
        origin: before.transformOrigin, scaleX: new DOMMatrixReadOnly(before.transform).a,
      };
    })()`);
  }
  async function neutral(...selectors: string[]) {
    for (const selector of selectors) {
      const colors = await evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => {
        const s = getComputedStyle(el);
        return [el.matches(":hover"), s.backgroundColor, s.color, s.borderTopColor];
      })`);
      assert(colors.length, selector);
      for (const [hovered, ...values] of colors) {
        assert(!hovered, selector + " 正在悬停");
        for (const value of values) assert(!isBlue(parseCssColor(value)), selector + " 常驻蓝 " + value);
      }
    }
  }
  async function checkNoCurtain(selector: string) {
    const inspect = () => evaluate(`(() => {
      const el = ${q(selector)};
      return [getComputedStyle(el, "::before").content, getComputedStyle(el).backgroundColor];
    })()`);
    assert.equal((await inspect())[0], "none", selector);
    await hoverCenter(selector);
    await wait(`!${q(selector)}.getAnimations().some(a => a instanceof CSSTransition)`);
    const [content, fill] = await inspect();
    assert.equal(content, "none", selector);
    assert(!isBlue(parseCssColor(fill)), selector + " 悬停蓝底 " + fill);
    console.log("NEUTRAL", selector, fill);
    return fill;
  }
  async function checkHover(selector: string, mode: "blue" | "reduce" | "mid" | "danger" | "preset" = "blue") {
    const initial = await inspectCurtain(selector);
    assert.equal(initial.scaleX, 0, selector + " 初始应收起");
    const sampleMid = mode === "mid" || mode === "danger";
    if (sampleMid) await call("Animation.setPlaybackRate", { playbackRate: 0.25 });
    await hoverCenter(selector);
    if (sampleMid) {
      await evaluate(`new Promise((resolve, reject) => {
        const el = ${q(selector)}, start = performance.now();
        function sample() {
          const scale = new DOMMatrixReadOnly(getComputedStyle(el, "::before").transform).a;
          if (scale >= 0.55 && scale <= 0.92) return resolve(true);
          if (performance.now() - start > 2500) return reject(Error("未捕获窗帘中间态 " + scale));
          requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      })`);
      await call("Animation.setPlaybackRate", { playbackRate: 0 });
      const mid = await inspectCurtain(selector, true);
      assert(mid.scaleX > 0.05 && mid.scaleX < 0.95, JSON.stringify(mid));
      for (const [index, [properties, duration, delay, easing]] of mid.timing.entries()) {
        assert(properties.split(", ").includes(index === 0 ? "transform" : "color"), selector + " 过渡属性 " + properties);
        assert.equal(duration, "0.24s", selector + " 窗帘与文字/图标时长");
        assert(delay.split(",").every((x: string) => x.trim() === "0s"), selector + " 过渡延迟 " + delay);
        assert.equal(easing, "cubic-bezier(0.22, 1, 0.36, 1)", selector + " 窗帘与文字/图标曲线");
      }
      assert.notEqual(mid.color, initial.color, selector + " 文字反色滞后");
      assert.notEqual(mid.color, "rgb(255, 255, 255)", selector + " 文字提前反白");
      if (mode === "danger") {
        const dark = await evaluate('document.documentElement.dataset.theme !== "light"');
        assert.equal(initial.color, dark ? "rgb(255, 69, 58)" : "rgb(217, 45, 32)");
        assert.notEqual(mid.color, mid.beforeBg, "危险按钮文字与红色窗帘同色");
      } else {
        assert.equal(mid.svg.length, 1, "发送按钮应呈现纸飞机图标");
        assert.notEqual(mid.svg[0], initial.svg[0], "图标反色滞后");
        assert.notEqual(mid.svg[0], "rgb(255, 255, 255)", "图标提前反白");
        await shot("14-hover-curtain-mid");
      }
      console.log("MID", selector, mid.scaleX, mid.color, mid.timing[0]);
      await call("Animation.setPlaybackRate", { playbackRate: 1 });
    }
    if (mode !== "reduce") {
      await wait(`new DOMMatrixReadOnly(getComputedStyle(${q(selector)}, "::before").transform).a >= .99
        && !${q(selector)}.getAnimations({subtree:true}).some(a => a instanceof CSSTransition)`);
    }
    const state = await inspectCurtain(selector);
    assert(state.scaleX >= 0.99 && state.origin.startsWith("0px "), JSON.stringify(state));
    assert.equal(state.duration, mode === "reduce" ? "0s" : "0.24s");
    assert.equal(state.zIndex, "-1");
    assert.equal(state.isolation, "isolate");
    assert.equal(state.overflow, "hidden");
    const bg = parseCssColor(state.beforeBg);
    if (mode === "danger") assert.deepEqual(bg, [217, 45, 32]);
    else if (mode !== "preset") assert(isBlue(bg), state.beforeBg);
    const white = "rgb(255, 255, 255)";
    assert.equal(state.color, white, selector);
    for (const color of state.svg) assert.equal(color, white, selector + " SVG");
    const ratio = contrastRatio(parseCssColor(state.color), bg);
    assert(ratio >= 4.5, selector + " 对比度 " + ratio);
    for (const [node, text, fill] of state.details) {
      const surface = parseCssColor(fill, bg);
      const contrast = contrastRatio(parseCssColor(text, surface), surface);
      assert(contrast >= 4.5, selector + " " + node + " 文字对比度 " + contrast.toFixed(2));
    }
    console.log("HOVER", selector, mode, state.scaleX, state.duration, state.beforeBg, ratio.toFixed(2));
    return state;
  }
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
  assert.equal(await evaluate("document.documentElement.dataset.theme"), "light");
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
  // The legacy .kbd style has no permanent instance in the workbench.
  await evaluate('document.body.append(Object.assign(document.createElement("span"), {id:"audit-kbd", className:"kbd"}))');
  await checkTypography("body");
  for (const selector of [".code-block pre", ".md-table code", ".kbd"]) await checkTypography(selector, true);
  await evaluate('document.getElementById("audit-kbd").remove()');
  const release = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({
    name: "audit:stream",
    setup(ctx) {
      ctx.registerTool({ name: "mcp__approval", description: "Approval probe", parameters: { type: "object" }, execute: () => "approved" });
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
  await call("Animation.enable");
  const running = app.runManager.submit({ sessionId: id, prompt: "检查滚动位置" });
  assert.equal(running.kind, "stream");
  try {
    await wait(q(".msg-streaming .msg-body") + '?.textContent.includes("正在检查")');
    assert.equal(await evaluate(messages + ".scrollTop"), 220);
    await wait(q(".composer .btn-danger:enabled") + " !== null");
    for (const next of ["dark", "light"]) {
      await checkHover(".composer .btn-danger", "danger");
      await moveMouseAway();
      await click(".theme-toggle");
      await wait(`document.documentElement.dataset.theme === "${next}" && !${q(".composer .btn-danger")}.getAnimations().length`);
    }
  } finally {
    release.resolve();
  }
  await wait("!" + q(".msg-streaming") + " && document.querySelectorAll('.msg').length===34");
  assert.equal(await evaluate(messages + ".scrollTop"), 220);
  await type("@package");
  await wait(q(".mention-popover .mention-item") + "!==null");
  await checkNoCurtain(".mention-popover .mention-item");
  await moveMouseAway();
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
  for (const control of ["[data-action=toggle-composer-expand]", "[data-action=scroll-to-bottom]", ".composer-attachments button"])
    assert.equal(await evaluate(`getComputedStyle(${q(control)}).position`), "absolute", control);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".composer-attachments button"), "::before").content'), "none");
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
    if (name === "terminal") await checkTypography(".artifact-term-output", true);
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
  await checkNoCurtain("[data-menu=options]>button");
  await moveMouseAway();
  await shot("06-options");
  await composer("more-options");
  await click("[data-action=scroll-to-bottom]");
  await wait(messages + ".scrollHeight-" + messages + ".clientHeight-" + messages + ".scrollTop<2");
  await click(".theme-toggle");
  await wait('document.documentElement.dataset.theme==="dark"');
  await shot("07-dark");
  await click(".theme-toggle");
  await resize(720, 760);
  await wait(q('[data-overflow-item="artifacts"]') + "!==null");
  await toolbar("outline");
  await wait(q(".outline-panel") + "!==null");
  assert(await evaluate(`(() => {
    const el = document.querySelector(".outline-panel");
    const rect = el.getBoundingClientRect();
    return getComputedStyle(el).position === "fixed" && rect.width <= window.innerWidth;
  })()`), "窄屏对话目录应使用不超视口宽度的悬浮抽屉");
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
  failure = 0;
  await click(row(id));
  await wait(q(row(id) + ".active") + " && !" + area + ".disabled");
  const mainControls = [".session-item.active", ".composer .btn-primary", '[data-toolbar-item="files"]'];
  const model = '.composer-actions [data-composer-action="select-model"]';
  const session = ".session-item:not(.active)";
  async function switchTheme(theme: "light" | "dark") {
    await moveMouseAway();
    await click(".theme-toggle");
    await wait(`document.documentElement.dataset.theme === "${theme}"`);
    await neutral(...mainControls);
  }
  await moveMouseAway();
  await neutral(...mainControls);
  const send = ".composer .btn-primary";
  async function checkDisabledSend() {
    await type("");
    await hoverCenter(send + ":disabled");
    await sleep(260);
    assert.equal((await inspectCurtain(send)).scaleX, 0);
    await moveMouseAway();
    await type("核对主动作");
  }
  await checkDisabledSend();
  assert.deepEqual(await evaluate(`(() => {
    const button = ${q(send)}, svg = button.querySelector("svg").getBoundingClientRect();
    const style = getComputedStyle(button);
    return [button.offsetWidth, button.offsetHeight, style.borderRadius, style.borderTopWidth, svg.width, svg.height];
  })()`), [30, 30, "50%", "1px", 15, 15]);
  await checkHover(send, "mid");
  await shot("14-hover-curtain-done");
  for (const selector of [model, ".settings-toggle", ".sidebar .device", '[data-toolbar-item="files"]',
    '[data-toolbar-item="window-controls"] button:disabled']) await checkNoCurtain(selector);
  async function checkSessionActions() {
    const rowFill = await checkNoCurtain(session);
    const sidebar = await evaluate(`getComputedStyle(${q(".sidebar")}).backgroundColor`);
    const actions = `getComputedStyle(${q(session + " .session-actions")})`;
    assert.equal(await evaluate(actions + ".backgroundColor"), sidebar);
    assert((await evaluate(actions + ".backgroundImage")).includes(rowFill), "操作条应延续会话行底色");
    const favorite = session + " .session-actions [data-action=favorite]";
    const fill = await checkNoCurtain(favorite);
    const surface = parseCssColor(fill, parseCssColor(rowFill, parseCssColor(sidebar)));
    const icon = await evaluate(`getComputedStyle(${q(favorite + " svg")}).color`);
    const ratio = contrastRatio(parseCssColor(icon, surface), surface);
    assert(ratio >= 4.5, "嵌套收藏按钮对比度 " + ratio);
    console.log("SESSION ACTION", fill, ratio.toFixed(2));
  }
  await checkSessionActions();
  await shot("14-hover-session");
  await moveMouseAway();
  await toolbar("files");
  await wait(q(".artifact-tree-file .artifact-mention-btn") + " !== null");
  assert(await evaluate(`(() => {
    const a = ${q("[data-action=find-file]")}.getBoundingClientRect();
    const b = ${q("[data-action=search-in-project]")}.getBoundingClientRect();
    return a.top === b.top && a.right <= b.left;
  })()`));
  await checkNoCurtain(".artifact-subtab");
  const fileRow = await checkNoCurtain(".artifact-tree-file");
  const mention = ".artifact-tree-file .artifact-mention-btn";
  const mentionFill = await checkNoCurtain(mention);
  await shot("14-hover-file", [".artifact-panel", ".artifact-search-row"]);
  const panelBg = parseCssColor(await evaluate(`getComputedStyle(${q(".artifact-panel")}).backgroundColor`));
  const mentionBg = parseCssColor(mentionFill, parseCssColor(fileRow, panelBg));
  const mentionColor = await evaluate(`getComputedStyle(${q(mention)}).color`);
  assert(contrastRatio(parseCssColor(mentionColor), mentionBg) >= 4.5, "@ 对比度");
  await moveMouseAway();
  await toolbar("files");
  await switchTheme("dark");
  await checkDisabledSend();
  await checkNoCurtain(model);
  await checkHover(send);
  await shot("15-dark-hover-curtain");
  await checkSessionActions();
  await moveMouseAway();
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await checkHover(send, "reduce");
  await moveMouseAway();
  await call("Emulation.setEmulatedMedia", { features: [] });
  const soft = await fetch(new URL("/api/settings/general", server.url), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: "soft-dark" }),
  });
  assert(soft.ok, await soft.text());
  await wait('document.documentElement.dataset.theme === "soft-dark"');
  await checkHover(send);
  await switchTheme("light");

  const policy = await fetch(new URL("/api/settings/security", server.url), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ defaultToolMode: "ask" }),
  });
  assert(policy.ok, await policy.text());
  const approval = app.kernel.callTool("mcp__approval", {}, { sessionId: id, cwd, signal: AbortSignal.timeout(15000) });
  await wait(q("[data-tool-approval]") + " !== null");
  await checkNoCurtain('[data-action="approve-tool"]');
  await checkNoCurtain('[data-action="reject-tool"]');
  await click('[data-action="reject-tool"]');
  assert((await approval).isError);
  await wait(q("[data-tool-approval]") + " === null");
  await moveMouseAway();

  for (const [status, title, description] of [
    ["todo", "整理文件搜索", "核对文件名和项目文本搜索。"],
    ["in_progress", "调整工作台布局", "检查窄屏工具栏和阅读宽度。"],
    ["review", "检查主题对比度", "复核亮色、暗色和减少动态效果。"],
  ]) {
    const response: Response = await fetch(new URL("/api/board/cards", server.url), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, title, description, workspacePath: cwd }),
    });
    assert.equal(response.status, 201, await response.text());
  }
  async function checkTypography(selector: string, mono = false) {
    const fonts: string[] = await evaluate(`[...new Set([...document.querySelectorAll(${JSON.stringify(selector)})]
      .map(el => getComputedStyle(el).fontFamily))]`);
    assert(fonts.length, selector + " 未命中字体检查元素");
    for (const font of fonts) {
      assert.doesNotMatch(font, /Songti|SimSun|STSong|Noto Serif/i, selector + " 字体 " + font);
      if (mono) assert.match(font, /ui-monospace/i, selector + " 缺少等宽回退 " + font);
    }
  }
  async function settingsPage(name: string, ready: string, mono?: string) {
    await wait(q(ready) + " !== null && " + q('.settings-body[aria-busy="false"]') + " !== null");
    await evaluate('document.querySelector(".settings-body").scrollTop = 0');
    await checkTypography(".settings-modal :is(input, select, textarea, button, code, pre, kbd, samp)");
    if (mono) await checkTypography(mono, true);
    assert(await evaluate(`[...document.querySelectorAll('[role="dialog"] button')].every(el =>
      !el.matches(".btn-curtain, .btn-curtain-danger") && getComputedStyle(el, "::before").content === "none")`),
      name + " 对话框按钮出现窗帘");
    await shot(name, [".settings-modal", ".settings-nav", ".settings-content", ".settings-body"]);
  }
  async function settings(name: string, drill = false) {
    await click(".settings-toggle");
    const active = '.settings-nav [aria-pressed="true"]';
    await wait(q(active + ":enabled") + " && " + q(".settings-body") + " !== null");
    await neutral(active);
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".settings-modal")).outlineStyle'), "none");
    await settingsPage(name, active);
    await checkNoCurtain(active);
    await moveMouseAway();
    if (drill) {
      const provider = '[data-open-provider="api:deepseek"]';
      await click('[data-settings-tab="providers"]');
      await settingsPage(name + "-providers", provider, ".provider-row code");
      await click(provider);
      await settingsPage(name + "-provider", '[name="manualModel"]', "[data-provider] .settings-mono");
      await evaluate(`(() => {
        const input = document.querySelector('[name="manualModel"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "audit-model");
        input.dispatchEvent(new Event("input", {bubbles:true}));
      })()`);
      await click('[data-action="add-model"]:enabled');
      await click('[data-model="audit-model"] [data-action="model-options"]');
      await settingsPage(name + "-model", '[data-model-options="audit-model"]', '[name="extraBody"]');
      if (!(await evaluate(q(".settings-nav-more") + ".open"))) await click(".settings-nav-more summary");
      await click('[data-settings-tab="secrets"]');
      await settingsPage(name + "-secrets", "[data-secret-backend]", '.settings-body [name="key"]');
      await click('[data-settings-tab="hooks"]');
      await settingsPage(name + "-hooks", "[data-hook-logs]");
      await click('[data-action="add-hook"]');
      await settingsPage(name + "-hook-editor", '[data-action="save-hook"]', '.settings-body [name="matcher"]');
      await click('[data-settings-tab="themes"]');
      await settingsPage(name + "-themes", "[data-preset]");
      await click('[data-settings-tab="remoteHosts"]');
      await settingsPage(name + "-remote-hosts", '[data-action="add-remote-host"]');
      await click('[data-settings-tab="keybindings"]');
      await settingsPage(name + "-keybindings", '[data-setting="keybindings.overrides"]', "[data-binding] kbd");
      await click('[data-settings-tab="about"]');
      await settingsPage(name + "-about", '[data-action="copy-version"]', '[data-section="about"] .settings-mono');
      if (!(await evaluate(q(".settings-nav-more") + ".open"))) await click(".settings-nav-more summary");
      await click('[data-settings-tab="network"]');
      await settingsPage(name + "-network", '[data-setting="network.proxy.type"]', '[data-setting="network.proxy.noProxy"] input');
      await click('[data-settings-tab="data"]');
      await settingsPage(name + "-data", "[data-storage]", '[data-section="data"] code');
      await click('[data-settings-tab="memory"]');
      await settingsPage(name + "-memory", '[data-action="save-memory"]');
      await click('[data-settings-tab="prompts"]');
      await settingsPage(name + "-prompts", '[data-action="save-prompt"]', '.settings-body [name="name"]');
    }
    await click('.settings-content [aria-label="关闭设置"]');
  }
  async function board(name: string) {
    await click(".board-toggle");
    await wait('document.querySelectorAll(".board-columns section:has(.board-card)").length === 3');
    assert(await evaluate(`[...document.querySelectorAll(".board-columns section, .board-card")].every(el => {
      const s = getComputedStyle(el);
      return s.borderRadius === "0px" && s.borderTopWidth === "0px" && s.borderLeftWidth === "0px"
        && s.backgroundColor === "rgba(0, 0, 0, 0)";
    })`));
    await neutral('[data-action="dispatch-card"]');
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".board-modal")).outlineStyle'), "none");
    await shot(name, [".board-modal", ".board-columns", ".board-columns section"]);
    await checkNoCurtain('.board-modal [data-action="delete-card"]');
    await moveMouseAway();
    await click('.board-modal [aria-label="关闭看板"]');
  }
  async function palette(name: string) {
    await toolbar("more-tabs");
    await checkNoCurtain("#more-tabs .command-palette-trigger");
    await click("#more-tabs .command-palette-trigger");
    await moveMouseAway();
    const active = '.command-palette-item[data-active="true"]';
    await wait(q(active) + " !== null");
    await neutral(active);
    assert(await evaluate(`(() => {
      const input = getComputedStyle(document.querySelector(".command-palette-input"));
      const hints = getComputedStyle(document.querySelector(".command-palette-hints"));
      return input.outlineStyle === "none" && input.borderBottom === hints.borderTop;
    })()`), "命令面板搜索框分隔线");
    await shot(name, [".command-palette", ".command-palette-list"]);
    await checkNoCurtain(active);
    await checkNoCurtain('.command-palette-item[data-item-id="action:inspector"]');
    await moveMouseAway();
    await click(".command-palette-backdrop");
  }
  async function studio(name: string, testDraft = false) {
    await click(".studio-toggle");
    const save = ".editor-actions .toolbar-btn-primary:not([hidden])";
    await wait(q(".file-item.active") + " && " + q(save) + " !== null");
    await neutral(".file-item.active", save);
    assert(await evaluate(`(() => {
      const tool = [...document.querySelectorAll(".plugin-cap-tool code")].find(el => el.textContent === "workspace_search_text");
      const range = document.createRange();
      range.selectNodeContents(tool);
      return range.getClientRects().length === 1 && tool.scrollWidth <= tool.clientWidth + 1;
    })()`), "工作室工具名被挤压或截断");
    const enable = ".plugin-card.disabled [data-action=toggle-plugin]:enabled";
    await checkNoCurtain(enable);
    assert(await evaluate(`(() => {
      for (let node = ${q(enable)}; node; node = node.parentElement)
        if (getComputedStyle(node).opacity !== "1") return false;
      return true;
    })()`), "禁用插件的启用按钮被淡化");
    await checkNoCurtain(".file-item.active");
    await checkNoCurtain(".editor-actions [data-action=verify-plugin]");
    await checkNoCurtain(".editor-actions .toolbar-btn-danger");
    await moveMouseAway();
    await shot(name, [".plugins-pane", ".plugins-list", ".plugin-editor", ".editor-toolbar"]);
    if (testDraft) {
      // Built-in plugins are read-only. A new draft enables Save without writing any files.
      await click("[data-action=new-plugin-template]");
      await wait(q(save + ":enabled") + " !== null");
      await checkHover(save + ":enabled");
      await moveMouseAway();
      await click(".theme-toggle");
      await wait('document.documentElement.dataset.theme === "dark" && !' + q(save) + '.getAnimations({subtree:true}).length');
      await checkHover(save + ":enabled");
      await moveMouseAway();
      await click(".theme-toggle");
      await wait('document.documentElement.dataset.theme === "light"');
    }
    await click(".studio-toggle");
    await wait(q(".messages") + " !== null");
  }
  await settings("16-settings-light", true);
  await switchTheme("dark");
  await settings("16-settings-dark");
  await switchTheme("light");
  await palette("17-command-palette");
  await board("18-board-light");
  await switchTheme("dark");
  await board("18-board-dark");
  await switchTheme("light");
  await studio("19-plugin-studio");
  await resize(960, 760);
  await wait("window.innerWidth === 960");
  await settings("20-narrow-settings", true);
  await palette("20-narrow-command-palette");
  await board("20-narrow-board");
  await studio("20-narrow-plugin-studio", true);
  await resize(1440, 900);
  assert.equal(presets.length, 8);
  for (const base of ["light", "dark"] as const) {
    if (base === "dark") await switchTheme("dark");
    for (const preset of presets.filter(p => p.base === base)) {
      await click(".settings-toggle");
      await click('[data-settings-tab="themes"]');
      const button = `[data-preset="${preset.id}"] .row-title-btn`;
      await click(button);
      await wait(q(button) + '.ariaPressed === "true"');
      assert.equal(await evaluate('document.documentElement.style.getPropertyValue("--accent")'), preset.colors.accent ?? "");
      console.log("PRESET", preset.id);
      await checkNoCurtain(button);
      await moveMouseAway();
      await click('.settings-content [aria-label="关闭设置"]');
      await checkHover(send + ":enabled", "preset");
      await moveMouseAway();
    }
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
