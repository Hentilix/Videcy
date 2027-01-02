import { createVidecyApp } from "../src/server/app";
import type { LeadService, RunRequest } from "../src/core/types";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/core/store";
import { buildSessionContext, resolveSessionSystemPrompt } from "../src/core/context";

test("migrates legacy sessions, preserves workers and unlinks deleted board sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-r22-"));
  try {
    const path = join(dir, "old.db");
    const db = new Database(path);
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,backend_id TEXT,model TEXT,cwd TEXT,created_at INTEGER,updated_at INTEGER);
      INSERT INTO sessions VALUES('s','old','test',NULL,'/',1,1)`);
    db.close();
    const store = new SessionStore(path);
    expect(store.getSession("s")?.isolated).toBeUndefined();
    const input = { parentSessionId: "s", workerRole: "review", isolated: true, backendId: "test", cwd: dir };
    const workers = [store.createSession(input), store.createSession(input)];
    expect(store.countWorkers("s")).toBe(2);
    expect(store.listSessions()).toHaveLength(3);
    const card = store.createBoardCard({
      title: "task",
      description: "d",
      workspacePath: dir,
      status: "todo",
      priority: "high",
      sessionId: workers[0].id,
    });
    store.close();
    const next = new SessionStore(path);
    next.deleteSession("s");
    expect(next.listWorkers("s")).toEqual(workers);
    expect(next.listBoardCards({ status: "todo" })).toEqual([card]);
    expect(next.updateBoardCard(card.id, { ...card, status: "review" })?.status).toBe("review");
    next.deleteSession(workers[0].id);
    expect(next.getBoardCard(card.id)?.sessionId).toBeNull();
    expect(next.deleteBoardCard(card.id)).toBe(true);
    expect(next.countBoardCards()).toBe(0);
    next.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isolated context ignores even explicitly supplied pinned memories", () => {
  const input = {
    systemPrompt: "base",
    isolated: true,
    workspacePath: "/",
    sessionId: "s",
    backendId: "test",
    messages: [],
    hasBeforeRunHooks: false,
    memories: (["global", "workspace"] as const).map((scope) => ({
      id: scope,
      title: scope,
      scope,
      content: "private",
      pinned: true,
      tags: [],
      workspacePath: "/",
      createdAt: 1,
      updatedAt: 1,
    })),
  };
  expect(resolveSessionSystemPrompt(input)).toEqual({ systemPrompt: "base", block: "", items: [] });
  expect(buildSessionContext(input)).toEqual(buildSessionContext({ ...input, memories: [] }));
  expect(buildSessionContext({ ...input, isolated: false }).memories?.count).toBe(2);
});

function makeAlphaTempDir(prefix = "videcy-lead-") {
  const chars = "abcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i < 32; i++) {
    let suffix = "";
    for (let j = 0; j < 10; j++) suffix += chars[Math.floor(Math.random() * chars.length)];
    if (suffix.includes("title")) continue;
    const dir = join(tmpdir(), prefix + suffix);
    try {
      mkdirSync(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("failed to create digit-free temp directory");
}

async function fixture(cwd = process.cwd()) {
  const app = await createVidecyApp({ cwd, pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false });
  const requests: RunRequest[] = [];
  const backendId = "test:r22";
  await app.kernel.mountPlugin({
    name: "test:r22",
    setup(ctx) {
      ctx.registerBackend({
        id: backendId,
        name: "offline",
        kind: "local",
        description: "offline",
        available: () => true,
        async run(req, emit) {
          requests.push(req);
          if (req.prompt === "split output") {
            emit({ type: "status", message: "hidden-value" });
            emit({ type: "text_delta", text: "hidden-" });
            emit({ type: "text_delta", text: "value" });
            emit({ type: "done", finishReason: "stop" });
            return;
          }
          if (req.prompt === "error only") throw new Error("failure hidden-value");
          emit({ type: "status", message: req.prompt });
          if (req.prompt.startsWith("hold") && !req.signal.aborted) {
            await new Promise<void>((done) => req.signal.addEventListener("abort", () => done(), { once: true }));
          }
          if (!req.signal.aborted) emit({ type: "text_delta", text: "reply " + req.prompt });
          emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
        },
      });
    },
  });
  const parent = app.store.createSession({ backendId, cwd });
  const path = "sessions/" + parent.id;
  async function api(route: string, method = "GET", body?: unknown, status = 200) {
    const res = await app.fetch(new Request("http://localhost/api/" + route, { method, body: JSON.stringify(body) }));
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text.startsWith("data:") ? text : JSON.parse(text);
  }
  const tool = (sessionId: string, name: string, args: object) =>
    app.kernel.callTool(name, args, { sessionId, cwd, signal: new AbortController().signal });
  return { app, api, requests, parent, path, backendId, tool };
}

async function until(check: () => boolean) {
  const end = Date.now() + 2000;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("lead plugin, scoped tools, offline slash routing, isolation and authorization", async () => {
  const { app, api, requests, parent, path, tool, backendId } = await fixture();
  try {
    expect(
      (await app.pluginHost.verifyPluginSource("lead-mode.ts", await Bun.file("plugins/lead-mode.ts").text())).ok,
    ).toBe(true);
    expect(app.kernel.listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining(["lead_spawn", "lead_read", "lead_status", "lead_send"]),
    );
    expect(app.kernel.listCommands().some((c) => c.name === "lead")).toBe(true);
    for (const scope of ["global", "workspace"])
      await api(
        "memories",
        "POST",
        {
          title: scope,
          scope,
          workspacePath: scope === "workspace" ? parent.cwd : undefined,
          pinned: true,
          content: "sensitive memory",
        },
        201,
      );
    await api(path + "/run", "POST", { prompt: "parent history" });
    const { worker } = await api(path + "/workers", "POST", { prompt: "blind", isolated: true }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    expect(requests[1].history).toEqual([]);
    expect(requests[1].systemPrompt).not.toContain("<memories");
    const child = "sessions/" + worker.id;
    const exported = await api(child + "/export?format=json");
    expect(exported.schemaVersion).toBe(1);
    expect(Object.keys(exported.session)).not.toContain("isolated");
    expect(Object.keys(exported.session)).not.toContain("parentSessionId");
    expect((await api(child + "/context")).memories).toBeUndefined();
    await api(child + "/side-chat", "POST", { prompt: "side" });
    expect(requests[2].systemPrompt).not.toContain("<memories");
    const spawned = await tool(parent.id, "lead_spawn", { prompt: "control", isolated: false });
    expect(spawned.isError).not.toBe(true);
    await until(() => requests.length === 4);
    expect(requests[3].systemPrompt).toContain("<memories");
    expect((await api(child + "/workers", "POST", { prompt: "x" }, 400)).error).toContain("禁止递归");
    expect((await tool(worker.id, "lead_spawn", { prompt: "x" })).output).toContain("禁止递归");
    expect((await tool(worker.id, "lead_spawn", { prompt: "x", leadSessionId: parent.id })).isError).toBe(true);
    expect(await api(child + "/run", "POST", { prompt: "/lead x" })).toContain("禁止递归");
    await api("commands/lead", "POST", { sessionId: worker.id, args: "x" }, 400);
    expect(app.store.countWorkers(worker.id)).toBe(0);
    const other = app.store.createSession({ backendId, cwd: parent.cwd });
    expect((await tool(other.id, "lead_read", { workerId: worker.id })).isError).toBe(true);
    expect((await tool(other.id, "lead_send", { workerId: worker.id, prompt: "x" })).isError).toBe(true);
    for (const name of ["lead_read", "lead_send"]) {
      expect((await tool(other.id, name, { workerId: worker.id, prompt: "x", leadSessionId: parent.id })).isError).toBe(
        true,
      );
    }
    await api("sessions/" + other.id + "/workers/" + worker.id + "/send", "POST", { prompt: "x" }, 404);
    expect((await tool(parent.id, "lead_read", { workerId: worker.id, limit: 101 })).isError).toBe(true);
    await app.pluginHost.setPluginEnabled("user:slash-commands", false);
    await api("settings/secrets/R22", "PUT", { value: "hidden-value" });
    const sse = await api(path + "/run", "POST", {
      prompt: "/lead --role QA --isolated --backend test:r22 hidden-value",
    });
    expect(sse).not.toContain("hidden-value");
    expect(JSON.stringify(app.store.listMessages(parent.id))).not.toContain("hidden-value");
    expect(app.store.listWorkers(parent.id)[2]).toMatchObject({ workerRole: "QA", isolated: true });
    expect(await api(path + "/run", "POST", { prompt: "/lead status" })).toContain("maxWorkers");
    expect(app.store.countWorkers(parent.id)).toBe(3);
    await app.pluginHost.setPluginEnabled("user:slash-commands", true);
    await app.pluginHost.setPluginEnabled("lead-mode", false);
    expect(await api(path + "/run", "POST", { prompt: "/lead x" })).toContain("Lead Mode 插件未启用");
  } finally {
    await app.close();
  }
});

test("worker validation, race-free cap, FIFO, steer, secret rotation and shutdown", async () => {
  const { app, api, requests, parent, path, tool } = await fixture();
  let closed = false;
  try {
    const url = path + "/workers";
    await api("settings/secrets/R22", "PUT", { value: "hidden-value" });
    for (const bad of [
      { prompt: " " },
      { prompt: "a\0b" },
      { prompt: "x".repeat(32001) },
      { title: "a\nb" },
      { role: "a".repeat(65) },
      { isolated: 1 },
      { backendId: "missing" },
      { model: 1 },
      { presetId: "bad" },
      { cwd: "hidden-value/.." },
      { extra: true },
    ])
      await api(url, "POST", { prompt: "x", ...bad }, 400);
    const text = "hold hidden-value late-value";
    const { worker } = await api(url, "POST", { prompt: text, title: text, role: text }, 201);
    const send = url + "/" + worker.id + "/send";
    await until(() => requests.length === 1);
    expect(JSON.stringify([app.store.getSession(worker.id), app.store.listMessages(worker.id)])).not.toContain(
      "hidden-value",
    );
    expect((await api(send, "POST", { prompt: "first hidden-value" }, 202)).run.item.prompt).toBe("first [REDACTED]");
    expect((await tool(parent.id, "lead_send", { workerId: worker.id, prompt: "second" })).output).toContain("queued");
    await api("settings/secrets/LATE", "PUT", { value: "late-value" });
    expect(JSON.stringify(await api(url))).not.toContain("late-value");
    expect((await api(url)).workers[0]).toMatchObject({ status: "running", queueLength: 2 });
    expect((await api(send, "POST", { prompt: "urgent", steer: true }, 202)).run.kind).toBe("steered");
    await until(() => !app.runManager.isRunning(worker.id));
    expect(requests.slice(1).map((r) => r.prompt)).toEqual(["urgent", "first [REDACTED]", "second"]);
    app.store.appendMessage({
      sessionId: worker.id,
      role: "assistant",
      content: text,
      meta: { nested: { [text]: text }, error: text },
    });
    for (const output of [
      JSON.stringify(await api(url)),
      (await tool(parent.id, "lead_status", {})).output,
      (await tool(parent.id, "lead_read", { workerId: worker.id, limit: 2 })).output,
    ]) {
      expect(output).not.toMatch(/hidden-value|late-value/);
      expect(output).toContain("[REDACTED]");
    }
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.fetch(
          new Request("http://localhost/api/" + url, { method: "POST", body: JSON.stringify({ prompt: "hold" }) }),
        ),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([...Array(7).fill(201), 400]);
    expect(app.store.countWorkers(parent.id)).toBe(8);
    expect((await api(url)).canSpawn).toBe(false);
    await until(() => requests.length === 11);
    await api(url + "/" + requests[4].sessionId + "/send", "POST", { prompt: "discard" }, 202);
    const lead = app.kernel.getService<LeadService>("lead")!;
    const closing = app.close();
    closed = true;
    expect(() => lead.spawnWorker(parent.id, { prompt: "x" })).toThrow("closing");
    await api(url, "GET", undefined, 503);
    await closing;
    expect(requests.slice(4).every((r) => r.signal.aborted)).toBe(true);
    expect(requests).toHaveLength(11);
    expect(app.runManager.listRuns()).toEqual([]);
  } finally {
    if (!closed) await app.close();
  }
});

test("board CRUD, filtering, redaction, dispatch both ways, conflicts and rollback", async () => {
  const { app, api, parent, backendId, requests } = await fixture();
  try {
    const url = "board/cards";
    await api("settings/secrets/R22", "PUT", { value: "hidden-value" });
    for (const bad of [
      { title: "" },
      { title: "a\nb" },
      { status: "x" },
      { description: "a".repeat(8001) },
      { priority: "x" },
      { workspacePath: "hidden-value/.." },
      { sessionId: "missing" },
      { extra: 1 },
    ])
      await api(url, "POST", { title: "a", ...bad }, 400);
    const text = "hidden-value late-value";
    const { card } = await api(url, "POST", { title: text, description: text }, 201);
    const path = url + "/" + card.id;
    expect(card).toMatchObject({ status: "todo", priority: "medium", sessionId: null });
    expect(JSON.stringify(app.store.getBoardCard(card.id))).not.toContain("hidden-value");
    await api("settings/secrets/LATE", "PUT", { value: "late-value" });
    expect(JSON.stringify(await api(url))).not.toContain("late-value");
    await api(url + "?status=nope", "GET", undefined, 400);
    expect((await api(url + "?status=todo&workspacePath=.")).cards).toHaveLength(1);
    expect((await api(url + "?workspacePath=/")).cards).toHaveLength(0);
    await api(path, "PUT", { extra: true }, 400);
    await api(path, "PUT", { status: "review", priority: "high" });
    expect((await api(url + "?status=todo")).cards).toHaveLength(0);
    const dispatch = path + "/dispatch";
    await api(dispatch, "POST", { other: true }, 400);
    const standalone = await api(dispatch, "POST", { backendId }, 201);
    expect(standalone.card).toMatchObject({ status: "in_progress", sessionId: standalone.session.id });
    expect(standalone.session.parentSessionId).toBeUndefined();
    await until(() => !app.runManager.isRunning(standalone.session.id));
    expect(requests[0].prompt).toBe("# [REDACTED] [REDACTED]\n\n[REDACTED] [REDACTED]");
    const { session } = await api(dispatch, "POST", { leadSessionId: parent.id, prompt: "hold", isolated: true }, 201);
    expect(session).toMatchObject({ parentSessionId: parent.id, workerRole: "board", isolated: true });
    await api(dispatch, "POST", { backendId }, 409);
    app.runManager.cancel(session.id);
    await until(() => !app.runManager.isRunning(session.id));
    await api(dispatch, "POST", { leadSessionId: session.id }, 400);
    await api("sessions/" + session.id, "DELETE");
    expect((await api(url)).cards[0].sessionId).toBeNull();
    await app.runManager.close();
    await api(dispatch, "POST", { backendId }, 409);
    await api(dispatch, "POST", { leadSessionId: parent.id }, 409);
    expect(app.store.listSessions()).toHaveLength(2);
    await api(path, "DELETE");
    await api(path, "DELETE", undefined, 404);
    expect((await api(url)).cards).toEqual([]);
  } finally {
    await app.close();
  }
});

test("worker failure without output remains visible, bounded reading and board capacity", async () => {
  const { app, api, path, parent, tool } = await fixture();
  try {
    await api("settings/secrets/R22", "PUT", { value: "hidden-value" });
    await api("sessions/%zz/workers", "GET", undefined, 400);
    await api("board/cards/%zz", "DELETE", undefined, 400);
    const { worker } = await api(path + "/workers", "POST", { prompt: "error only" }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    const summary = (await api(path + "/workers")).workers[0];
    expect(summary).toMatchObject({ status: "error", lastError: "failure [REDACTED]" });
    const read = JSON.parse((await tool(parent.id, "lead_read", { workerId: worker.id, limit: 1 })).output);
    expect(read.messages).toHaveLength(1);
    expect(read.status).toBe("error");
    for (let n = 0; n < 499; n++)
      app.store.createBoardCard({
        title: "card",
        description: "",
        priority: "low",
        status: "todo",
        workspacePath: parent.cwd,
        sessionId: null,
      });
    await api("board/cards", "POST", { title: "500" }, 201);
    await api("board/cards", "POST", { title: "501" }, 400);
    expect(app.store.countBoardCards()).toBe(500);
  } finally {
    await app.close();
  }
});

test("short secrets cannot change API field names, IDs or numeric counts", async () => {
  const dir = makeAlphaTempDir();
  const { app, api, path, parent } = await fixture(dir);
  try {
    await api("settings/secrets/R22", "PUT", { value: "title" });
    const { worker } = await api(path + "/workers", "POST", { prompt: "my title", title: "title" }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    await api("settings/secrets/NUM", "PUT", { value: "2" });
    const { workers } = await api(path + "/workers");
    expect(workers[0].session.title).toBe("[REDACTED]");
    expect(workers[0].session.id).toBe(app.store.listWorkers(parent.id)[0].id);
    expect(workers[0].messageCount).toBe(2);
    const { card } = await api("board/cards", "POST", { title: "title" }, 201);
    expect(card.title).toBe("[REDACTED]");
    expect(card.id).toBe(app.store.listBoardCards()[0].id);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redacts split worker SSE output and queued /lead arguments before persistence", async () => {
  const { app, api, parent, path, requests } = await fixture();
  try {
    await api("settings/secrets/R22", "PUT", { value: "hidden-value" });
    const { worker } = await api(path + "/workers", "POST", { prompt: "first" }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    const sse = await api("sessions/" + worker.id + "/run", "POST", { prompt: "split output" });
    expect(sse).not.toMatch(/hidden-|hidden-value/);
    expect(app.store.listMessages(worker.id).at(-1)?.content).toBe("[REDACTED]");
    const started = app.runManager.submit({ sessionId: parent.id, prompt: "hold" });
    if (started.kind !== "stream") throw new Error("expected active Lead");
    await started.stream.cancel();
    await until(() => requests.some((req) => req.prompt === "hold"));
    const queued = await api(path + "/run", "POST", { prompt: "/lead hidden-value", enqueue: true }, 202);
    expect(queued.item.prompt).toBe("/lead [REDACTED]");
    expect(JSON.stringify(app.runManager.listRuns())).not.toContain("hidden-value");
    app.runManager.cancel(parent.id);
    await until(() => app.store.countWorkers(parent.id) === 2);
    expect(JSON.stringify(app.store.listMessages(parent.id))).not.toContain("hidden-value");
  } finally {
    await app.close();
  }
});

test("memory tools deny isolated workers, their side chats and context-free side chat only", async () => {
  const { app, api, parent, path, tool } = await fixture();
  try {
    const { memory } = await api("memories", "POST", { title: "private", content: "private note" }, 201);
    const { worker } = await api(path + "/workers", "POST", { prompt: "check", isolated: true }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    for (const id of [worker.id, "sidechat:" + worker.id]) {
      for (const [name, args] of Object.entries({
        memory_search: {},
        memory_save: { content: "blocked" },
        memory_delete: { id: memory.id },
      })) {
        const result = await tool(id, name, args);
        expect(result.isError).toBe(true);
        expect(result.output).toContain("隔离");
        expect(result.output).not.toContain("private note");
      }
    }
    expect(await api("sessions/" + worker.id + "/run", "POST", { prompt: "/remember --global blocked" })).toContain(
      "隔离",
    );
    expect(app.store.listMemories()).toEqual([memory]);
    const outcomes = new Map<string, boolean>();
    await app.kernel.mountPlugin({
      name: "test:memory-access",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:memory-access",
          name: "memory",
          kind: "local",
          description: "",
          available: () => true,
          async run(req, emit) {
            await Bun.sleep(5);
            const result = await app.kernel.callTool(
              "memory_search",
              {},
              { sessionId: req.sessionId, cwd: req.cwd, signal: req.signal },
            );
            outcomes.set(req.prompt, !!result.isError);
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const side = (id: string, prompt: string, opts: object) =>
      api("sessions/" + id + "/side-chat", "POST", { backendId: "test:memory-access", prompt, ...opts });
    await Promise.all([
      side(parent.id, "off", { includeContext: false }),
      side(parent.id, "zero", { contextLimit: 0 }),
      side(parent.id, "normal", {}),
      side(worker.id, "isolated", {}),
    ]);
    expect(Object.fromEntries(outcomes)).toEqual({ off: true, zero: true, normal: false, isolated: true });
    expect((await tool(parent.id, "memory_search", {})).output).toContain("private note");
  } finally {
    await app.close();
  }
});

test("late secrets are removed from session views, exports, queue snapshots and SSE replay", async () => {
  const { app, api, path, requests } = await fixture();
  try {
    const secret = "later-registered-value";
    const { worker } = await api(
      path + "/workers",
      "POST",
      { prompt: "hold " + secret, role: secret, model: secret },
      201,
    );
    const url = "sessions/" + worker.id;
    await until(() => requests.length === 1);
    await api(url + "/run", "POST", { prompt: "queued " + secret, model: secret, enqueue: true }, 202);
    app.store.appendMessage({
      sessionId: worker.id,
      role: "assistant",
      content: secret,
      meta: { thinking: secret, nested: { [secret]: secret } },
    });
    await api("settings/secrets/LATE", "PUT", { value: secret });
    for (const route of [
      "sessions",
      url + "/messages",
      url + "/context",
      url + "/export?format=json",
      url + "/export",
      "runs",
      "sessions/search?q=hold",
    ]) {
      const res = await app.fetch(new Request("http://localhost/api/" + route));
      expect(res.status, route).toBe(200);
      expect(await res.text(), route).not.toContain(secret);
      expect(res.headers.get("Content-Disposition") ?? "").not.toContain(secret);
    }
    const replay = await app.fetch(new Request("http://localhost/api/" + url + "/stream"));
    app.runManager.cancel(worker.id, { clearQueue: true });
    const text = await replay.text();
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(secret);
  } finally {
    await app.close();
  }
});

test("automatic title is rederived from complete prompt before truncation", async () => {
  const { app, api, path, parent, tool } = await fixture();
  try {
    const secret = "sensitive-suffix-registered-later";
    const { worker } = await api(path + "/workers", "POST", { prompt: "A".repeat(28) + secret }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    expect(worker.title).toContain("sensitive-");
    await api("settings/secrets/LATE", "PUT", { value: secret });
    for (const route of [
      path + "/workers",
      "sessions",
      "sessions/" + worker.id + "/messages",
      "sessions/" + worker.id + "/export?format=json",
    ]) {
      const raw = JSON.stringify(await api(route));
      expect(raw, route).not.toContain("sensitive-");
      expect(raw).toContain("[REDACTED]");
    }
    expect((await tool(parent.id, "lead_read", { workerId: worker.id })).output).not.toContain("sensitive-");
  } finally {
    await app.close();
  }
});

test("session updates, supplied model and command errors protect registered values", async () => {
  const { app, api, path, parent, requests } = await fixture();
  try {
    const secret = "hidden-value";
    await api("settings/secrets/R22", "PUT", { value: secret });
    await api(path, "PATCH", { cwd: secret + "/.." }, 400);
    const patch = await api(path, "PATCH", { title: secret, model: secret });
    expect(patch.session.title).toBe("[REDACTED]");
    expect(JSON.stringify(app.store.getSession(parent.id))).not.toContain(secret);
    expect(await api(path + "/run", "POST", { prompt: "hello", model: secret })).not.toContain(secret);
    expect(requests[0].model).toBe("[REDACTED]");
    expect(JSON.stringify(app.store.listMessages(parent.id))).not.toContain(secret);
    const response = await api(
      "commands/lead",
      "POST",
      { sessionId: parent.id, args: "hello", cwd: "/missing/" + secret },
      400,
    );
    expect(response.error).not.toContain(secret);
    await app.kernel.mountPlugin({
      name: "test:cmd",
      setup(ctx) {
        ctx.registerCommand({
          name: "test-error",
          description: "error",
          run() {
            throw new Error("error " + secret);
          },
        });
      },
    });
    expect((await api("commands/test-error", "POST", {}, 500)).error).toBe("error [REDACTED]");
  } finally {
    await app.close();
  }
});

test("board redaction expansion stays bounded across status updates and dispatch", async () => {
  const { app, api, backendId } = await fixture();
  try {
    const secret = "tok";
    await api("settings/secrets/R22", "PUT", { value: secret });
    const { card } = await api(
      "board/cards",
      "POST",
      { title: secret.repeat(65), description: secret.repeat(2600) },
      201,
    );
    const stored = app.store.getBoardCard(card.id)!;
    expect(stored.title.length).toBeLessThanOrEqual(200);
    expect(stored.description.length).toBeLessThanOrEqual(8000);
    expect(stored.title).toEndWith("[REDACTED]");
    const route = "board/cards/" + card.id;
    await api(route, "PUT", { status: "review" });
    await api(route + "/dispatch", "POST", { backendId }, 201);
    const { card: late } = await api("board/cards", "POST", { title: "late".repeat(49) }, 201);
    await api("settings/secrets/LATE", "PUT", { value: "late" });
    const result = await api("board/cards/" + late.id + "/dispatch", "POST", { backendId }, 201);
    expect(result.session.title.length).toBeLessThanOrEqual(200);
    expect(result.card.title.length).toBeLessThanOrEqual(200);
  } finally {
    await app.close();
  }
});

test("DELETE rejects unknown fields without deleting the card", async () => {
  const { app, api } = await fixture();
  try {
    const { card } = await api("board/cards", "POST", { title: "safe" }, 201);
    const route = "board/cards/" + card.id;
    await api(route, "DELETE", { force: true }, 400);
    await api(route, "DELETE", [], 400);
    expect(app.store.getBoardCard(card.id)).toEqual(card);
    await api(route, "DELETE");
  } finally {
    await app.close();
  }
});

test("/remember obeys memory isolation during concurrent forwarded side chats", async () => {
  const { app, api, path, parent } = await fixture();
  try {
    const { worker } = await api(path + "/workers", "POST", { prompt: "blind", isolated: true }, 201);
    const command = app.kernel.listCommands().find((c) => c.name === "remember")!;
    const run = (sessionId: string, content: string) =>
      command.run("--global " + content, { kernel: app.kernel, cwd: parent.cwd, sessionId });
    expect(() => run("sidechat:" + worker.id, "direct")).toThrow("隔离");
    await app.kernel.mountPlugin({
      name: "test:forward",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:forward",
          name: "forward",
          kind: "local",
          description: "",
          available: () => true,
          async run(req, emit) {
            await Bun.sleep(5);
            const output = await run(req.sessionId, req.prompt);
            emit({ type: "text_delta", text: output });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const side = (id: string, prompt: string, includeContext: boolean) =>
      api("sessions/" + id + "/side-chat", "POST", { backendId: "test:forward", prompt, includeContext });
    const [off, blind, normal] = await Promise.all([
      side(parent.id, "off", false),
      side(worker.id, "blind", true),
      side(parent.id, "allowed", true),
    ]);
    expect(off).toContain("隔离");
    expect(blind).toContain("隔离");
    expect(normal).toContain("已记住");
    expect(app.store.listMemories().map((m) => m.content)).toEqual(["allowed"]);
  } finally {
    await app.close();
  }
});

function readEvents(raw: string) {
  return raw
    .trim()
    .split("\n\n")
    .map((line) => JSON.parse(line.slice(6)));
}

test("each subscriber redacts a secret split between replay and live text", async () => {
  const { app, api, parent, path } = await fixture();
  const prefix = Promise.withResolvers<void>(),
    suffix = Promise.withResolvers<void>();
  try {
    await app.kernel.mountPlugin({
      name: "test:split",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:split",
          name: "split",
          description: "",
          kind: "local",
          available: () => true,
          async run(_req, emit) {
            emit({ type: "text_delta", text: "start replay-prefix" });
            prefix.resolve();
            await suffix.promise;
            emit({ type: "status", message: "working" });
            emit({ type: "text_delta", text: "-tail end" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const first = app.runManager.submit({ sessionId: parent.id, prompt: "go", backendId: "test:split" });
    if (first.kind !== "stream") throw new Error("missing stream");
    await first.stream.cancel();
    await prefix.promise;
    await api("settings/secrets/R22", "PUT", { value: "replay-prefix-tail" });
    const streams = await Promise.all(
      [1, 2].map(() => app.fetch(new Request("http://localhost/api/" + path + "/stream"))),
    );
    suffix.resolve();
    for (const stream of streams) {
      const raw = await stream.text();
      const events = readEvents(raw);
      expect(
        events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.text)
          .join(""),
      ).toBe("start [REDACTED] end");
      expect(raw).not.toContain("replay-prefix");
      expect(events.find((e) => e.type === "assistant_message").message.content).toBe("start [REDACTED] end");
    }
  } finally {
    suffix.resolve();
    await app.close();
  }
});

test("effective preset and late model secrets are hidden on source, replay and database writes", async () => {
  const { app, api, path, parent, backendId } = await fixture();
  const gate = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  try {
    await app.kernel.mountPlugin({
      name: "test:models",
      setup(ctx) {
        ctx.registerPreset({
          id: "secret-preset",
          name: "preset",
          backendId,
          model: "m-secret-model",
          instructions: "",
        });
        ctx.registerBackend({
          id: "test:models",
          name: "model",
          kind: "local",
          description: "",
          available: () => true,
          async run(req, emit) {
            ready.resolve();
            await gate.promise;
            emit({ type: "source", backendId: req.backendId, model: req.model });
            emit({ type: "text_delta", text: "ok" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    await api("settings/secrets/MODEL", "PUT", { value: "secret-model" });
    const raw = await api(path + "/run", "POST", { prompt: "preset", presetId: "secret-preset" });
    expect(raw).not.toContain("secret-model");
    expect(readEvents(raw).find((e) => e.type === "source").model).toBe("m-[REDACTED]");
    expect(app.store.listMessages(parent.id).map((m) => m.model)).toEqual(["m-[REDACTED]", "m-[REDACTED]"]);
    const first = app.runManager.submit({
      sessionId: parent.id,
      prompt: "late",
      backendId: "test:models",
      model: "m-late-model",
    });
    if (first.kind !== "stream") throw new Error("missing run");
    await ready.promise;
    await api("settings/secrets/LATE", "PUT", { value: "late-model" });
    const replay = await app.fetch(new Request("http://localhost/api/" + path + "/stream"));
    gate.resolve();
    expect(await replay.text()).not.toContain("late-model");
    expect(app.store.listMessages(parent.id).at(-1)?.model).toBe("m-[REDACTED]");
    await first.stream.cancel();
  } finally {
    gate.resolve();
    await app.close();
  }
});

test("rejects backendId with secrets on write and masks historical backend IDs on every read", async () => {
  const { app, api, path, backendId, parent, tool } = await fixture();
  try {
    const { worker } = await api(path + "/workers", "POST", { prompt: "hello" }, 201);
    await until(() => !app.runManager.isRunning(worker.id));
    await api("settings/secrets/BACKEND", "PUT", { value: backendId });
    await api("sessions", "POST", { backendId }, 400);
    await api(path, "PATCH", { backendId }, 400);
    const child = "sessions/" + worker.id;
    for (const route of [
      "sessions",
      "sessions/search?q=hello",
      path + "/workers",
      child + "/messages",
      child + "/context",
      child + "/export",
      child + "/export?format=json",
    ]) {
      const raw = await (await app.fetch(new Request("http://localhost/api/" + route))).text();
      expect(raw, route).not.toContain(backendId);
      expect(raw, route).toContain("[REDACTED]");
    }
    const lead = app.kernel.getService<LeadService>("lead")!;
    expect(lead.readWorker(parent.id, worker.id).worker.backendId).toBe("[REDACTED]");
    expect((await tool(parent.id, "lead_status", {})).output).not.toContain(backendId);
  } finally {
    await app.close();
  }
});

test("late quoted secrets and auto-title fragments do not escape through /lead history", async () => {
  const { app, api, path, parent } = await fixture();
  try {
    const secret = 'private"quoted\\suffix';
    await api(path + "/run", "POST", { prompt: "/lead " + "a".repeat(30) + secret });
    await api(path + "/run", "POST", { prompt: "/lead status" });
    app.store.appendMessage({
      sessionId: parent.id,
      backendId: "plugin:lead-mode",
      role: "assistant",
      content: JSON.stringify({
        worker: { title: "a".repeat(30) + secret.slice(0, 10) + "...", workerRole: secret },
        run: { kind: "started" },
      }),
    });
    await api("settings/secrets/QUOTED", "PUT", { value: secret });
    for (const route of [
      path + "/messages",
      path + "/context",
      path + "/export?format=json",
      path + "/export",
      path + "/workers",
    ]) {
      const res = await app.fetch(new Request("http://localhost/api/" + route));
      expect(await res.text(), route).not.toContain("private");
    }
  } finally {
    await app.close();
  }
});

test("numeric secrets keep Lead tool JSON parseable and preserve IDs, counts and keys", async () => {
  const dir = makeAlphaTempDir();
  const { app, api, parent, tool } = await fixture(dir);
  try {
    await api("settings/secrets/DIGIT", "PUT", { value: "1" });
    const spawn = JSON.parse((await tool(parent.id, "lead_spawn", { prompt: "task1", title: "title1" })).output);
    const worker = app.store.listWorkers(parent.id)[0];
    expect(spawn.worker.id).toBe(worker.id);
    expect(spawn.worker.parentSessionId).toBe(parent.id);
    expect(spawn.worker.title).toBe("title[REDACTED]");
    await until(() => !app.runManager.isRunning(worker.id));
    const status = JSON.parse((await tool(parent.id, "lead_status", {})).output);
    expect(status.leadSessionId).toBe(parent.id);
    expect(status.workers[0].messageCount).toBe(2);
    const read = JSON.parse((await tool(parent.id, "lead_read", { workerId: worker.id })).output);
    expect(read.messages[0].id).toBe(app.store.listMessages(worker.id)[0].id);
    await app.kernel.mountPlugin({
      name: "test:json",
      setup(ctx) {
        ctx.registerTool({
          name: "structured",
          description: "test",
          parameters: { type: "object" },
          execute: () => JSON.stringify({ key1: [{ id: "abc1", text: "abc1", count: 1 }] }),
        });
      },
    });
    const output = (await tool(parent.id, "structured", {})).output;
    const expected = { key1: [{ id: "abc1", text: "abc[REDACTED]", count: 1 }] };
    expect(JSON.parse(output)).toEqual(expected);
    app.store.appendMessage({
      sessionId: worker.id,
      role: "assistant",
      content: "tool response",
      meta: { toolCalls: [{ id: "call", name: "structured", status: "ok", input: {}, output }] },
    });
    const history = await api("sessions/" + worker.id + "/messages");
    expect(JSON.parse(history.messages.at(-1).meta.toolCalls[0].output)).toEqual(expected);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("role length is validated before /lead redaction expansion and bounded after it", async () => {
  const { app, api, parent, path } = await fixture();
  try {
    await api("settings/secrets/ROLE", "PUT", { value: "xyz" });
    const role = "xyz".repeat(21);
    await api(path + "/run", "POST", { prompt: "/lead --isolated --role " + role + " inspect" });
    const { worker } = await api(path + "/workers", "POST", { role, prompt: "inspect" }, 201);
    expect(app.store.countWorkers(parent.id)).toBe(2);
    expect(worker.workerRole).toBe("[REDACTED]".repeat(6));
    expect(app.store.listWorkers(parent.id)[0].workerRole).toBe(worker.workerRole);
    await api(path + "/workers", "POST", { role: "xyz".repeat(22), prompt: "invalid" }, 400);
    expect(app.store.countWorkers(parent.id)).toBe(2);
  } finally {
    await app.close();
  }
});
