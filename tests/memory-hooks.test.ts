import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionStore } from "../src/core/store";
import * as context from "../src/core/context";
import { HookRunner } from "../src/core/hooks";
import { SettingsManager } from "../src/core/settings";
import { BUILTIN_API_PROVIDERS } from "../src/backends/builtin-plugin";
import { createVidecyApp, type VidecyApp } from "../src/server/app";
import { createStreamRedactor } from "../src/core/redaction";

test("upgrades a sessions/messages database and persists R21 records", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-old-"));
  try {
    const path = join(dir, "old.db");
    const db = new Database(path);
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,backend_id TEXT,model TEXT,cwd TEXT,created_at INTEGER,updated_at INTEGER);
      CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,backend_id TEXT,model TEXT,meta_json TEXT,created_at INTEGER);
      INSERT INTO sessions VALUES('s','old','test',NULL,'/',1,1);
      INSERT INTO messages VALUES('m','s','user','hello',NULL,NULL,NULL,1);`);
    db.close();
    const store = new SessionStore(path);
    expect(store.getSession("s")?.title).toBe("old");
    expect(store.listMessages("s")[0]?.content).toBe("hello");
    const m = store.createMemory({ title: "a", content: "b", tags: ["t"], scope: "global", pinned: true });
    const hook = store.createHook({
      name: "h",
      event: "before_run",
      actionType: "command",
      command: "echo hi",
      enabled: true,
      timeoutMs: 500,
    });
    for (let i = 0; i < 201; i++)
      store.appendHookLog({
        hookId: hook.id,
        hookName: "h",
        event: hook.event,
        actionType: "command",
        status: "ok",
        exitCode: 0,
        durationMs: 1,
        output: String(i),
        createdAt: 1,
      });
    store.close();
    const next = new SessionStore(path);
    expect(next.listMemories()).toEqual([m]);
    expect(next.listHooks({ enabledOnly: true })).toEqual([hook]);
    expect(next.listHookLogs()).toHaveLength(200);
    expect(next.listHookLogs({ hookId: hook.id, limit: 1 })[0]?.output).toBe("200");
    next.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validates memory, ranks text matches independently of cwd bonus, bounds readonly block", () => {
  const input = { title: " TopKey ", content: "</memories> TopKey" + "x".repeat(1000), tags: [" TopKey ", "Foo", "foo"] };
  const clean = context.normalizeMemoryInput(input, ["Top", "TopKey"]);
  expect(clean.tags).toEqual(["[REDACTED]", "foo"]);
  expect(clean.title).toBe("[REDACTED]");
  for (const patch of [
    { title: "a\nb" },
    { content: " " },
    { bad: 1 },
    { scope: "workspace" },
    { tags: [""] },
    { pinned: 1 },
  ])
    expect(() => context.normalizeMemoryInput({ ...input, ...patch })).toThrow(context.MemoryValidationError);
  const records = [
    { id: "a", title: "HELLO" },
    { id: "b", tags: ["hello"] },
    { id: "c", content: "hello" },
    { id: "d", pinned: true },
    { id: "e", scope: "workspace" as const, workspacePath: resolve("a"), content: "离线记忆" },
    { id: "f", scope: "workspace" as const, workspacePath: resolve("b"), pinned: true },
  ].map((m) => ({ ...clean, createdAt: 1, updatedAt: 1, ...m }));
  const find = (q: string, includePinnedOnQuery = false) =>
    context.filterAndRankMemories(records, { workspacePath: "a/.", q, includePinnedOnQuery }).map((m) => m.id);
  expect(find("hello")).toEqual(["b", "a", "c"]);
  expect(find("查询记忆", true)).toEqual(["d", "e"]);
  expect(find("", true)).toEqual(["d"]);
  const { block, items } = context.formatMemoriesBlock(records, { maxChars: 125 });
  expect(block.length).toBeLessThanOrEqual(125);
  expect(block.match(/<\/memories>/g)).toHaveLength(1);
  expect(block).toContain("&lt;/memories>");
  expect(items).toHaveLength(1);
  expect(context.formatMemoriesBlock(records, { maxChars: 5 }).block).toBe("");
  expect(
    context.buildSessionContext({
      sessionId: "s",
      backendId: "t",
      systemPrompt: " abc ",
      messages: [],
      hasBeforeRunHooks: false,
      memories: [],
    }).systemPromptChars,
  ).toBe(5);
});

test("real hook processes strip private keys, redact chunks and bound output before writing logs", async () => {
  const store = new SessionStore(":memory:");
  const settings = new SettingsManager(store, BUILTIN_API_PROVIDERS);
  const keys = ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "VIDECY_INSTANCE_TOKEN", "r21_secret"];
  const prev = keys.map((k) => process.env[k]);
  const runner = new HookRunner({
    store,
    defaultCwd: process.cwd(),
    getPrivateEnvKeys: () => settings.collectPrivateEnvKeys(),
    getRedactionValues: () => settings.collectRedactionValues(),
  });
  const ctx = { sessionId: "demo", workspacePath: process.cwd() };
  try {
    settings.setSecret("R21_SECRET", "private-part");
    keys.forEach((k) => (process.env[k] = "env-value"));
    settings.updateProvider(BUILTIN_API_PROVIDERS[0]!.id, { apiKey: "provider-value" });
    const hook = runner.create({
      name: "test",
      event: "before_run",
      actionType: "command",
      enabled: false,
      command: `bun -e 'const e=process.env; console.log(e.VIDECY_HOOK_EVENT,e.VIDECY_SESSION_ID,e.VIDECY_WORKSPACE,${keys.map((k) => "e." + k).join(",")}); require("node:fs").writeSync(1,"private-"); await Bun.sleep(30); console.log("part"); console.error("provider-value env-value")'`,
    });
    const log = (await runner.testHook(hook.id, ctx))!.log;
    expect(log.status).toBe("ok");
    expect(log.output).toContain("before_run demo " + ctx.workspacePath + " undefined undefined undefined undefined");
    expect(log.output.match(/\[REDACTED\]/g)).toHaveLength(3);
    runner.update(hook.id, { command: `bun -e 'console.log("x".repeat(7997)+"private-part"+"z".repeat(66000))'` });
    const large = (await runner.testHook(hook.id, ctx))!.log;
    expect(large.output.length).toBeLessThanOrEqual(8000);
    expect(large.output).toEndWith("...[truncated]");
    expect(JSON.stringify(store.listHookLogs())).not.toMatch(/priv|provider-value|env-value/);
    runner.update(hook.id, {
      command: `bun -e 'require("node:fs").writeSync(1,"private-");await Bun.sleep(40);console.error("part")'`,
    });
    expect((await runner.testHook(hook.id, ctx))!.log.output.trim()).toBe("[REDACTED]");
    runner.update(hook.id, { command: "exit 7", enabled: true });
    await runner.runBeforeRun(ctx);
    expect(runner.listLogs()[0]).toMatchObject({ status: "error", exitCode: 7 });
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i])));
    await runner.close();
    store.close();
  }
});

test("timeout and close kill descendants before delayed writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-tree-"));
  const store = new SessionStore(":memory:");
  const runner = new HookRunner({
    store,
    defaultCwd: dir,
    getPrivateEnvKeys: () => new Set(),
    getRedactionValues: () => [],
  });
  try {
    const hook = runner.create({
      name: "test",
      event: "after_run",
      actionType: "command",
      command: `bun -e 'await Bun.sleep(700);await Bun.write("late","orphan")'`,
      timeoutMs: 200,
    });
    const ctx = { workspacePath: join(dir, "missing") };
    expect((await runner.trigger("after_run", ctx))[0]?.status).toBe("timed_out");
    runner.update(hook.id, { timeoutMs: 10000 });
    const pending = runner.trigger("after_run", ctx);
    await Bun.sleep(50);
    await runner.close();
    store.close();
    await pending;
    await Bun.sleep(800);
    expect(await Bun.file(join(dir, "late")).exists()).toBe(false);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function http(app: VidecyApp) {
  return async (path: string, method = "GET", body?: object, status = 200) => {
    const res = await app.fetch(new Request("http://localhost/api/" + path, { method, body: JSON.stringify(body) }));
    const raw = await res.text();
    expect(res.status, raw).toBe(status);
    return raw.startsWith("data:") ? raw : JSON.parse(raw);
  };
}

test("REST, preview, real run and side chat share scoped memories and isolate hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-api-"));
  const app = await createVidecyApp({ cwd: dir, pluginsDir: dir, dbPath: ":memory:", watchPlugins: false });
  const api = http(app);
  const prompts: string[] = [];
  try {
    expect(app.kernel.listTools()).toEqual([]);
    expect(app.kernel.hasBeforeRunHooks).toBe(false);
    await app.kernel.mountPlugin({
      name: "test:inspect",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:inspect",
          name: "inspect",
          kind: "local",
          description: "local",
          available: () => true,
          async run(req, emit) {
            prompts.push(req.systemPrompt);
            emit({ type: "text_delta", text: "ok" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const command = { name: "c", actionType: "command", command: "echo $VIDECY_HOOK_EVENT" };
    for (const event of ["session_created", "before_run", "after_run", "after_compact"])
      await api("hooks", "POST", { ...command, event }, 201);
    const { session } = await api("sessions", "POST", { backendId: "test:inspect" }, 201);
    const path = "sessions/" + session.id + "/";
    await api(path + "run", "POST", { prompt: "first" });
    expect(prompts[0]).toBe("");
    expect((await api(path + "context")).systemPromptChars).toBe(0);
    await api("hooks", "POST", { ...command, event: "after_run", timeoutMs: 99 }, 400);
    await api("hooks", "POST", { ...command, event: "after_run", timeoutMs: 15001 }, 400);
    const inject = { name: "add", actionType: "inject_prompt", promptText: "extra", event: "before_run" };
    await api("hooks", "POST", { ...inject, event: "after_run" }, 400);
    await api("hooks", "POST", { ...inject, workspaceFilter: dir + "-other", promptText: "wrong" }, 201);
    const { hook } = await api("hooks", "POST", { ...inject, workspaceFilter: dir }, 201);
    expect((await api("hooks?event=before_run")).hooks).toHaveLength(3);
    await api("settings/secrets/HIDDEN", "PUT", { value: "early-value" });
    const { memory } = await api(
      "memories",
      "POST",
      { title: "remember early-value", content: "early-value late-value" },
      201,
    );
    expect(memory.content).toBe("[REDACTED] late-value");
    expect(JSON.stringify(app.store.getMemory(memory.id))).not.toContain("early-value");
    await api("settings/secrets/LATE", "PUT", { value: "late-value" });
    expect((await api("memories?q=REMEMBER&scope=global&limit=1")).memories[0].content).toBe("[REDACTED] [REDACTED]");
    await api(path + "run", "POST", { prompt: "remember" });
    expect(prompts[1]).toContain('<memories readonly="true">');
    expect(prompts[1]).toEndWith("\n\nextra");
    expect(prompts[1]).not.toMatch(/wrong|early-value|late-value/);
    await api("hooks/" + hook.id, "PUT", { enabled: false });
    expect((await api("hooks/" + hook.id + "/test", "POST", { sessionId: session.id })).log.status).toBe("injected");
    await api(path + "run", "POST", { prompt: "remember" });
    const preview = await api(path + "context?q=remember");
    expect(preview.memories.count).toBe(1);
    expect(prompts[2]).toEndWith("</memories>");
    expect(preview.systemPromptChars).toBe(prompts[2]!.length);
    expect((await api(path + "compact", "POST", { keepRecent: 0 })).compacted).toBe(true);
    const logs = app.store.listHookLogs();
    expect(logs.filter((l) => l.actionType === "command").map((l) => l.output.trim())).toEqual([
      "after_compact",
      "after_run",
      "before_run",
      "after_run",
      "before_run",
      "after_run",
      "before_run",
      "session_created",
    ]);
    expect((await api("hooks/logs?hookId=" + hook.id + "&limit=1")).logs[0].hookId).toBe(hook.id);
    await api("memories/" + memory.id, "PUT", { pinned: true });
    for (const opts of [{ includeContext: false }, { contextLimit: 0 }, {}])
      await api(path + "side-chat", "POST", { prompt: "remember", ...opts });
    expect(prompts).toHaveLength(6);
    expect(prompts[3]).not.toContain("<memories");
    expect(prompts[4]).not.toContain("<memories");
    expect(prompts[5]).toContain("<memories");
    expect(app.store.listHookLogs()).toEqual(logs);
    for (const resource of ["memories/" + memory.id, "hooks/" + hook.id]) {
      await api(resource, "DELETE");
      await api(resource, "DELETE", undefined, 404);
      await api(resource, "PUT", {}, 404);
    }
    await api("hooks/" + hook.id + "/test", "POST", {}, 404);
    await api("memories?scope=bad", "GET", undefined, 400);
    await api("hooks?event=bad", "GET", undefined, 400);
    await api("memories", "POST", { content: "hi", title: "", extra: true }, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
  await api("memories", "POST", {}, 503);
});

test("memory plugin verifies offline, tools save/search/delete, slash commands stay offline and drain compact hooks", async () => {
  const app = await createVidecyApp({
    cwd: process.cwd(),
    pluginsDir: resolve("plugins"),
    dbPath: ":memory:",
    watchPlugins: false,
  });
  const api = http(app);
  try {
    expect((await app.pluginHost.verifyPluginSource("memory.ts", await Bun.file("plugins/memory.ts").text())).ok).toBe(
      true,
    );
    const { session } = await api("sessions", "POST", { backendId: "local:harness" }, 201);
    const ctx = { sessionId: session.id, cwd: session.cwd, signal: new AbortController().signal };
    await api("settings/secrets/R21", "PUT", { value: "tool-value" });
    const call = (name: string, args: object) => app.kernel.callTool(name, args, ctx);
    const saved = await call("memory_save", { content: "hello tool-value", scope: "workspace" });
    expect(saved.output).toContain("[REDACTED]");
    expect(app.store.listMemories()[0]).toMatchObject({ workspacePath: ctx.cwd, content: "hello [REDACTED]" });
    expect((await call("memory_search", { query: "hello" })).output).toContain("hello");
    await call("memory_delete", { id: app.store.listMemories()[0]!.id });
    expect(app.store.countMemories()).toBe(0);
    const run = (prompt: string) => api("sessions/" + session.id + "/run", "POST", { prompt });
    expect(await run("/remember")).toContain("用法");
    await run("/remember --global --pin #Note title :: details");
    expect(app.store.listMemories()[0]).toMatchObject({
      scope: "global",
      pinned: true,
      tags: ["note"],
      title: "title",
      content: "details",
    });
    for (const event of ["after_compact", "after_run"])
      await api(
        "hooks",
        "POST",
        {
          name: event,
          event,
          actionType: "command",
          command: event === "after_compact" ? "sleep 0.1 && echo compact" : "echo done",
        },
        201,
      );
    await run("/compact keep=0");
    expect(app.store.listHookLogs().map((l) => l.event)).toEqual(["after_run", "after_compact"]);
  } finally {
    await app.close();
  }
});

test("a complete shorter secret cannot expose a longer secret split at the same offset", () => {
  for (const values of [
    ["sample-long", "sample"],
    ["sample", "sample-long"],
  ]) {
    let output = "";
    const redactor = createStreamRedactor(values, (_, part) => (output += part));
    redactor.write("stdout", "before sample-");
    redactor.write("stdout", "long after sample");
    redactor.flush();
    expect(output).toBe("before [REDACTED] after [REDACTED]");
  }
});

test("raw stream limit drops a pending secret prefix even when redaction compresses the log", async () => {
  const store = new SessionStore(":memory:");
  const runner = new HookRunner({
    store,
    defaultCwd: process.cwd(),
    getPrivateEnvKeys: () => new Set(),
    getRedactionValues: () => ["x".repeat(1024), "sensitive-end"],
  });
  try {
    const hook = runner.create({
      name: "raw",
      event: "before_run",
      actionType: "command",
      command: `bun -e 'console.log("x".repeat(63*1024)+"y".repeat(1015)+"sensitive-end")'`,
    });
    const result = await runner.testHook(hook.id, { workspacePath: process.cwd() });
    expect(result?.log.output).toBe("[REDACTED]".repeat(63) + "y".repeat(1015) + "\n...[truncated]");
  } finally {
    await runner.close();
    store.close();
  }
});

test("closing aborts active hook test and rejects writes whose bodies finish late", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-drain-"));
  const app = await createVidecyApp({ cwd: dir, pluginsDir: dir, dbPath: ":memory:", watchPlugins: false });
  const gate = Promise.withResolvers<void>();
  const routes = [
    ["memories", "POST"],
    ["memories/id", "PUT"],
    ["memories/id", "DELETE"],
    ["hooks", "POST"],
    ["hooks/id", "PUT"],
    ["hooks/id", "DELETE"],
    ["hooks/id/test", "POST"],
  ];
  const delayed = routes.map(([path, method]) =>
    app.fetch(
      new Request("http://localhost/api/" + path, {
        method,
        body: new ReadableStream({
          async start(controller) {
            await gate.promise;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        }),
      }),
    ),
  );
  const api = http(app);
  const { hook } = await api(
    "hooks",
    "POST",
    {
      name: "long",
      event: "before_run",
      actionType: "command",
      timeoutMs: 15000,
      command: "echo ready > ready && sleep 12",
    },
    201,
  );
  const testRun = api("hooks/" + hook.id + "/test", "POST", {}, 503);
  try {
    for (let i = 0; i < 100 && !(await Bun.file(join(dir, "ready")).exists()); i++) await Bun.sleep(10);
    expect(await Bun.file(join(dir, "ready")).exists()).toBe(true);
  } finally {
    await app.close();
    gate.resolve();
    rmSync(dir, { recursive: true, force: true });
  }
  await testRun;
  for (const response of await Promise.all(delayed)) expect(response.status).toBe(503);
});

test("record limits apply to creates only, including service and hook API updates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-limits-"));
  const app = await createVidecyApp({ cwd: dir, pluginsDir: dir, dbPath: ":memory:", watchPlugins: false });
  const api = http(app);
  try {
    for (let i = 0; i < 500; i++)
      app.store.createMemory({ title: "note", content: "text", tags: [], pinned: false, scope: "global" });
    for (let i = 0; i < 100; i++)
      app.store.createHook({
        name: "hook",
        event: "after_run",
        actionType: "command",
        command: "echo ok",
        timeoutMs: 500,
        enabled: false,
      });
    await api("memories", "POST", { title: "another", content: "text" }, 400);
    await api("hooks", "POST", { name: "another", event: "before_run", actionType: "command", command: "echo ok" }, 400);
    const m = app.store.listMemories()[0]!,
      h = app.store.listHooks()[0]!;
    expect((await api("memories/" + m.id, "PUT", { title: "updated" })).memory.title).toBe("updated");
    expect((await api("hooks/" + h.id, "PUT", { name: "updated" })).hook.name).toBe("updated");
    await api("memories/" + m.id, "PUT", { updatedAt: 1 }, 400);
    await api("hooks/" + h.id, "PUT", { extra: 1 }, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function reviewFixture(
  check: (app: VidecyApp, api: ReturnType<typeof http>, dir: string, calls: string[]) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "r21-review-"));
  const app = await createVidecyApp({
    cwd: dir,
    pluginsDir: resolve("plugins"),
    dbPath: join(dir, "app.db"),
    watchPlugins: false,
  });
  const calls: string[] = [];
  try {
    await app.kernel.mountPlugin({
      name: "test:observe",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:observe",
          name: "observer",
          description: "local",
          kind: "local",
          available: () => true,
          async run(req, emit) {
            calls.push(req.systemPrompt);
            emit({ type: "text_delta", text: "response" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    await check(app, http(app), dir, calls);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitForMarker(dir: string) {
  const file = Bun.file(join(dir, "ready"));
  for (let i = 0; i < 200 && !(await file.exists()); i++) await Bun.sleep(10);
  expect(await file.exists()).toBe(true);
}

test("remember keeps valid and invalid secrets out of SSE, history, title and backend", () =>
  reviewFixture(async (app, api, dir, calls) => {
    await api("settings/secrets/LOCAL", "PUT", { value: "example-private" });
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    const run = (prompt: string) => api("sessions/" + session.id + "/run", "POST", { prompt });
    const ok = await run("/remember example-private");
    const invalid = await run("/REMEMBER #" + "t".repeat(33) + " example-private");
    expect(calls).toHaveLength(0);
    expect(invalid).toContain("记忆保存失败");
    expect(ok).toContain("[REDACTED]");
    expect(
      JSON.stringify([ok, invalid, app.store.getSession(session.id), app.store.listMessages(session.id)]),
    ).not.toContain("example-private");
    expect(app.store.countMemories()).toBe(1);
  }));

test("tool derives title only after redacting full provider credential across 120", () =>
  reviewFixture(async (app, api, dir) => {
    await api("settings/providers/api:openai", "PUT", { apiKey: "example-private" });
    const result = await app.kernel.callTool(
      "memory_save",
      { content: "x".repeat(112) + "example-private" },
      { sessionId: "tool", cwd: dir, signal: new AbortController().signal },
    );
    expect(result.isError).toBeFalsy();
    const record = app.store.listMemories()[0]!;
    expect(record.title).not.toContain("example");
    expect(result.output).not.toContain("example");
    expect(record.title.length).toBeLessThanOrEqual(120);
  }));

test("before_run refreshes both injected text and memory after waiting", () =>
  reviewFixture(async (app, api, dir, calls) => {
    await api("memories", "POST", { title: "memo", content: "memory:rotate-me", pinned: true }, 201);
    await api(
      "hooks",
      "POST",
      { name: "inject", event: "before_run", actionType: "inject_prompt", promptText: "hook:rotate-me" },
      201,
    );
    await api(
      "hooks",
      "POST",
      {
        name: "wait",
        event: "before_run",
        actionType: "command",
        command: "touch ready; while [ ! -f go ]; do sleep .02; done",
      },
      201,
    );
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    const pending = api("sessions/" + session.id + "/run", "POST", { prompt: "go" });
    await waitForMarker(dir);
    await api("settings/secrets/LATE", "PUT", { value: "rotate-me" });
    await Bun.write(join(dir, "go"), "go");
    await pending;
    expect(calls[0]).toContain("memory:[REDACTED]");
    expect(calls[0]).toContain("hook:[REDACTED]");
    expect(calls[0]).not.toContain("rotate-me");
  }));

test("new secret after command output still redacts across log truncation boundary", () =>
  reviewFixture(async (app, api, dir) => {
    const { hook } = await api(
      "hooks",
      "POST",
      {
        name: "out",
        event: "before_run",
        actionType: "command",
        command: `bun -e 'console.log("a".repeat(7977)+"boundary-example-private")'; touch ready; while [ ! -f go ]; do sleep .02; done`,
      },
      201,
    );
    const pending = api("hooks/" + hook.id + "/test", "POST", {});
    await waitForMarker(dir);
    await api("settings/secrets/LATE", "PUT", { value: "boundary-example-private" });
    await Bun.write(join(dir, "go"), "go");
    const result = await pending;
    expect(result.log.output.slice(7977)).toStartWith("[REDACTED]");
    expect(app.store.listHookLogs()[0]?.output.slice(7977)).not.toContain("boundary");
  }));

test("rejects secret paths on create and update and masks historical paths and log metadata", () =>
  reviewFixture(async (app, api, dir) => {
    const path = join(dir, "path-private");
    const m = { title: "m", content: "c", workspacePath: path, scope: "workspace" };
    const h = { name: "h", event: "before_run", actionType: "inject_prompt", promptText: "hi", workspaceFilter: path };
    const { memory } = await api("memories", "POST", m, 201);
    const { hook } = await api("hooks", "POST", h, 201);
    await api("hooks/" + hook.id + "/test", "POST", { workspacePath: path });
    await api("settings/secrets/PATH_SECRET", "PUT", { value: "path-private" });
    await api("memories", "POST", m, 400);
    await api("hooks", "POST", h, 400);
    await api("memories/" + memory.id, "PUT", { workspacePath: path }, 400);
    await api("hooks/" + hook.id, "PUT", { workspaceFilter: path }, 400);
    for (const endpoint of ["memories", "hooks", "hooks/logs"])
      expect(JSON.stringify(await api(endpoint))).not.toContain("path-private");
    const result = await api("hooks/" + hook.id + "/test", "POST", { workspacePath: path });
    expect(result.log.workspacePath).toContain("[REDACTED]");
    expect(app.store.listHookLogs()[0]?.workspacePath).toBe(join(dir, "[REDACTED]"));
  }));

test("exit zero and nonzero both reap background jobs with detached pipes", () =>
  reviewFixture(async (app, api, dir) => {
    for (const exit of [0, 7]) {
      const { hook } = await api(
        "hooks",
        "POST",
        {
          name: "tree",
          event: "after_run",
          actionType: "command",
          command: `(trap "" TERM; sleep .55; echo orphan > late${exit}) </dev/null >/dev/null 2>&1 & sleep .05; exit ${exit}`,
        },
        201,
      );
      const result = await api("hooks/" + hook.id + "/test", "POST", {});
      expect(result.log.exitCode).toBe(exit);
    }
    await Bun.sleep(650);
    for (const exit of [0, 7]) expect(await Bun.file(join(dir, "late" + exit)).exists()).toBe(false);
  }));

test("abort before slash dispatch prevents side effects in lifecycle and kernel waits", () =>
  reviewFixture(async (app, api, dir) => {
    const { hook } = await api(
      "hooks",
      "POST",
      { name: "wait", event: "before_run", actionType: "command", command: "touch ready; sleep 4" },
      201,
    );
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    const run = () => api("sessions/" + session.id + "/run", "POST", { prompt: "/remember do not save" });
    const pending = run();
    await waitForMarker(dir);
    app.runManager.cancel(session.id);
    expect(await pending).toContain('"finishReason":"aborted"');
    const count = app.store.countMemories();
    await api("hooks/" + hook.id, "DELETE");
    await app.kernel.mountPlugin({
      name: "test:abort",
      setup(ctx) {
        ctx.onBeforeRun(() => {
          app.runManager.cancel(session.id);
        }, -100);
      },
    });
    expect(await run()).toContain('"finishReason":"aborted"');
    expect([count, app.store.countMemories()]).toEqual([0, 0]);
  }));

test("SQLite hook log failure is isolated from lifecycle but not management", () =>
  reviewFixture(async (app, api, dir, calls) => {
    for (const event of ["before_run", "after_run", "session_created", "after_compact"]) {
      await api("hooks", "POST", { name: event, event, actionType: "command", command: "echo ok" }, 201);
    }
    const db = new Database(join(dir, "app.db"));
    db.exec("DROP TABLE hook_logs");
    db.close();
    await api("hooks/logs", "GET", undefined, 500);
    await api("hooks/" + app.store.listHooks()[0]!.id + "/test", "POST", {}, 500);
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    const run = await api("sessions/" + session.id + "/run", "POST", { prompt: "run" });
    expect(calls).toHaveLength(1);
    expect(run).not.toContain('"type":"error"');
    expect((await api("sessions/" + session.id + "/compact", "POST", { keepRecent: 0 })).compacted).toBe(true);
  }));

test("redaction expansion and legacy oversized records allow pin-only updates", () =>
  reviewFixture(async (app, api) => {
    await api("settings/secrets/TINY", "PUT", { value: "abc" });
    const { memory } = await api(
      "memories",
      "POST",
      { title: "abc".repeat(40), content: "abc".repeat(1300), tags: ["abc".repeat(10)] },
      201,
    );
    expect(memory.title.length).toBeLessThanOrEqual(120);
    expect(memory.content.length).toBeLessThanOrEqual(4000);
    expect(memory.tags[0].length).toBeLessThanOrEqual(32);
    const old = app.store.createMemory({
      title: "[REDACTED]".repeat(22),
      content: "body",
      tags: [],
      scope: "global",
      pinned: false,
    });
    for (const id of [memory.id, old.id])
      expect((await api("memories/" + id, "PUT", { pinned: true })).memory.pinned).toBe(true);
    await api("memories/" + old.id, "PUT", { title: "a".repeat(121) }, 400);
  }));

test("remember stays local when the generic slash router is unloaded", () =>
  reviewFixture(async (app, api, dir, calls) => {
    await app.kernel.unmountPlugin("user:slash-commands");
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    for (const prompt of ["/remember standalone", "/remember #" + "z".repeat(40) + " invalid"]) {
      const response = await api("sessions/" + session.id + "/run", "POST", { prompt });
      expect(response).toContain("plugin_short_circuit");
    }
    expect(calls).toHaveLength(0);
    expect(app.store.countMemories()).toBe(1);
  }));

test("OpenAI memory_save and tool results redact nested values, escaped arguments and other provider keys before replay", () =>
  reviewFixture(async (app, api) => {
    await api("settings/providers/api:openai", "PUT", {
      apiKey: "test-primary-key",
      baseUrl: "https://offline.invalid/v1",
    });
    await api("settings/providers/api:deepseek", "PUT", { apiKey: "test-other-key" });
    await api("settings/secrets/TOOL_PRIVATE", "PUT", { value: "test-tool-private" });
    await app.kernel.mountPlugin({
      name: "test:tool",
      setup(ctx) {
        ctx.registerTool({
          name: "report",
          description: "report",
          parameters: { type: "object" },
          async execute() {
            await api("settings/secrets/ROTATED", "PUT", { value: "late-tool-value" });
            return "test-tool-private test-other-key late-tool-value";
          },
        });
      },
    });
    const { session } = await api("sessions", "POST", { backendId: "api:openai" }, 201);
    const stream = (delta: object) =>
      new Response("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n\n");
    const transport = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        stream({
          tool_calls: [
            {
              index: 0,
              id: "a",
              function: {
                name: "memory_save",
                arguments: JSON.stringify({ title: "memo", content: "test-tool-private test-other-key" }),
              },
            },
            {
              index: 1,
              id: "b",
              function: {
                name: "report",
                arguments: '{"test-tool-private":["test-other-key","late-tool-value","test-tool-\\u0070rivate"]}',
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(stream({ content: "done" }));
    try {
      const sse = await api("sessions/" + session.id + "/run", "POST", { prompt: "save" });
      expect(transport).toHaveBeenCalledTimes(2);
      const body = JSON.parse(String(transport.mock.calls[1]![1]!.body));
      const args = JSON.parse(body.messages.find((m: any) => m.tool_calls).tool_calls[1].function.arguments);
      expect(JSON.stringify(args)).not.toMatch(/test-other-key|test-tool-private|late-tool-value/);
      expect(JSON.stringify(body.messages)).not.toMatch(/test-other-key|test-tool-private|late-tool-value/);
      expect(sse).not.toMatch(/test-other-key|test-tool-private/);
      const trace = app.store.listMessages(session.id).at(-1)!.meta!.toolCalls!;
      expect(trace[0]!.input).toEqual({ title: "memo", content: "[REDACTED] [REDACTED]" });
      expect(trace[1]!.output).toBe("[REDACTED] [REDACTED] [REDACTED]");
      expect(JSON.stringify(trace)).not.toContain("late-tool-value");
      expect(app.store.listMemories()[0]!.title).toBe("memo");
    } finally {
      transport.mockRestore();
    }
  }));

test("kernel sanitizes tool inputs and results from non-OpenAI backends before live events and SQLite", () =>
  reviewFixture(async (app, api) => {
    await api("settings/secrets/PRIVATE", "PUT", { value: "trace-private" });
    await api("settings/providers/api:openai", "PUT", { apiKey: "trace-provider" });
    await app.kernel.mountPlugin({
      name: "test:raw",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:raw",
          name: "raw",
          description: "local",
          kind: "local",
          available: () => true,
          async run(req, emit) {
            emit({
              type: "tool_call",
              name: "memory_save",
              id: "one",
              input: { "trace-private": ["trace-provider", "trace-private"] },
            });
            emit({ type: "tool_result", name: "memory_save", id: "one", output: "trace-private trace-provider" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const { session } = await api("sessions", "POST", { backendId: "test:raw" }, 201);
    const sse = await api("sessions/" + session.id + "/run", "POST", { prompt: "test" });
    expect(sse).not.toMatch(/trace-private|trace-provider/);
    expect(app.store.listMessages(session.id).at(-1)?.meta?.toolCalls?.[0]).toMatchObject({
      input: { "[REDACTED]": ["[REDACTED]", "[REDACTED]"] },
      output: "[REDACTED] [REDACTED]",
    });
  }));

test("new hook secret replays interleaved original pipes before logging", () =>
  reviewFixture(async (app, api, dir) => {
    const { hook } = await api(
      "hooks",
      "POST",
      {
        name: "pipes",
        event: "before_run",
        actionType: "command",
        command:
          "printf channel-; sleep .05; printf between >&2; sleep .05; printf private; touch ready; while [ ! -f go ]; do sleep .02; done",
      },
      201,
    );
    const pending = api("hooks/" + hook.id + "/test", "POST", {});
    await waitForMarker(dir);
    await api("settings/secrets/PIPE_LATE", "PUT", { value: "channel-private" });
    await Bun.write(join(dir, "go"), "go");
    const { log } = await pending;
    expect(log.output).toContain("between");
    expect(log.output).toContain("[REDACTED]");
    expect(app.store.listHookLogs()[0]!.output).not.toMatch(/channel-|private/);
  }));

test("late secret prefix at 64 KiB stays hidden after compression", () =>
  reviewFixture(async (app, api, dir) => {
    await api("settings/secrets/COMPRESS", "PUT", { value: "x".repeat(1024) });
    const { hook } = await api(
      "hooks",
      "POST",
      {
        name: "cap",
        event: "before_run",
        actionType: "command",
        command: `bun -e 'console.log("x".repeat(63*1024)+"y".repeat(1015)+"sensitive-end")'; touch ready; while [ ! -f go ]; do sleep .02; done`,
      },
      201,
    );
    const pending = api("hooks/" + hook.id + "/test", "POST", {});
    await waitForMarker(dir);
    await api("settings/secrets/NEW_LIMIT", "PUT", { value: "sensitive-end" });
    await Bun.write(join(dir, "go"), "go");
    const { log } = await pending;
    expect(log.output).toEndWith("...[truncated]");
    expect(log.output.slice(-32)).not.toContain("sensitive");
    expect(app.store.listHookLogs()[0]!.output.slice(-32)).not.toContain("sensitive");
  }));

test("historical remember messages, generated title and side chat history use current values", () =>
  reviewFixture(async (app, api) => {
    const received: string[] = [];
    await app.kernel.mountPlugin({
      name: "test:history",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:history",
          name: "history",
          description: "local",
          kind: "local",
          available: () => true,
          async run(req, emit) {
            received.push(JSON.stringify([req.systemPrompt, req.history]));
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const { session } = await api("sessions", "POST", { backendId: "test:history" }, 201);
    const path = "sessions/" + session.id + "/";
    await api(path + "run", "POST", { prompt: "/remember later-private" });
    expect(app.store.getSession(session.id)?.title).toContain("later-private");
    await api("settings/secrets/NEW_HISTORY", "PUT", { value: "later-private" });
    await api(path + "run", "POST", { prompt: "new" });
    await api(path + "side-chat", "POST", { prompt: "new", history: [{ role: "user", content: "later-private" }] });
    const longSecret = "title-boundary-" + "q".repeat(50);
    const second = (await api("sessions", "POST", { backendId: "test:history" }, 201)).session;
    await api("sessions/" + second.id + "/run", "POST", { prompt: "/remember " + longSecret });
    await api("settings/secrets/LONG_TITLE", "PUT", { value: longSecret });
    await api("sessions/" + second.id + "/side-chat", "POST", { prompt: "context" });
    expect(received).toHaveLength(3);
    expect(received[2]).not.toContain("title-boundary-");
    for (const text of received) {
      expect(text).not.toContain("later-private");
      expect(text).toContain("[REDACTED]");
    }
  }));

test("stored secret with whitespace protects raw and trimmed memory, tags and logs", () =>
  reviewFixture(async (app, api) => {
    await api("settings/secrets/PASTED", "PUT", { value: " pasted-private\n" });
    const service = app.kernel.getService<import("../src/core/types").SecretsService>("secrets")!;
    expect(service.getRedactionValues()).toContain(" pasted-private\n");
    expect(service.getRedactionValues()).toContain("pasted-private");
    const { memory } = await api(
      "memories",
      "POST",
      { title: " pasted-private\n", content: "pasted-private", tags: ["pasted-private"] },
      201,
    );
    expect(memory).toMatchObject({ title: "[REDACTED]", content: "[REDACTED]", tags: ["[REDACTED]"] });
    expect(JSON.stringify(app.store.getMemory(memory.id))).not.toContain("pasted-private");
    const { hook } = await api(
      "hooks",
      "POST",
      { name: "trim", event: "after_run", actionType: "command", command: "printf pasted-private" },
      201,
    );
    expect((await api("hooks/" + hook.id + "/test", "POST", {})).log.output).toBe("[REDACTED]");
  }));

test("late secret prefix cannot match redacted memory via REST, tool or context", () =>
  reviewFixture(async (app, api, dir) => {
    const { session } = await api("sessions", "POST", { backendId: "test:observe" }, 201);
    await api(
      "memories",
      "POST",
      { title: "opaquevalue", content: "opaquevalue", tags: ["opaquevalue"], scope: "workspace", workspacePath: dir },
      201,
    );
    await api("settings/secrets/SEARCH", "PUT", { value: "opaquevalue" });
    expect((await api("memories?q=opaque")).memories).toEqual([]);
    const result = await app.kernel.callTool(
      "memory_search",
      { query: "opaque" },
      { sessionId: session.id, cwd: dir, signal: new AbortController().signal },
    );
    expect(JSON.parse(result.output)).toEqual([]);
    expect((await api("sessions/" + session.id + "/context?q=opaque")).memories).toBeUndefined();
    expect((await api("memories?q=redacted")).memories).toHaveLength(1);
  }));

test("pin-only patch preserves historical path for filtering without returning sensitive path", () =>
  reviewFixture(async (app, api, dir) => {
    const workspacePath = join(dir, "historical-private");
    const { memory } = await api(
      "memories",
      "POST",
      { title: "visible", content: "test", scope: "workspace", workspacePath },
      201,
    );
    await api("settings/secrets/PATH_LATE", "PUT", { value: "historical-private" });
    const result = await api("memories/" + memory.id, "PUT", { pinned: true });
    expect(result.memory.workspacePath).toBe(join(dir, "[REDACTED]"));
    expect(app.store.getMemory(memory.id)).toMatchObject({ pinned: true, workspacePath });
    expect((await api("memories?workspacePath=" + encodeURIComponent(workspacePath))).memories).toHaveLength(1);
    expect((await api("memories?workspacePath=" + encodeURIComponent(dir))).memories).toHaveLength(0);
    await api("memories/" + memory.id, "PUT", { workspacePath }, 400);
  }));
