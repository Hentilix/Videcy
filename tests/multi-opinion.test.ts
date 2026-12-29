import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentBackend, RunHookContext, RunRequest } from "../src/core/types";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

const name = "user:multi-opinion";
const filename = "multi-opinion.ts";
let dir: string, app: VidecyApp, sessionId: string;
let calls: RunRequest[], probes: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-opinion-"));
  copyFileSync("plugins/slash-commands.ts", join(dir, "slash-commands.ts"));
  app = await createVidecyApp({cwd: dir, pluginsDir: dir, dbPath: ":memory:", watchPlugins: false});
  sessionId = app.store.createSession({cwd: dir, backendId: "test:default", model: "parent"}).id;
  calls = [];
  probes = [];
  await backend("test:default");
  const source = readFileSync(join("plugins", filename), "utf8");
  await app.pluginHost.saveAndReloadPlugin("fixture-multi-opinion.ts", source);
});

afterEach(async () => {
  await app.close();
  rmSync(dir, {recursive: true, force: true});
});

async function backend(id: string, run: AgentBackend["run"] = async () => {}, available: AgentBackend["available"] = () => true) {
  const status = await app.kernel.mountPlugin({name: id, setup(ctx) {
    ctx.registerBackend({
      id, name: id, description: id, kind: "local",
      available() { probes.push(id); return available(); },
      run(req, emit) { calls.push(req); return run(req, emit); },
    });
  }});
  expect(status.status).toBe("loaded");
}

async function command(cmd: string, args = "", cwd = dir) {
  const res = await app.fetch(new Request("http://localhost/api/commands/" + cmd, {
    method: "POST", body: JSON.stringify({sessionId, args, cwd}),
  }));
  expect(res.status).toBe(200);
  return (await res.json() as {output: string}).output;
}

test("empty workflows are inert and invalid settings diagnose only the rejected entries", async () => {
  await backend("test:a");
  const empty = await command("workflows");
  for (const part of ["/compare", "/council", "timeoutMs", "30000", name, '"members"']) {
    expect(empty).toContain(part);
  }
  expect(probes).toEqual([]);
  for (const timeoutMs of [0, -1, NaN, Infinity]) {
    const plugin = (await import("../plugins/multi-opinion")).default;
    const status = await app.kernel.mountPlugin(plugin, undefined, {config: {members: "bad", timeoutMs}});
    expect(status.status).toBe("loaded");
    const output = await command("workflows");
    expect(output).toContain("30000");
    expect(output).toContain("members 必须");
    expect(output).toContain("timeoutMs 必须");
  }
  const status = await app.pluginHost.setPluginConfig(name, {timeoutMs: 456, members: [
    null, [], {}, {backendId: "  "}, {backendId: "test:a", name: 1}, {backendId: "test:a", model: false},
    {backendId: "test:a", instructions: {}}, {backendId: " test:a ", name: "审阅", model: "m1", instructions: "验证边界"},
  ]});
  expect(status.status).toBe("loaded");
  const output = await command("workflows");
  for (const part of ["456", "审阅", "test:a", "m1", "验证边界", "可用", "members[0]", "members[6]"]) {
    expect(output).toContain(part);
  }
  expect(probes).toEqual(["test:a"]);
  expect(calls).toEqual([]);
});

function turn(prompt: string, signal = new AbortController().signal) {
  return app.kernel.runTurn({
    sessionId, cwd: dir, prompt, signal, backendId: "test:default", model: "parent", systemPrompt: "base",
    branch: {parentId: "root", messageId: "fork", inheritedCount: 1},
    history: [{sessionId, id: "old", role: "user", content: "earlier", createdAt: 1}],
  }, () => {});
}

async function submit(prompt: string) {
  const result = app.runManager.submit({sessionId, prompt});
  if (result.kind !== "stream") throw new Error(JSON.stringify(result));
  return new Response(result.stream).text();
}

test("compare overlaps probes and runs, preserves history and raw text, and persists only the slash reply", async () => {
  const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  const probeA = Promise.withResolvers<void>(), probeB = Promise.withResolvers<void>();
  await backend("test:a", async (req, emit) => {
    req.history[0].content = "modified";
    a.resolve();
    await b.promise;
    emit({type: "text_delta", text: "first"});
    emit({type: "usage", inputTokens: 3, outputTokens: 4});
    emit({type: "usage", inputTokens: -1, outputTokens: NaN});
    emit({type: "usage", inputTokens: 6, outputTokens: 7});
    emit({type: "text_delta", text: " reply"});
  }, async () => { probeA.resolve(); await probeB.promise; return true; });
  await backend("test:b", async (_, emit) => {
    b.resolve();
    await a.promise;
    emit({type: "text_delta", text: "second"});
    emit({type: "text_delta", text: " reply"});
  }, async () => { probeB.resolve(); await probeA.promise; return true; });
  for (const role of ["user", "assistant", "user", "assistant"] as const) {
    app.store.appendMessage({sessionId, role, content: "old " + role});
  }
  await submit("/CoMPare test:a,,test:b,test:a one   two\n  three");
  expect(calls.map(r => r.backendId)).toEqual(["test:a", "test:b"]);
  expect(probes).toEqual(["test:a", "test:b"]);
  for (const req of calls) {
    expect(req.prompt).toBe("one   two\n  three");
    expect(req.cwd).toBe(dir);
    expect(req.sessionId).toBe(sessionId);
    expect(req.model).toBeUndefined();
  }
  expect(calls[1].history.map(m => m.content)).toEqual(["old user", "old assistant", "old user", "old assistant"]);
  const reply = app.store.listMessages(sessionId).at(-1)!;
  expect(reply.backendId).toBe("plugin:user:slash-commands");
  expect(reply.meta?.finishReason).toBe("plugin_short_circuit");
  expect(reply.content).toContain("## 多订阅并发对比");
  expect(reply.content).toContain("| 后端 | 状态 | 耗时 | Token |");
  expect(reply.content).toMatch(/\| test:a \| ok \| \d+ ms \| 20 \|/);
  expect(reply.content).toMatch(/### 1\. test:a[\s\S]*first reply[\s\S]*### 2\. test:b[\s\S]*second reply/);
});

test("sync throws, rejections and error events retain partial text and isolate sibling output", async () => {
  await backend("test:a", (_, emit) => { emit({type:"text_delta", text:"partial"}); throw new Error("sync"); });
  await backend("test:b", async () => { throw new Error("rejection"); });
  await backend("test:c", async (_, emit) => {
    emit({type:"text_delta", text:"prefix"});
    emit({type:"error", message:"failure"});
  });
  await backend("test:d", async (_, emit) => { emit({type:"text_delta", text:"healthy"}); });
  const result = await turn("/compare test:a,test:b,test:c,test:d task");
  expect(result.backendId).toBe("plugin:user:slash-commands");
  expect(result.assistantText.match(/\| error \|/g)).toHaveLength(3);
  expect(result.assistantText).toContain("| test:d | ok |");
  for (const text of ["partial", "sync", "rejection", "(空回复)", "prefix", "failure", "healthy"]) {
    expect(result.assistantText).toContain(text);
  }
  expect(calls).toHaveLength(4);
});

test("compare validates every target before invoking any lane", async () => {
  await backend("test:a");
  await backend("test:b", undefined, () => false);
  await backend("test:c", undefined, () => { throw new Error("unavailable"); });
  await backend("test:d", undefined, async () => { throw new Error("unavailable"); });
  for (const args of ["", "test:a,test:b", "test:a,test:b    "]) {
    expect((await turn("/compare " + args)).assistantText).toContain("用法");
  }
  for (const ids of ["test:a", "test:a,test:a", ",,"]) {
    expect((await turn("/compare " + ids + " hi")).assistantText).toContain("至少");
  }
  const missing = await turn("/compare test:a,test:x,test:y hi");
  expect(missing.assistantText).toMatch(/未注册.*test:x.*test:y/);
  expect(probes).toEqual([]);
  const offline = await turn("/compare test:a,test:b,test:c,test:d hi");
  expect(offline.assistantText).toMatch(/不可用.*test:b.*test:c.*test:d/);
  expect(calls).toEqual([]);
});

test("council rejects empty configurations, missing prompts and any invalid target before dispatch", async () => {
  await backend("test:a");
  await backend("test:b", undefined, () => false);
  expect((await turn("/council topic")).assistantText).toContain(name);
  await app.pluginHost.setPluginConfig(name, {members: [{}], timeoutMs: -1});
  const invalid = await command("council", "topic");
  for (const part of [name, '"members"', "members[0]", "timeoutMs 必须"]) expect(invalid).toContain(part);
  for (const [id, reason] of [["test:x","未注册"], ["test:b","不可用"]]) {
    await app.pluginHost.setPluginConfig(name, {members: [{backendId: "test:a"}, {backendId: id}]});
    expect(await command("council")).toContain("用法：/council <prompt>");
    const text = (await turn("/council topic")).assistantText;
    expect(text).toContain(reason);
    expect(text).toContain(id);
    expect(await command("workflows")).toContain(reason);
  }
  expect(calls).toEqual([]);
});

test("hot configured council shares a probe but dispatches roles concurrently with independent instructions", async () => {
  const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  await backend("test:a", async (req, emit) => {
    if (req.model === "first") { a.resolve(); await b.promise; }
    if (req.model === "second") { b.resolve(); await a.promise; }
    emit({type:"text_delta", text:req.systemPrompt});
  });
  const status = await app.pluginHost.setPluginConfig(name, {members: [
    {name:"甲|乙\n丙", backendId:"test:a", instructions:" 设计 ", model:" first "},
    {name:"反例", backendId:"test:a", instructions:"质疑", model:"second"},
    {backendId:"test:a", instructions:" ", model:" "},
  ]});
  expect(status.status).toBe("loaded");
  const {assistantText} = await turn("/council line  one\nline two");
  expect(probes).toEqual(["test:a"]);
  expect(calls.map(r => [r.systemPrompt, r.model])).toEqual([["设计","first"], ["质疑","second"], ["base",undefined]]);
  for (const req of calls) {
    expect(req.branch?.messageId).toBe("fork");
    expect(req.prompt).toBe("line  one\nline two");
    expect(req.history[0].content).toBe("earlier");
  }
  expect(assistantText).toContain("## 多角色协作评审");
  expect(assistantText).toContain("| 角色 | 后端 | 状态 | 耗时 | Token |");
  expect(assistantText).toContain("| 甲\\|乙 丙 | test:a | ok |");
  expect(assistantText).toMatch(/### 1\.[\s\S]*设计[\s\S]*### 2\. 反例[\s\S]*质疑[\s\S]*### 3\.[\s\S]*base/);
});

const compare = "/compare test:a,test:b task";

async function checkTimers(delay: number, run: () => Promise<void>, expected = 2) {
  const timers = spyOn(globalThis, "setTimeout");
  const cleared = spyOn(globalThis, "clearTimeout");
  try {
    await run();
    const lanes = timers.mock.calls.flatMap((args, i) => args[1] === delay ? [timers.mock.results[i].value] : []);
    expect(lanes).toHaveLength(expected);
    for (const timer of lanes) expect(cleared).toHaveBeenCalledWith(timer);
  } finally {
    timers.mockRestore();
    cleared.mockRestore();
  }
}

for (const source of ["manager", "parent", "unload", "reload"]) {
  test(source + " aborts both lanes even when runs ignore signals and reject late", async () => {
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    for (const id of ["test:a", "test:b"]) {
      await backend(id, async (_, emit) => {
        if (calls.length === 2) entered.resolve();
        await late.promise;
        emit({type:"text_delta", text:"late"});
        throw new Error("after cancellation");
      });
    }
    await checkTimers(30000, async () => {
      const parent = new AbortController();
      const result = source === "manager" ? submit(compare) : turn(compare, parent.signal);
      await entered.promise;
      const start = performance.now();
      if (source === "manager") expect(app.runManager.cancel(sessionId)).toMatchObject({cancelled:true});
      if (source === "parent") parent.abort();
      if (source === "unload") expect(await app.kernel.unmountPlugin(name)).toEqual([]);
      if (source === "reload") expect((await app.pluginHost.setPluginConfig(name, {timeoutMs:100})).status).toBe("loaded");
      expect(calls.map(c => c.signal.aborted)).toEqual([true, true]);
      const output = await result;
      expect(performance.now() - start).toBeLessThan(1000);
      if (typeof output === "string") expect(output).toContain('"finishReason":"aborted"');
      else if (source === "parent") expect(output.finishReason).toBe("aborted");
      else expect(output.assistantText.match(/\| aborted \|/g)).toHaveLength(2);
      late.resolve();
      await Bun.sleep(0);
    });
  }, 2500);
}

test("pre-cancel and cancellation during a stuck availability probe never dispatch", async () => {
  const entered = Promise.withResolvers<void>(), wait = Promise.withResolvers<boolean>();
  await backend("test:a", undefined, () => { entered.resolve(); return wait.promise; });
  await backend("test:b");
  expect((await turn(compare, AbortSignal.abort())).finishReason).toBe("aborted");
  expect(probes).toEqual([]);
  const parent = new AbortController();
  const result = turn(compare, parent.signal);
  await entered.promise;
  parent.abort();
  expect((await result).finishReason).toBe("aborted");
  wait.reject(new Error("probe failed late"));
  expect(calls).toEqual([]);
}, 1500);

test("one lane times out, preserving fast and partial output and ignoring abort-time events", async () => {
  await app.pluginHost.setPluginConfig(name, {timeoutMs: 60});
  await backend("test:a", async (_, emit) => { emit({type:"text_delta", text:"fast"}); });
  const release = Promise.withResolvers<void>();
  await backend("test:b", async (req, emit) => {
    emit({type:"text_delta", text:"partial"});
    req.signal.addEventListener("abort", () => emit({type:"text_delta", text:"too late"}), {once:true});
    await release.promise;
  });
  await checkTimers(60, async () => {
    const start = performance.now();
    const {assistantText} = await turn(compare);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(assistantText).toContain("| test:a | ok |");
    expect(assistantText).toMatch(/\| test:b \| timeout \| (\d+) ms/);
    expect(Number(assistantText.match(/timeout \| (\d+) ms/)![1])).toBeGreaterThanOrEqual(50);
    expect(assistantText).toContain("fast");
    expect(assistantText).toContain("partial");
    expect(assistantText).not.toContain("too late");
    expect(calls.map(c => c.signal.aborted)).toEqual([false,true]);
    release.resolve();
  });
});

test("a timeout beyond signed 32-bit range is segmented without a premature timeout", async () => {
  await app.pluginHost.setPluginConfig(name, {timeoutMs: 2_147_483_648});
  for (const id of ["test:a", "test:b"]) await backend(id, async () => { await Bun.sleep(15); });
  await checkTimers(2_147_483_647, async () => {
    const {assistantText} = await turn(compare);
    expect(assistantText.match(/\| ok \|/g)).toHaveLength(2);
    expect(calls.map(c => c.signal.aborted)).toEqual([false,false]);
  });
});

test("interleaved HTTP commands do not consume another command, cwd or argument context", async () => {
  await backend("test:a");
  await backend("test:b");
  await app.pluginHost.setPluginConfig(name, {members: [{backendId:"test:a"}]});
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({name:"test:pause", setup(ctx) {
    ctx.onBeforeRun(async () => { entered.resolve(); await resume.promise; }, 7);
  }});
  const pending = turn("/compare test:a,test:b many  spaces\nand lines");
  await entered.promise;
  const normalized = "test:a,test:b many spaces and lines";
  try {
    expect(await command("compare", "test:a,test:b direct  request\nhere")).toContain("## 多订阅并发对比");
    expect(await command("compare", normalized, tmpdir())).toContain("## 多订阅并发对比");
    expect(await command("council", normalized)).toContain("## 多角色协作评审");
    expect(calls.map(c => c.prompt)).toEqual(["direct  request\nhere", "direct  request\nhere",
      "many spaces and lines", "many spaces and lines", normalized]);
    expect(calls[2].cwd).toBe(tmpdir());
    for (const req of calls) {
      expect(req.history).toEqual([]);
      expect(req.systemPrompt).toBe("");
      expect(req.branch).toBeUndefined();
    }
  } finally {
    resume.resolve();
  }
  expect((await pending).backendId).toBe("plugin:user:slash-commands");
  expect(calls).toHaveLength(7);
  for (const req of calls.slice(5)) {
    expect(req.prompt).toBe("many  spaces\nand lines");
    expect(req.history[0].content).toBe("earlier");
    expect(req.systemPrompt).toBe("base");
    expect(req.branch?.messageId).toBe("fork");
  }
});

test("an earlier short circuit releases its pending request before an identical direct call", async () => {
  await backend("test:a");
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}]});
  await app.kernel.mountPlugin({name:"test:block", setup(ctx) {
    ctx.onBeforeRun(run => { run.shortCircuitResponse = "blocked"; }, 8);
  }});
  expect((await turn("/council old  topic")).assistantText).toBe("blocked");
  expect(calls).toEqual([]);
  expect(await command("council", "old topic")).toContain("## 多角色协作评审");
  expect(calls).toHaveLength(1);
  expect(calls[0].history).toEqual([]);
  expect(calls[0].systemPrompt).toBe("");
  expect(calls[0].prompt).toBe("old topic");
});

test("isolated verification registers only the three commands, disposes both scopes and starts no work", async () => {
  await backend("test:a");
  const source = readFileSync(join("plugins", filename), "utf8");
  const commands = app.kernel.listCommands();
  const spawn = spyOn(Bun, "spawn");
  const spawnSync = spyOn(Bun, "spawnSync");
  const abort = spyOn(AbortController.prototype, "abort");
  try {
    for (const config of [{}, {members:[{backendId:"test:a"}], timeoutMs:123}]) {
      const result = await app.pluginHost.verifyPluginSource(filename, source, {config});
      expect(result.ok).toBe(true);
      expect(result.pluginName).toBe(name);
      expect(result.capabilities).toEqual({
        commands:["compare","council","workflows"], presets:[], widgets:[], backends:[], routes:[], tools:[],
      });
      expect(result.missingDependencies).toBeUndefined();
      expect(result.error).toBeUndefined();
    }
    expect(abort.mock.calls.filter(([e]) => e instanceof Error && e.message === "Plugin unloaded")).toHaveLength(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(app.kernel.listCommands()).toEqual(commands);
    expect(probes).toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    abort.mockRestore();
    spawn.mockRestore();
    spawnSync.mockRestore();
  }
});

test("unload between capture and slash dispatch cancels every pending command without invoking the default", async () => {
  const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let count = 0;
  await app.kernel.mountPlugin({name:"test:paused", setup(ctx) {
    ctx.onBeforeRun(async run => {
      if (run.request.prompt.endsWith("blocked")) run.shortCircuitResponse = "existing reply";
      if (++count === 4) paused.resolve();
      await resume.promise;
    }, 7);
  }});
  const results = Promise.all([compare, "/council task", "/workflows", "/compare blocked"].map(prompt => turn(prompt)));
  await paused.promise;
  await app.kernel.unmountPlugin(name);
  resume.resolve();
  const replies = await results;
  expect(calls).toEqual([]);
  for (const reply of replies.slice(0, 3)) {
    expect(reply.finishReason).toBe("plugin_short_circuit");
    expect(reply.assistantText).toMatch(/user:multi-opinion.*取消/);
  }
  expect(replies[3].assistantText).toBe("existing reply");
});

test("identical HTTP arguments cannot steal a paused turn's context", async () => {
  await backend("test:a");
  await backend("test:b");
  const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  await app.kernel.mountPlugin({name:"test:pause", setup(ctx) {
    ctx.onBeforeRun(async run => {
      run.request = {...run.request, systemPrompt:"updated"};
      paused.resolve();
      await resume.promise;
    }, 8);
  }});
  const pending = turn("/compare test:a,test:b same  prompt\nnext");
  await paused.promise;
  try {
    await command("compare", "test:a,test:b same prompt next");
  } finally {
    resume.resolve();
  }
  expect((await pending).backendId).toBe("plugin:user:slash-commands");
  expect(calls).toHaveLength(4);
  for (const req of calls.slice(0, 2)) {
    expect(req.history).toEqual([]);
    expect(req.systemPrompt).toBe("");
    expect(req.prompt).toBe("same prompt next");
    expect(req.branch).toBeUndefined();
  }
  for (const req of calls.slice(2)) {
    expect(req.history[0].content).toBe("earlier");
    expect(req.systemPrompt).toBe("updated");
    expect(req.prompt).toBe("same  prompt\nnext");
    expect(req.branch?.messageId).toBe("fork");
  }
});

test("replacing request before short circuit leaves no pending entry for an identical HTTP command", async () => {
  await backend("test:a");
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}]});
  let completed!: RunHookContext;
  await app.kernel.mountPlugin({name:"test:replace", setup(ctx) {
    ctx.onBeforeRun(run => {
      completed = run;
      run.request = {...run.request};
      run.shortCircuitResponse = "blocked";
    }, 7);
  }});
  expect((await turn("/council old  topic")).assistantText).toBe("blocked");
  await command("council", "old topic");
  expect(calls).toHaveLength(1);
  expect(calls[0].history).toEqual([]);
  expect(calls[0].systemPrompt).toBe("");
  expect(calls[0].prompt).toBe("old topic");
  // A retained entry would let the unload handler write into a completed turn.
  delete completed.shortCircuitResponse;
  await app.kernel.unmountPlugin(name);
  expect(completed.shortCircuitResponse).toBeUndefined();
});

test("simultaneous turns with identical normalized keys each retain their own whitespace", async () => {
  await backend("test:a");
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}]});
  await Promise.all([turn("/council same  words"), turn("/council same\nwords")]);
  expect(calls.map(r => r.prompt).sort()).toEqual(["same\nwords","same  words"]);
});

test("nested history metadata and branch writes stay local to one lane", async () => {
  let parent!: RunRequest;
  await app.kernel.mountPlugin({name:"test:history", setup(ctx) {
    ctx.onBeforeRun(({request}) => {
      parent = request;
      request.history[0].meta = {usage: {inputTokens: 42}};
    }, 6);
  }});
  await backend("test:a", async req => {
    req.history[0].meta!.usage!.inputTokens = 0;
    req.branch!.messageId = "mutated";
  });
  await backend("test:b");
  await turn(compare);
  expect(calls[0].branch?.messageId).toBe("mutated");
  expect(calls[0].history[0].meta?.usage?.inputTokens).toBe(0);
  for (const req of [calls[1], parent]) {
    expect(req.history[0].meta?.usage?.inputTokens).toBe(42);
    expect(req.branch?.messageId).toBe("fork");
  }
});

test("RunManager.cancel interrupts a hanging workflows probe and releases its deadline", async () => {
  const entered = Promise.withResolvers<void>(), wait = Promise.withResolvers<boolean>();
  await backend("test:a", undefined, () => { entered.resolve(); return wait.promise; });
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}], timeoutMs:5000});
  const guard = setTimeout(() => wait.resolve(true), 1200);
  try {
    await checkTimers(5000, async () => {
      const result = submit("/workflows");
      await entered.promise;
      const start = performance.now();
      expect(app.runManager.cancel(sessionId)).toMatchObject({cancelled:true});
      expect(await result).toContain('"finishReason":"aborted"');
      expect(performance.now() - start).toBeLessThan(500);
      expect(calls).toEqual([]);
    }, 1);
  } finally {
    clearTimeout(guard);
    wait.reject(new Error("late workflows probe"));
  }
});

test("all three commands bound hanging probes and preserve the healthy workflows status", async () => {
  const wait = Promise.withResolvers<boolean>();
  await backend("test:a", undefined, () => wait.promise);
  await backend("test:b");
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}, {backendId:"test:b"}], timeoutMs:40});
  const guard = setTimeout(() => wait.resolve(true), 1200);
  try {
    await checkTimers(40, async () => {
      const results = await Promise.all([command("workflows"), command("council", "topic"), turn(compare).then(r => r.assistantText)]);
      expect(calls).toEqual([]);
      for (const result of results) {
        expect(result).toContain("test:a");
        expect(result).toContain("超时");
      }
      expect(results[0]).toMatch(/test:b.*已注册，可用/);
      expect(probes.filter(id => id === "test:a")).toHaveLength(3);
    }, 3);
  } finally {
    clearTimeout(guard);
    wait.reject(new Error("late probe"));
  }
});

test("an async priority 9 hook preserves the handoff across an identical concurrent HTTP call", async () => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  await backend("test:a");
  await backend("test:b");
  await app.kernel.mountPlugin({name:"test:pause-nine", setup(ctx) {
    ctx.onBeforeRun(async () => { entered.resolve(); await resume.promise; }, 9);
  }});
  const pending = turn("/compare test:a,test:b same  prompt\nnext");
  await entered.promise;
  try {
    await command("compare", "test:a,test:b same prompt next");
  } finally {
    resume.resolve();
  }
  expect((await pending).backendId).toBe("plugin:user:slash-commands");
  expect(calls).toHaveLength(4);
  for (const req of calls.slice(0, 2)) {
    expect(req.history).toEqual([]);
    expect(req.prompt).toBe("same prompt next");
  }
  for (const req of calls.slice(2)) {
    expect(req.prompt).toBe("same  prompt\nnext");
    expect(req.history[0].content).toBe("earlier");
    expect(req.systemPrompt).toBe("base");
  }
});

test("priority 9 delay cannot detach a cancelled turn from its parent signal", async () => {
  await backend("test:a");
  await backend("test:b");
  const parent = new AbortController();
  await app.kernel.mountPlugin({name:"test:abort-nine", setup(ctx) {
    ctx.onBeforeRun(async () => { await Promise.resolve(); parent.abort(); }, 9);
  }});
  expect((await turn(compare, parent.signal)).finishReason).toBe("aborted");
  expect(probes).toEqual([]);
  expect(calls).toEqual([]);
});

test("metadata replacement preserves dispatch and cleanup for an earlier short circuit", async () => {
  await backend("test:a");
  await app.pluginHost.setPluginConfig(name, {members:[{backendId:"test:a"}]});
  let blocked!: RunHookContext;
  await app.kernel.mountPlugin({name:"test:metadata", setup(ctx) {
    ctx.onBeforeRun(run => {
      run.metadata = {};
      if (run.request.prompt.endsWith("blocked")) {
        blocked = run;
        run.shortCircuitResponse = "blocked";
      }
    }, 7);
  }});
  await turn("/council same  words");
  expect((await turn("/council blocked")).assistantText).toBe("blocked");
  delete blocked.shortCircuitResponse;
  await app.kernel.unmountPlugin(name);
  expect(blocked.shortCircuitResponse).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).toBe("same  words");
  expect(calls[0].history[0].content).toBe("earlier");
});

test("a recursively throwing error message never escapes slash dispatch or suppresses siblings", async () => {
  const inner = Object.defineProperty(new Error(), "message", {get() { throw new Error("getter failed"); }});
  const broken = Object.defineProperty(new Error(), "message", {get() { throw inner; }});
  await backend("test:a", async () => { throw broken; });
  await backend("test:b", async (_, emit) => { emit({type:"text_delta", text:"healthy sibling"}); });
  const result = await turn(compare);
  expect(calls.map(req => req.backendId)).toEqual(["test:a", "test:b"]);
  expect(result.backendId).toBe("plugin:user:slash-commands");
  expect(result.assistantText).toContain("| test:a | error |");
  expect(result.assistantText).toContain("Unknown error");
  expect(result.assistantText).toContain("healthy sibling");
});

test("timeout closes only unmatched fences and keeps later role headings outside code", async () => {
  const release = Promise.withResolvers<void>();
  await backend("test:a", async (req, emit) => {
    if (req.model === "last") {
      emit({type:"text_delta", text:"```ts\ncomplete\n```"});
      return;
    }
    emit({type:"text_delta", text:req.model === "ticks" ? "```ts\npartial" : "~~~~js\n~~~\npartial"});
    await release.promise;
  });
  await app.pluginHost.setPluginConfig(name, {timeoutMs:40, members:["ticks", "waves", "last"].map(model =>
    ({name:model, model, backendId:"test:a"}))});
  try {
    const {assistantText} = await turn("/council task");
    expect(assistantText.match(/\| timeout \|/g)).toHaveLength(2);
    expect(assistantText).toContain("```ts\npartial\n```\n\n### 2. waves");
    expect(assistantText).toContain("~~~~js\n~~~\npartial\n~~~~\n\n### 3. last");
    expect(assistantText.endsWith("```ts\ncomplete\n```")).toBe(true);
  } finally {
    release.resolve();
  }
});
