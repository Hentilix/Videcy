import { describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

describe("Videcy HTTP/SSE App", () => {
  test("creates session, runs slash command via hot-loaded plugin, and streams local harness SSE", async () => {
    const app = await createVidecyApp({
      cwd: process.cwd(),
      pluginsDir: resolve(process.cwd(), "plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      const healthRes = await app.fetch(new Request("http://localhost/api/health"));
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; pluginsCount: number };
      expect(health.ok).toBe(true);
      expect(health.pluginsCount).toBeGreaterThanOrEqual(4);

      const createRes = await app.fetch(
        new Request("http://localhost/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backendId: "local:harness" }),
        }),
      );
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      // 1. Run slash command intercepted by plugins/slash-commands.ts
      const cmdRes = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "/help" }),
        }),
      );
      expect(cmdRes.status).toBe(200);
      const cmdBody = await cmdRes.text();
      expect(cmdBody).toContain("Mounted Slash Commands");
      expect(cmdBody).toContain("/plugins");

      // 2. Run normal prompt through local:harness backend with system-prompt plugin active
      const runRes = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Hello Videcy" }),
        }),
      );
      expect(runRes.status).toBe(200);
      const runBody = await runRes.text();
      expect(runBody).toContain("[Videcy Local Harness]");
      expect(runBody).toContain("Hello Videcy");

      // 3. Verify sidebar widget registered by plugins/workspace-widget.ts
      const widgetRes = await app.fetch(new Request("http://localhost/api/widgets"));
      const { widgets } = (await widgetRes.json()) as {
        widgets: Array<{ id: string; slot: string }>;
      };
      expect(widgets.some((w) => w.id === "workspace-telemetry" && w.slot === "sidebar")).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });
});

import { isCompletedReply, type RunRequest } from "../src/core/types";

async function fixture() {
  const app = await createVidecyApp({
    cwd: process.cwd(), pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  const calls: RunRequest[] = [];
  await app.kernel.mountPlugin({
    name: "test:routes",
    setup(ctx) {
      for (const id of ["test:a", "test:b"]) {
        ctx.registerBackend({
          id, name: id, kind: "local", description: "test", available: () => true,
          async run(request, emit) {
            calls.push(request);
            emit({ type: "text_delta", text: "reply " + request.prompt });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      }
      ctx.onBeforeRun(({request}) => {
        if (request.prompt === "route") request.backendId = "test:b";
        if (request.prompt === "custom") {
          request.backendId = "test:b";
          request.model = "new";
        }
      });
    },
  });
  return { app, calls };
}

function api(app: VidecyApp, path: string, body: unknown, method = "POST") {
  return app.fetch(new Request("http://localhost/api/sessions/" + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
  }));
}

test("model belongs to one backend across PATCH, run, hook routing and local commands", async () => {
  const {app, calls} = await fixture();
  try {
    const {id} = app.store.createSession({cwd: "/tmp", backendId: "test:a", model: "old"});
    await api(app, id, {backendId: "test:b"}, "PATCH");
    expect(app.store.getSession(id)?.model).toBeUndefined();
    await api(app, id, {model: "b-model"}, "PATCH");
    await (await api(app, id + "/run", {prompt:"switch", backendId:"test:a"})).text();
    expect(calls[0]?.model).toBeUndefined();
    await api(app, id, {model:"old"}, "PATCH");
    const starts: string[] = [], ends: string[] = [];
    app.kernel.on("run:start", e => starts.push(e.backendId));
    app.kernel.on("run:end", e => ends.push(e.backendId));
    for (const prompt of ["route","custom","/help"]) {
      await (await api(app, id + "/run", {prompt})).text();
    }
    expect(calls.map(r=>r.model)).toEqual([undefined,undefined,"new"]);
    expect(starts).toEqual(["test:b","test:b","plugin:user:slash-commands"]);
    expect(ends).toEqual(starts);
    const replies = app.store.listMessages(id).filter(m=>m.role==="assistant").slice(1);
    expect(replies.map(m=>m.backendId)).toEqual(starts);
    expect(replies.map(m=>m.model)).toEqual([undefined,"new",undefined]);
    expect(app.store.getSession(id)).toMatchObject({backendId:"test:a", model:"old"});
  } finally { await app.close(); }
});

test("branch validates the boundary, runs only on explicit send and carries the prefix into hooks", async () => {
  const {app,calls} = await fixture();
  try {
    const {id} = app.store.createSession({cwd:"/work",backendId:"test:a",model:"custom"});
    const msg = (content:string,meta?:Record<string,unknown>) =>
      app.store.appendMessage({sessionId:id,role:"assistant",content,meta}).id;
    const user = app.store.appendMessage({sessionId:id,role:"user",content:"Q"});
    const messageId = msg("A");
    const request = {messageId,backendId:"test:b"};
    const branch = (body:unknown) => api(app,id+"/branch",body);
    expect((await api(app,"unknown/branch",request)).status).toBe(404);
    expect((await branch(null)).status).toBe(400);
    expect((await branch({...request,backendId:"missing"})).status).toBe(400);
    expect((await branch({...request,messageId:"missing"})).status).toBe(404);
    for(const invalid of [user.id,msg("partial",{error:"boom"}),msg("half",{finishReason:"aborted"})]){
      expect((await branch({...request,messageId:invalid})).status).toBe(400);
    }
    expect(app.store.listSessions()).toHaveLength(1);
    const response = await branch(request);
    expect(response.status).toBe(201);
    const {session} = await response.json();
    expect(calls).toHaveLength(0);
    expect(session.branch).toEqual({parentId:id,messageId,inheritedCount:2});
    await app.kernel.mountPlugin({name:"test:review", setup(ctx) {
      ctx.onBeforeRun(({request})=>{if(request.branch) request.systemPrompt += "BRANCH_ONLY";});
    }});
    await (await api(app,session.id+"/run",{prompt:"review"})).text();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.backendId).toBe("test:b");
    expect(calls[0]?.history.map(m=>m.content)).toEqual(["Q","A"]);
    expect(calls[0]?.systemPrompt).toContain("BRANCH_ONLY");
  } finally { await app.close(); }
});

test("running session rejects concurrent modification and releases on completion", async ()=>{
  const {app} = await fixture();
  try {
    const {id} = app.store.createSession({cwd:"/work",backendId:"local:harness"});
    const run = await api(app,id+"/run",{prompt:"working"});
    for (const [suffix,method] of [["/run","POST"],["/branch","POST"],["","PATCH"],["","DELETE"]]) {
      expect((await api(app,id+suffix,{prompt:"other"},method)).status).toBe(409);
    }
    await run.text();
    expect((await api(app,id,{},"DELETE")).status).toBe(200);
  } finally { await app.close(); }
});

test("personal presets apply only on request, reject stale or incompatible selections and clean up", async()=>{
  const {app,calls} = await fixture();
  try {
    const {id} = app.store.createSession({cwd:"/work",backendId:"test:a"});
    const mount = (instructions:string) => app.kernel.mountPlugin({
      name:"test:presets",
      setup(ctx) {
        ctx.registerPreset({id:"audit", name:"Audit", instructions, backendId:"test:b", model:"special"});
      },
    });
    expect((await mount("first")).status).toBe("loaded");
    const turn = {prompt:"check",presetId:"audit"};
    expect((await api(app,id+"/run",turn)).status).toBe(400);
    expect(app.store.listMessages(id)).toHaveLength(0);
    await mount("fresh");
    await (await api(app,id+"/run",{...turn,backendId:"test:b"})).text();
    expect(calls[0]?.systemPrompt).toContain("fresh");
    expect(calls[0]?.systemPrompt).not.toContain("first");
    expect(calls[0]?.model).toBe("special");
    expect(app.store.getSession(id)?.model).toBeUndefined();
    expect(app.store.listMessages(id).at(-1)?.meta?.presetId).toBe("audit");
    await app.kernel.unmountPlugin("test:presets");
    expect((await api(app,id+"/run",turn)).status).toBe(400);
    await (await api(app,id+"/run",{prompt:"normal"})).text();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.model).toBeUndefined();
    expect(calls[1]?.systemPrompt).not.toContain("fresh");
  } finally {await app.close();}
});

async function controlledRuns() {
  const { app, calls } = await fixture();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<RunRequest>();
  await app.kernel.mountPlugin({
    name: "test:controlled",
    setup(ctx) {
      ctx.registerBackend({
        id: "controlled", name: "Controlled", kind: "local", description: "", available: () => true,
        async run(req, emit) {
          emit({ type: "thinking_delta", text: "1" });
          emit({ type: "thinking_delta", text: "2" });
          emit({ type: "tool_call", id:"a", name:"read", input:"file" });
          emit({ type: "tool_result", id:"a", name:"read", output:"contents" });
          emit({ type: "usage", inputTokens:10, outputTokens:1, cachedInputTokens:2, costUsd:0.5, contextTokens:10, contextWindow:64 });
          emit({ type: "tool_call", id:"b", name:"write", input:"file" });
          emit({ type: "tool_result", id:"b", name:"write", output:"denied", isError:true });
          emit({ type: "usage", inputTokens:15, outputTokens:2, cachedInputTokens:4, costUsd:0.25, contextTokens:15, contextWindow:128 });
          emit({ type: "text_delta", text: req.prompt });
          emit({ type: "text_delta", text: "!" });
          started.resolve(req);
          if (!req.signal.aborted) {
            await Promise.race([release.promise, new Promise<void>(resolve =>
              req.signal.addEventListener("abort", () => resolve(), { once: true }))]);
          }
          if (!req.signal.aborted) emit({ type: "text_delta", text: " finished" });
          emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
        },
      });
    },
  });
  const create = () => app.store.createSession({ cwd: "/work", backendId: "controlled" }).id;
  const id = create();
  const get = (path: string, signal?: AbortSignal) =>
    app.fetch(new Request("http://localhost/api/" + path, { signal }));
  const run = (prompt: string, extra = {}) => api(app, id + "/run", { prompt, ...extra });
  const enqueue = (prompt: string, extra = {}) => run(prompt, { enqueue: true, backendId: "test:a", ...extra });
  return { app, calls, release, started: started.promise, create, id, get, run, enqueue };
}

function frames(text: string) {
  return text.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
}

test("running session locks only itself while another session runs and is deleted", async () => {
  const { app, id, run, started, get, release } = await controlledRuns();
  try {
    const a = await run("blocked");
    await started;
    const created = await app.fetch(new Request("http://localhost/api/sessions", {
      method: "POST", body: JSON.stringify({ backendId: "test:a" }),
    }));
    expect(created.status).toBe(201);
    const b = (await created.json()).session.id;
    for (const [suffix, method] of [["/run", "POST"], ["/branch", "POST"], ["", "PATCH"], ["", "DELETE"]]) {
      expect((await api(app, id + suffix, { prompt: "other" }, method)).status).toBe(409);
    }
    const other = await api(app, b + "/run", { prompt: "parallel" });
    expect(other.status).toBe(200);
    expect(await other.text()).not.toContain("blocked");
    expect(app.store.listMessages(b).map(m => m.content)).toEqual(["parallel", "reply parallel"]);
    expect((await api(app, b, { title: "done" }, "PATCH")).status).toBe(200);
    expect((await api(app, b, {}, "DELETE")).status).toBe(200);
    const snapshot = await get("runs");
    expect(snapshot.status).toBe(200);
    expect((await snapshot.json()).runs.map((r: {sessionId: string}) => r.sessionId)).toEqual([id]);
    release.resolve();
    expect(await a.text()).not.toContain("parallel");
    expect(await (await get("runs")).json()).toEqual({ runs: [] });
  } finally { await app.close(); }
});

test("detached POST and GET leave execution alive, replay merges deltas before live frames", async () => {
  const { app, id, started, get, release } = await controlledRuns();
  try {
    const postSignal = new AbortController();
    const res = await app.fetch(new Request("http://localhost/api/sessions/" + id + "/run", {
      method: "POST", body: JSON.stringify({ prompt: "hello", enqueue: true }), signal: postSignal.signal,
    }));
    expect(res.status).toBe(200);
    const req = await started;
    const runId = res.headers.get("X-Videcy-Run-Id");
    expect(runId).toBeTruthy();
    await res.body!.cancel();
    postSignal.abort();
    const path = "sessions/" + id + "/stream";
    await (await get(path)).body!.cancel();
    const disconnect = new AbortController();
    const detached = await get(path, disconnect.signal);
    disconnect.abort();
    await detached.text();
    expect(req.signal.aborted).toBe(false);
    const stream = await get(path);
    expect(stream.headers.get("X-Videcy-Run-Id")).toBe(runId);
    const reader = stream.body!.getReader();
    const read = async () => frames(new TextDecoder().decode((await reader.read()).value))[0];
    expect((await read()).type).toBe("user_message");
    expect((await read()).type).toBe("source");
    expect(await read()).toEqual({ type: "thinking_delta", text: "12" });
    for (const id of ["a","b"]) {
      expect(await read()).toMatchObject({type:"tool_call", id, input:"file"});
      expect(await read()).toMatchObject({type:"tool_result", id, output:id==="a"?"contents":"denied"});
      expect(await read()).toMatchObject({type:"usage", contextTokens:id==="a"?10:15});
    }
    expect(await read()).toEqual({ type: "text_delta", text: "hello!" });
    release.resolve();
    expect(await read()).toEqual({ type: "text_delta", text: " finished" });
    expect((await read()).type).toBe("done");
    const reply = (await read()).message;
    expect(reply.content).toBe("hello! finished");
    expect(reply.meta).toMatchObject({thinking:"12", durationMs:expect.any(Number),
      toolCalls:[{id:"a",status:"ok",output:"contents"},{id:"b",status:"error",output:"denied",isError:true}],
      usage:{inputTokens:25, outputTokens:3, cachedInputTokens:6, costUsd:0.75, contextTokens:15, contextWindow:128}});
    expect(app.store.listMessages(id).at(-1)).toEqual(reply);
    expect((await reader.read()).done).toBe(true);
    expect((await get(path)).status).toBe(204);
    expect((await get("sessions/missing/stream")).status).toBe(404);
  } finally { await app.close(); }
});

test("explicit cancel preserves partial reply and optionally clears waiting turns", async () => {
  for (const clearQueue of [false, true]) {
    const { app, id, run, started, enqueue, calls } = await controlledRuns();
    try {
      const res = await run("partial");
      const req = await started;
      expect((await enqueue("later")).status).toBe(202);
      const cancel = (body?: unknown) => api(app, id + "/cancel", body);
      expect(await (await cancel({ clearQueue })).json()).toEqual({
        ok: true, cancelled: true, runId: res.headers.get("X-Videcy-Run-Id"), clearedQueueCount: Number(clearQueue),
      });
      expect(req.signal.aborted).toBe(true);
      await res.text();
      const next = app.runManager.subscribe(id);
      if (next.kind === "stream") await new Response(next.stream).text();
      expect(app.store.listMessages(id)[1]?.meta?.finishReason).toBe("aborted");
      expect(calls.map(r => r.prompt)).toEqual(clearQueue ? [] : ["later"]);
      expect(await (await cancel()).json()).toEqual({ ok: true, cancelled: false, clearedQueueCount: 0 });
      expect((await api(app, "missing/cancel", {})).status).toBe(404);
    } finally { await app.close(); }
  }
});

test("FIFO revalidates unloaded presets, removes one item and reads history at execution", async () => {
  const { app, id, run, started, enqueue, calls, get, release } = await controlledRuns();
  const events = await get("events");
  try {
    await app.kernel.mountPlugin({ name: "temporary", setup(ctx) {
      ctx.registerPreset({ id: "temp", name: "temp", instructions: "" });
    } });
    const first = await run("first");
    await started;
    for (const bad of [{ prompt: " " }, { backendId: "missing" }, { presetId: "missing" }]) {
      expect((await enqueue("bad", bad)).status).toBe(400);
    }
    const removed = await enqueue("drop");
    expect(removed.status).toBe(202);
    const { item } = await removed.json();
    await enqueue("stale", { presetId: "temp" });
    await enqueue("second");
    await enqueue("third");
    const remove = () => api(app, id + "/queue/" + item.id, undefined, "DELETE");
    expect((await (await remove()).json()).removedId).toBe(item.id);
    expect((await remove()).status).toBe(404);
    expect(app.store.getSession(id)?.backendId).toBe("controlled");
    expect(app.store.listMessages(id).map(m => m.content)).toEqual(["first"]);
    await app.kernel.unmountPlugin("temporary");
    const complete = Promise.withResolvers<void>();
    const lastAtEnd: string[] = [];
    app.runManager.on("run:end", () => {
      lastAtEnd.push(app.store.listMessages(id).at(-1)!.content);
      if (calls.length === 2) complete.resolve();
    });
    release.resolve();
    await first.text();
    await complete.promise;
    expect(lastAtEnd).toEqual(["first! finished", "first! finished", "reply second", "reply third"]);
    expect(calls.map(r => r.prompt)).toEqual(["second", "third"]);
    expect(calls[1]!.history.map(m => m.content)).toEqual(["first", "first! finished", "second", "reply second"]);
    expect(app.runManager.listRuns()).toEqual([]);
  } finally { await app.close(); }
  const log = frames(await events.text());
  const ends = log.filter(e => e.event === "run:end");
  expect(ends).toHaveLength(4);
  expect(ends[1].payload.error).toContain("预设");
  expect(log.filter(e => e.event === "run:start")).toHaveLength(4);
  expect(log.filter(e => e.event === "queue:updated").map(e => e.payload.queue.length)).toEqual([1, 2, 3, 4, 3, 2, 1, 0]);
});

test("close aborts concurrent sessions, discards queues and closes every stream", async () => {
  const { app, id, run, create, get, enqueue, calls } = await controlledRuns();
  const intervals = spyOn(globalThis, "setInterval");
  const events = await get("events");
  const heartbeat = intervals.mock.results[0]!.value as ReturnType<typeof setInterval>;
  intervals.mockRestore();
  expect(heartbeat.hasRef()).toBe(true);
  const first = await run("first");
  const second = await api(app, create() + "/run", { prompt: "second" });
  const replay = await get("sessions/" + id + "/stream");
  const queued = await enqueue("never");
  const aborted: string[] = [];
  app.runManager.on("run:end", e => { if (e.aborted) aborted.push(e.runId); });
  await app.close();
  expect(queued.status).toBe(202);
  expect(calls).toHaveLength(0);
  expect(app.runManager.listRuns()).toEqual([]);
  for (const response of [first, second, replay]) expect(await response.text()).toContain('"finishReason":"aborted"');
  expect(aborted.sort()).toEqual([first, second].map(res => res.headers.get("X-Videcy-Run-Id")!).sort());
  const log = frames(await events.text());
  expect(log.filter(e => e.event === "run:start")).toHaveLength(2);
  expect(heartbeat.hasRef()).toBe(false);
  expect(log.filter(e => e.event === "queue:updated").map(e => e.payload.queue.length)).toEqual([1, 0]);
  expect(log.filter(e => e.event === "run:end" && e.payload.aborted).map(e => e.payload.runId).sort()).toEqual(aborted);
}, 2000);

test("run:end reentrant submit stays behind the existing FIFO without overlap", async () => {
  const { app, id, run, enqueue, started, release, calls } = await controlledRuns();
  const done = Promise.withResolvers<void>();
  try {
    const first = await run("first");
    await started;
    expect((await enqueue("second")).status).toBe(202);
    let submitted: string | undefined;
    const handoff: unknown[] = [];
    const inspect = () => {
      const manager = app.runManager;
      const subscription = manager.subscribe(id);
      const cancellation = manager.cancel(id);
      handoff.push([subscription.kind, cancellation.kind === "ok" && cancellation.cancelled,
        manager.getSessionRun(id)?.activeRun, manager.listRuns().some(r => r.activeRun !== null)]);
    };
    app.runManager.on("queue:updated", ({ queue }) => {
      if (queue.length === 1) inspect();
    });
    const order: string[] = [];
    app.runManager.on("run:end", () => {
      order.push("end");
      if (order.length === 1) {
        inspect();
        submitted = app.runManager.submit({
          sessionId: id, backendId: "test:a", prompt: "third", enqueue: true,
        }).kind;
      }
      if (order.length === 5) done.resolve();
    });
    app.runManager.on("run:start", () => order.push("start"));
    release.resolve();
    await first.text();
    await done.promise;
    expect(submitted).toBe("queued");
    expect(handoff).toEqual([["idle", false, null, false], ["idle", false, null, false]]);
    expect(order).toEqual(["end", "start", "end", "start", "end"]);
    expect(calls.map(r => r.prompt)).toEqual(["second", "third"]);
    expect(calls[1]!.history.at(-1)?.content).toBe("reply second");
    expect(app.runManager.isRunning(id)).toBe(false);
  } finally { await app.close(); }
});

test("cancel or close during beforeRun never invokes the backend", async () => {
  for (const close of [false, true]) {
    const { app, calls } = await fixture();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { id } = app.store.createSession({ backendId: "test:a", cwd: "/tmp" });
    await app.kernel.mountPlugin({ name: "slow", setup(ctx) {
      ctx.onBeforeRun(async () => { entered.resolve(); await resume.promise; });
    } });
    const response = await api(app, id + "/run", { prompt: "cancel in hook" });
    await entered.promise;
    const closing = close ? app.close() : undefined;
    if (!close) await api(app, id + "/cancel", {});
    resume.resolve();
    const log = frames(await response.text());
    await (closing ?? app.close());
    expect(calls).toHaveLength(0);
    expect(log.at(-1)).toEqual({ type: "done", finishReason: "aborted" });
  }
}, 2000);

test("pre-aborted CLI calls finish without starting either executable", async () => {
  const { app } = await fixture();
  try {
    for (const backendId of ["cli:codex", "cli:agy"]) {
      const log: unknown[] = [];
      await app.kernel.getBackend(backendId)!.run({
        sessionId: "aborted", backendId, prompt: "unused", systemPrompt: "", history: [],
        cwd: "/nonexistent/" + crypto.randomUUID(), signal: AbortSignal.abort(),
      }, event => log.push(event));
      expect(log.at(-1)).toEqual({ type: "done", finishReason: "aborted" });
    }
  } finally { await app.close(); }
});

test("closing rejects new event streams and requests whose bodies arrive after disposal", async () => {
  const { app, get, id } = await controlledRuns();
  const gate = Promise.withResolvers<void>();
  const requests = [["sessions", "POST"], ["sessions/" + id, "PATCH"], ["sessions/" + id + "/branch", "POST"],
    ["sessions/" + id + "/run", "POST"], ["sessions/" + id + "/cancel", "POST"]];
  const delayed = Promise.allSettled(requests.map(([path, method]) =>
    app.fetch(new Request("http://localhost/api/" + path, {
      method,
      body: new ReadableStream({
        async start(controller) {
          await gate.promise;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      }),
    }))));
  const closing = app.close();
  const incoming = await get("events");
  await closing;
  gate.resolve();
  const results = await delayed;
  expect(incoming.status).toBe(503);
  expect((await get("events")).status).toBe(503);
  expect((await get("sessions")).status).toBe(503);
  expect(results.map(r => r.status === "fulfilled" ? r.value.status : r.reason)).toEqual([503, 503, 503, 503, 503]);
});

test("throwing listeners cannot strand a run, prevent FIFO advancement or hang close", async () => {
  const { app, run, enqueue, started, release, calls } = await controlledRuns();
  const events: string[] = [];
  const complete = Promise.withResolvers<void>();
  for (const name of ["run:start", "run:end", "queue:updated"] as const) {
    app.runManager.on(name, () => { throw new Error("injected listener failure"); });
    app.runManager.on(name, () => {
      events.push(name);
      if (name === "run:end" && calls.length === 1) complete.resolve();
    });
  }
  const first = await run("first");
  await started;
  expect((await enqueue("second")).status).toBe(202);
  release.resolve();
  await first.text();
  await complete.promise;
  await app.close();
  expect(events).toEqual(["run:start", "queue:updated", "run:end", "queue:updated", "run:start", "run:end"]);
  expect(app.runManager.listRuns()).toEqual([]);
}, 2000);

test("thousands of consecutive invalidated queue entries drain without stack growth", async () => {
  const { app, id, run, started, release, calls } = await controlledRuns();
  const count = 10000;
  try {
    await app.kernel.mountPlugin({ name: "temporary", setup(ctx) {
      ctx.registerPreset({ id: "evicted", name: "evicted", instructions: "" });
    } });
    const first = await run("first");
    await started;
    const enqueue = (prompt: string, presetId?: string) => app.runManager.submit({
      sessionId: id, prompt, backendId: "test:a", presetId, enqueue: true,
    });
    for (let i = 0; i < count; i++) expect(enqueue("stale", "evicted").kind).toBe("queued");
    expect(enqueue("last").kind).toBe("queued");
    await app.kernel.unmountPlugin("temporary");
    const drained = Promise.withResolvers<void>();
    let rejected = 0;
    app.runManager.on("run:end", event => {
      if (event.error?.includes("预设")) rejected++;
      if (calls.length) drained.resolve();
    });
    release.resolve();
    await first.text();
    await drained.promise;
    expect(rejected).toBe(count);
    expect(calls.map(call => call.prompt)).toEqual(["last"]);
    expect(app.store.listMessages(id).map(m => m.content)).toEqual(["first", "first! finished", "last", "reply last"]);
    expect(app.runManager.listRuns()).toEqual([]);
  } finally { await app.close(); }
}, 45000);

test("aborted trace-only turns persist without becoming branch points, usage alone never creates a reply", async () => {
  const {app} = await fixture();
  try {
    await app.kernel.mountPlugin({name:"partial", setup(ctx) {
      ctx.registerBackend({id:"partial", name:"partial", kind:"local", description:"", available:()=>true,
        async run(req,emit) {
          if (req.prompt==="think") emit({type:"thinking_delta",text:"partial"});
          if (req.prompt==="tool") emit({type:"tool_call",id:"t",name:"read",input:"file"});
          emit({type:"usage",inputTokens:-1,costUsd:Infinity,outputTokens:NaN});
          app.runManager.cancel(req.sessionId);
        },
      });
    }});
    const {id} = app.store.createSession({backendId:"partial", cwd:"/tmp"});
    for (const prompt of ["think","tool","empty"]) await (await api(app,id+"/run",{prompt})).text();
    const replies = app.store.listMessages(id).filter(m=>m.role==="assistant");
    expect(replies).toHaveLength(2);
    expect(replies[0]!.meta?.thinking).toBe("partial");
    expect(replies[1]!.meta?.toolCalls).toEqual([{id:"t",name:"read",input:"file",status:"running"}]);
    for (const reply of replies) {
      expect(reply.content).toBe("");
      expect(reply.meta?.usage).toBeUndefined();
      expect(reply.meta?.finishReason).toBe("aborted");
      expect(isCompletedReply(reply)).toBe(false);
      expect(app.store.branchSession(id,reply.id,"partial")).toBe("invalid");
    }
  } finally { await app.close(); }
});

test("stats deduplicate inherited replies and context reads compatible presets without running hooks", async () => {
  const {app,id,get,run,release} = await controlledRuns();
  const path = "sessions/"+id+"/context";
  try {
    expect((await get("sessions/unknown/context")).status).toBe(404);
    expect(await (await get("stats")).json()).toMatchObject({totals:{replies:0,inputTokens:0},byBackend:[]});
    release.resolve();
    await (await run("real")).text();
    let invoked = false;
    await app.kernel.mountPlugin({name:"read-only", setup(ctx) {
      ctx.registerPreset({id:"中文", name:"test",instructions:"你好",backendId:"controlled"});
      ctx.onBeforeRun(()=>{invoked=true;});
    }});
    const last = app.store.listMessages(id).at(-1)!;
    const child = app.store.branchSession(id,last.id,"cli:codex");
    if (typeof child==="string") throw new Error(child);
    for (let i=0;i<10;i++) app.store.appendMessage({sessionId:child.id, role:"user",content:"abcd"});
    const stats = await get("stats");
    expect(stats.status).toBe(200);
    expect(await stats.json()).toMatchObject({totals:{replies:1, inputTokens:25, outputTokens:3},
      byBackend:[{backendId:"controlled", cachedInputTokens:6,costUsd:0.75}]});
    const res = await get(path+"?presetId=中文");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({systemPromptChars:2,systemPromptEstimatedTokens:3,hasBeforeRunHooks:true,
      lastContextAnchor:{contextTokens:15,contextWindow:128, projectedContextTokens:15},sessionTotals:{inputTokens:25}});
    const branch = await (await get("sessions/"+child.id+"/context?presetId=中文")).json();
    expect(branch).toMatchObject({systemPromptChars:0,sessionTotals:{replies:0,inputTokens:0},
      lastContextAnchor:{deltaEstimatedTokensSinceAnchor:10, projectedContextTokens:25}});
    expect(branch.messages.map((m:{included:boolean})=>m.included)).toEqual([false,false,...Array(10).fill(true)]);
    expect(invoked).toBe(false);
  } finally { await app.close(); }
  expect((await get(path)).status).toBe(503);
  expect((await get("stats")).status).toBe(503);
});

test("afterRun mutations cannot change persisted tools or billing", async () => {
  const {app, id, run, release, get} = await controlledRuns();
  let mutated = false;
  try {
    await app.kernel.mountPlugin({name:"mutating-hook", setup(ctx) {
      ctx.onAfterRun(({usage, toolCalls}) => {
        usage!.inputTokens = 999;
        toolCalls![0]!.output = "changed";
        toolCalls!.pop();
        mutated = true;
      });
    }});
    release.resolve();
    const events = frames(await (await run("test hook")).text());
    expect(mutated).toBe(true);
    const meta = app.store.listMessages(id).at(-1)!.meta!;
    expect(meta.usage?.inputTokens).toBe(25);
    expect(meta.toolCalls).toHaveLength(2);
    expect(meta.toolCalls![0]!.output).toBe("contents");
    expect(events.at(-1).message.meta).toEqual(meta);
    expect((await (await get("stats")).json()).totals.inputTokens).toBe(25);
  } finally { await app.close(); }
});

test("tool input snapshot matches live SSE, replay and disk after provider and hook edits", async () => {
  const {app} = await fixture();
  const ready = Promise.withResolvers<void>();
  const emitCall = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const input = {files:[{path:"initial"}]};
  try {
    await app.kernel.mountPlugin({name:"tool-input", setup(ctx) {
      ctx.registerBackend({
        id:"tools", name:"tools", description:"", kind:"local", available:()=>true,
        async run(_, emit) {
          await emitCall.promise;
          emit({type:"tool_call", id:"t", name:"read", input});
          input.files[0]!.path = "provider edit";
          ready.resolve();
          await finish.promise;
          emit({type:"tool_result", id:"t", name:"read", output:"done"});
          emit({type:"done", finishReason:"stop"});
        },
      });
      ctx.onAfterRun(({toolCalls}) => {
        (toolCalls![0]!.input as typeof input).files[0]!.path = "hook edit";
      });
    }});
    const {id} = app.store.createSession({cwd:"/tmp",backendId:"tools"});
    const live = await api(app,id+"/run",{prompt:"read"});
    emitCall.resolve();
    await ready.promise;
    const replay = await app.fetch(new Request("http://localhost/api/sessions/"+id+"/stream"));
    finish.resolve();
    const expected = {files:[{path:"initial"}]};
    const streams = [frames(await live.text()), frames(await replay.text())];
    for (const events of streams) expect(events.find(e=>e.type==="tool_call").input).toEqual(expected);
    for (const events of streams) expect(events.at(-1).message.meta.toolCalls[0].input).toEqual(expected);
    expect(app.store.listMessages(id).at(-1)!.meta?.toolCalls![0]!.input).toEqual(expected);
    expect(input.files[0]!.path).toBe("provider edit");
  } finally {
    emitCall.resolve();
    finish.resolve();
    await app.close();
  }
});

test("corrupt and non-object metadata preserve history and context without rewriting SQLite", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "videcy-meta-"));
  const dbPath = resolve(dir, "store.db");
  const app = await createVidecyApp({cwd:process.cwd(), pluginsDir:resolve("plugins"), watchPlugins:false, dbPath});
  const db = new Database(dbPath);
  try {
    const {id} = app.store.createSession({cwd:"/tmp",backendId:"local:harness"});
    const invalid = ["{", "null", "[]", "42", "false", '"text"'];
    for (const raw of invalid) {
      const reply = app.store.appendMessage({sessionId:id, role:"assistant", content:"body "+raw});
      db.query("UPDATE messages SET meta_json=? WHERE id=?").run(raw,reply.id);
    }
    const get = (route:string) => app.fetch(new Request("http://localhost/api/sessions/"+id+"/"+route));
    const context = await get("context");
    expect(context.status).toBe(200);
    const snapshot = await context.json();
    expect(snapshot.lastContextAnchor).toBeNull();
    expect(snapshot.sessionTotals.replies).toBe(invalid.length);
    expect(snapshot.messages.map((m:{preview:string})=>m.preview)).toEqual(invalid.map(s=>"body "+s));
    const history = app.store.listMessages(id);
    expect(history.map(m=>m.content)).toEqual(invalid.map(s=>"body "+s));
    for (const m of history) expect(m.meta).toBeUndefined();
    expect((await (await get("messages")).json()).messages).toEqual(history);
    const legacy = app.store.appendMessage({sessionId:id,role:"assistant",content:"legacy body"});
    const malformed = JSON.stringify({thinking:{},toolCalls:[null,{status:"bad"}],usage:{inputTokens:{},outputTokens:7}});
    db.query("UPDATE messages SET meta_json=? WHERE id=?").run(malformed,legacy.id);
    const exported = await get("export");
    expect(exported.status).toBe(200);
    const text = await exported.text();
    for (const raw of invalid) expect(text).toContain("body "+raw);
    expect(text).toContain("legacy body");
    expect(text).toContain("输出 7 Token");
    expect(text).not.toContain("<details>");
    invalid.push(malformed);
    expect(db.query("SELECT meta_json FROM messages ORDER BY rowid").values()).toEqual(invalid.map(s=>[s]));
  } finally {
    db.close();
    await app.close();
    rmSync(dir,{recursive:true});
  }
});

test("non-JSON tool inputs preserve live SSE, replay, final text and persisted usage", async () => {
  const {app} = await fixture();
  const start = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    await app.kernel.mountPlugin({name:"json-tools", setup(ctx) {
      ctx.registerBackend({
        id:"json-tools", name:"JSON tools", kind:"local", description:"", available:()=>true,
        async run(_, emit) {
          await start.promise;
          const shared = {n:9007199254740993n};
          const input: Record<string,unknown> = {left:shared, right:shared, skip:()=>1, symbol:Symbol("s"),
            array:[undefined, Symbol("a"), 5n]};
          input.self = input;
          try {
            emit({type:"tool_call", id:"mixed", name:"inspect", input});
            emit({type:"tool_call", id:"big", name:"inspect", input:123n});
            emit({type:"tool_call", id:"fn", name:"inspect", input:()=>1});
          } finally { sent.resolve(); }
          shared.n = 8n;
          await finish.promise;
          emit({type:"usage", inputTokens:13});
          emit({type:"text_delta", text:"still here"});
          emit({type:"done", finishReason:"stop"});
        },
      });
    }});
    const {id} = app.store.createSession({cwd:"/tmp",backendId:"json-tools"});
    const live = await api(app,id+"/run",{prompt:"inspect"});
    start.resolve();
    await sent.promise;
    const replay = await app.fetch(new Request("http://localhost/api/sessions/"+id+"/stream"));
    finish.resolve();
    const expected = [
      {left:{n:"9007199254740993"},right:{n:"9007199254740993"},array:[null,null,"5"],self:"[Circular]"},
      "123", null,
    ];
    for (const response of [live, replay]) {
      const events = frames(await response.text());
      expect(events.filter(e=>e.type==="error")).toEqual([]);
      expect(events.filter(e=>e.type==="tool_call").map(e=>e.input)).toEqual(expected);
      expect(events.at(-1).message.content).toBe("still here");
      expect(events.at(-1).message.meta.toolCalls.map((tool:{input:unknown})=>tool.input)).toEqual(expected);
    }
    const reply = app.store.listMessages(id).at(-1)!;
    expect(reply.content).toBe("still here");
    expect(reply.meta?.toolCalls?.map(tool=>tool.input)).toEqual(expected);
    expect(app.store.getUsageStats().totals.inputTokens).toBe(13);
  } finally {
    start.resolve();
    finish.resolve();
    await app.close();
  }
});

test("session organization validates POST/PATCH and filters sessions independently of the group list", async () => {
  const { app, get, id, started, run, release } = await controlledRuns();
  const post = (body: unknown) => app.fetch(new Request("http://localhost/api/sessions", {
    method:"POST", body:JSON.stringify(body),
  }));
  const patch = (body: unknown) => api(app,id,body,"PATCH");
  const list = async (query = "") => {
    const res = await get("sessions"+query);
    expect(res.status).toBe(200);
    const {sessions,groups} = await res.json();
    return {ids:sessions.map((s:{id:string})=>s.id),groups};
  };
  try {
    const malformed = await app.fetch(new Request("http://localhost/api/sessions", {method:"POST",body:'{"cwd":'}));
    expect(malformed.status).toBe(400);
    for (const body of [{cwd:" "},{cwd:false},{cwd:null},{cwd:"package.json"},{cwd:"./missing-folder"},{groupName:5}]) {
      expect((await post(body)).status).toBe(400);
      expect((await patch(body)).status).toBe(400);
    }
    for (const body of [{title:" "},{title:1},{archived:1},{archived:null}]) {
      expect((await patch(body)).status).toBe(400);
    }
    expect((await api(app,"missing",{title:""},"PATCH")).status).toBe(404);
    expect((await get("sessions?archived=")).status).toBe(400);
    expect((await get("sessions?archived=maybe")).status).toBe(400);
    const created = await post({cwd:" ./tests ",groupName:" Beta "});
    expect(created.status).toBe(201);
    const other = (await created.json()).session;
    expect(other).toMatchObject({cwd:resolve("tests"),groupName:"Beta"});
    expect((await patch({title:"  Task_25%  ",groupName:" Alpha ",cwd:" src/../plugins "})).status).toBe(200);
    expect(app.store.getSession(id)).toMatchObject({title:"Task_25%",groupName:"Alpha",cwd:resolve("plugins")});
    for (const q of ["task","_","%","ALPHA","/PLUGINS"]) {
      expect(await list("?q="+encodeURIComponent(q))).toEqual({ids:[id],groups:["Alpha","Beta"]});
    }
    expect(await list("?group=Beta")).toEqual({ids:[other.id],groups:["Alpha","Beta"]});
    expect(await list("?group=Be")).toEqual({ids:[],groups:["Alpha","Beta"]});
    expect(await list("?group=%20Beta")).toEqual({ids:[],groups:["Alpha","Beta"]});
    const archived = (await (await patch({archived:true})).json()).session;
    expect(archived.archivedAt).toBeNumber();
    expect((await (await patch({archived:true})).json()).session.archivedAt).toBe(archived.archivedAt);
    expect(await list()).toEqual({ids:[other.id],groups:["Beta"]});
    expect(await list("?archived=archived")).toEqual({ids:[id],groups:["Alpha"]});
    const all = await list("?archived=all");
    expect(all.ids.sort()).toEqual([id,other.id].sort());
    expect(all.groups).toEqual(["Alpha","Beta"]);
    for (const groupName of [null,""]) {
      await patch({groupName:"new"});
      const result = (await (await patch({archived:false,groupName})).json()).session;
      expect(result.groupName).toBeUndefined();
      expect(result.archivedAt).toBeUndefined();
    }
    const response = await run("lock");
    expect((await started).cwd).toBe(resolve("plugins"));
    for (const body of [{archived:true},{title:"new"},{groupName:"x"},{cwd:"."},{cwd:""}]) {
      expect((await patch(body)).status).toBe(409);
    }
    release.resolve();
    await response.text();
    expect((await patch({cwd:"."})).status).toBe(200);
  } finally { await app.close(); }
});

test("PATCH rejects busy or missing sessions without reading a slow body, then rechecks locks after reading", async () => {
  const {app, id, run, started, release} = await controlledRuns();
  const gate = Promise.withResolvers<void>();
  function slowPatch(target: string) {
    const req = new Request("http://localhost/api/sessions/" + target, {
      method: "PATCH",
      body: new ReadableStream({
        async start(controller) {
          await gate.promise;
          controller.enqueue(new TextEncoder().encode('{"title":"changed"}'));
          controller.close();
        },
      }),
    });
    return {req, response:app.fetch(req)};
  }
  try {
    const before = slowPatch(id);
    const running = await run("lock");
    await started;
    const busy = slowPatch(id);
    const missing = slowPatch("missing");
    expect(busy.req.bodyUsed).toBe(false);
    expect(missing.req.bodyUsed).toBe(false);
    const early = Promise.all([busy.response,missing.response]).then(res => res.map(r=>r.status));
    expect(await Promise.race([early,Bun.sleep(250)])).toEqual([409,404]);
    gate.resolve();
    expect((await before.response).status).toBe(409);
    release.resolve();
    await running.text();
    expect(app.store.getSession(id)?.title).not.toBe("changed");
  } finally {
    gate.resolve();
    release.resolve();
    await app.close();
  }
});

function pluginRequest(app: VidecyApp, path: string, body: unknown, method = "PUT") {
  return app.fetch(new Request("http://localhost/api/" + path, {
    method, body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

test("plugin APIs persist settings, forward disabled events and surface reload errors", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "videcy-plugin-api-"));
  const options = { cwd: dir, pluginsDir: dir, dbPath: resolve(dir, "db.sqlite"), watchPlugins: false };
  await Bun.write(resolve(dir, "widget.ts"), Bun.file(resolve("plugins/workspace-widget.ts")));
  await Bun.write(resolve(dir, "consumer.ts"), `export default {
    name:"consumer", dependencies:["user:workspace-widget"],
    setup(ctx) { if(ctx.getConfig().fail) throw Error("bad config"); }
  }`);
  const name = "user:workspace-widget";
  let app = await createVidecyApp(options);
  const get = (path: string) => app.fetch(new Request("http://localhost/api/" + path));
  const put = (plugin: string, action: string, value: unknown) =>
    pluginRequest(app, "plugins/" + encodeURIComponent(plugin) + "/" + action, value);
  const widget = async () => (await (await get("widgets")).json()).widgets[0]?.payload;
  try {
    for (const action of ["enabled", "config"]) {
      const valid = action === "enabled" ? {enabled:false} : {config:{}};
      expect((await put("core:backends", action, valid)).status).toBe(400);
      expect((await put("missing", action, valid)).status).toBe(404);
      expect((await put(name, action, "{bad")).status).toBe(400);
    }
    expect((await put(name, "enabled", {enabled:1})).status).toBe(400);
    for (const config of [null, [], 123, "x"]) expect((await put(name, "config", {config})).status).toBe(400);
    expect(await widget()).toMatchObject({badge:"LIVE", actions:[
      {label:"插件状态",command:"plugins"}, {label:"后端检查",command:"backends"},
    ]});
    const saved = await put(name, "config", {config:{badge:"DEV"}});
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({name, config:{badge:"DEV"}, status:{status:"loaded"}});
    expect((await widget()).badge).toBe("DEV");
    const events = await get("events");
    const off = await put(name, "enabled", {enabled:false});
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({status:{status:"disabled", disposablesCount:0}});
    expect((await put("consumer", "enabled", {enabled:true})).status).toBe(422);
    expect((await put(name, "config", {config:{badge:"NEXT"}})).status).toBe(200);
    expect(await widget()).toBeUndefined();
    await app.close();
    expect(frames(await events.text())).toContainEqual(expect.objectContaining({
      event:"plugin:disabled", payload:{name,filePath:resolve(dir, "widget.ts")},
    }));
    app = await createVidecyApp(options);
    const metadata = await (await get("plugins")).json();
    expect(metadata.configs[name]).toEqual({badge:"NEXT"});
    expect(metadata.plugins).toContainEqual(expect.objectContaining({name,status:"disabled"}));
    expect(await widget()).toBeUndefined();
    expect((await put(name, "enabled", {enabled:true})).status).toBe(200);
    expect((await widget()).badge).toBe("NEXT");
    const broken = await put("consumer", "config", {config:{fail:true}});
    expect(broken.status).toBe(422);
    expect(await broken.json()).toMatchObject({name:"consumer",config:{fail:true},status:{error:"bad config"}});
  } finally { await app.close(); rmSync(dir, {recursive:true, force:true}); }
});

test("command endpoint runs only registered commands without backend, queue or message effects", async () => {
  const {app, id, run, started, release, calls} = await controlledRuns();
  const command = (name: string, body: unknown) => pluginRequest(app, "commands/" + name, body, "POST");
  try {
    await app.kernel.mountPlugin({name:"test:commands",setup(ctx) {
      ctx.registerCommand({name:"inspect",description:"",run:(args,c) => [args,c.sessionId,c.cwd].join("|")});
      ctx.registerCommand({name:"boom",description:"",run() { throw Error("command failed"); }});
    }});
    expect((await command("absent", {})).status).toBe(404);
    expect((await command("inspect", {sessionId:"missing"})).status).toBe(404);
    for (const body of ["{bad", null, [], {args:2}, {cwd:1}, {cwd:""}, {cwd:resolve("package.json")}]) {
      expect((await command("inspect", body)).status).toBe(400);
    }
    expect((await command("boom", {})).status).toBe(500);
    const help = await command("help", {});
    expect(help.status).toBe(200);
    expect((await help.json()).output).toContain("Mounted Slash Commands");
    expect(app.runManager.listRuns()).toEqual([]);
    const stream = await run("busy");
    await started;
    const before = app.store.listMessages(id);
    const result = await command("inspect", {sessionId:id, args:"test", cwd:"./tests"});
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({command:"inspect",output:`test|${id}|${resolve("tests")}`});
    expect(app.store.listMessages(id)).toEqual(before);
    expect(app.runManager.isRunning(id)).toBe(true);
    expect(app.runManager.listRuns()[0].queue).toEqual([]);
    expect(calls).toHaveLength(0);
    release.resolve();
    await stream.text();
  } finally { release.resolve(); await app.close(); }
});

test("plugin and command requests recheck closing after delayed bodies", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "videcy-closing-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  const gate = Promise.withResolvers<void>();
  const requests = [["plugins/p/enabled","PUT"], ["plugins/p/config","PUT"], ["plugins/verify","POST"], ["commands/help","POST"]];
  const delayed = requests.map(([path, method]) => app.fetch(new Request("http://localhost/api/" + path, {
    method, body:new ReadableStream({async start(controller) {
      await gate.promise;
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
    }}),
  })));
  await app.close();
  gate.resolve();
  try {
    for (const res of await Promise.all(delayed)) expect(res.status).toBe(503);
    for (const [path,method] of requests) expect((await pluginRequest(app, path, {}, method)).status).toBe(503);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("app.close finishes cleanup after a hung plugin disposable", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "videcy-dispose-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  let cleaned = false;
  try {
    await app.kernel.mountPlugin({name:"slow",setup(ctx) {
      ctx.effect(() => () => { cleaned = true; });
      ctx.effect(() => () => new Promise<void>(() => {}));
    }});
    await app.close();
    expect(cleaned).toBe(true);
    expect(await app.kernel.listBackends()).toEqual([]);
  } finally { rmSync(dir, {recursive:true, force:true}); }
}, 8000);

test("app.close waits for in-flight watch setup and refuses late registration", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-watch-shutdown-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:true});
  const probe = {started:Promise.withResolvers<void>(), release:Promise.withResolvers<void>(), disposed:0};
  const loaded: string[] = [];
  await app.kernel.mountPlugin({name:"control", setup(ctx) { ctx.provideService("probe",probe); }});
  app.kernel.on("plugin:loaded", p => loaded.push(p.name));
  try {
    await Bun.write(resolve(dir,"late.ts"),`export default {
      name:"late", async setup(ctx) {
        const probe=ctx.getService("probe");
        probe.started.resolve();
        await probe.release.promise;
        ctx.effect(() => () => { probe.disposed++; });
        ctx.registerCommand({name:"late",description:"",run:()=>"late"});
      }
    }`);
    await probe.started.promise;
    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await Bun.sleep(20);
    const early = closed;
    probe.release.resolve();
    await closing;
    await Bun.sleep(10);
    expect(early).toBe(false);
    expect(probe.disposed).toBe(1);
    expect(loaded).toEqual([]);
    expect(app.kernel.listCommands()).toEqual([]);
    expect(app.kernel.listPlugins()).toEqual([]);
    await expect(app.pluginHost.loadFile(resolve(dir,"late.ts"))).rejects.toThrow(/closed/i);
  } finally { probe.release.resolve(); rmSync(dir,{recursive:true,force:true}); }
});

test("workspace badge tolerates JSON objects and blank strings", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-badge-"));
  await Bun.write(resolve(dir,"widget.ts"),Bun.file(resolve("plugins/workspace-widget.ts")));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  try {
    for (const badge of [{color:"blue"}, "   ", null, 42, ["red"]]) {
      const result = await pluginRequest(app,"plugins/user:workspace-widget/config",{config:{badge}});
      expect(result.status).toBe(200);
      const response = await app.fetch(new Request("http://localhost/api/widgets"));
      expect((await response.json()).widgets[0].payload.badge).toBe("LIVE");
    }
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("plugin called file supports settings alongside the source file route", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-file-routing-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  try {
    const put = (path:string, body:unknown) => pluginRequest(app,"plugins/file/"+path,body);
    expect((await put("example.ts",{source:'export default {name:"file", setup() {}}'})).status).toBe(200);
    expect((await put("enabled",{enabled:false})).status).toBe(200);
    expect((await put("config",{config:{x:1}})).status).toBe(200);
    expect(app.pluginHost.isDisabled("file")).toBe(true);
    expect(app.pluginHost.getPluginConfig("file")).toEqual({x:1});
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("disabled syntax errors remain visible without breaking config or enable API", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-disabled-broken-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  const put = (path:string,body:unknown) => pluginRequest(app,"plugins/"+path,body);
  try {
    const source = 'export default {name:"broken",setup(ctx){ctx.provideService("running",true)}}';
    await put("file/example.ts",{source});
    await put("broken/enabled",{enabled:false});
    const save = await put("file/example.ts",{source:"export default {",rollbackOnError:false});
    expect((await save.json()).status).toMatchObject({name:"broken",status:"disabled",error:expect.any(String)});
    const result = await put("broken/config",{config:{x:1}});
    expect(result.status).toBe(200);
    expect((await result.json()).status.status).toBe("disabled");
    expect(app.pluginHost.isDisabled("broken")).toBe(true);
    expect(app.kernel.getService("running")).toBeUndefined();
    expect((await put("file/example.ts",{source})).status).toBe(200);
    expect((await put("broken/enabled",{enabled:true})).status).toBe(200);
    expect(app.kernel.getService("running")).toBe(true);
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("verify endpoint separates invalid requests from failed dry runs and forwards draft config", async () => {
  const {app} = await fixture();
  const verify = (body: unknown) => pluginRequest(app, "plugins/verify", body, "POST");
  const draft = {filename:"demo.ts", source:`export default {
    name:"demo", dependencies:["missing"], setup(ctx){if (!ctx.getConfig().enabled) throw Error("not enabled")}
  }`};
  try {
    for (const body of ["{bad", [], {}, {filename:"x.ts"}, {source:""}, {...draft,source:1},
      ...[null, [], false, 1, "x"].map(config => ({...draft,config}))]) {
      expect((await verify(body)).status).toBe(400);
    }
    const failed = await verify(draft);
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ok:false, pluginName:"demo", error:"not enabled", missingDependencies:["missing"]});
    const ok = await verify({...draft,config:{enabled:true}});
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ok:true, pluginName:"demo", missingDependencies:["missing"]});
    expect(app.kernel.listPlugins().some(p => p.name === "demo")).toBe(false);
  } finally { await app.close(); }
});

test("command sessionId rejects non-strings before looking up the session", async () => {
  const {app} = await fixture();
  try {
    for (const sessionId of [123, null, {}, [], false, "missing"]) {
      const res = await pluginRequest(app,"commands/help",{sessionId},"POST");
      expect(res.status).toBe(sessionId === "missing" ? 404 : 400);
    }
  } finally { await app.close(); }
});

test("local skills discover project-first Markdown, configured roots and symlinked skill directories", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(),"videcy-skills-"));
  const {app} = await fixture();
  const project = resolve(cwd,".videcy/skills");
  const {id} = app.store.createSession({cwd,backendId:"test:a"});
  const command = async (name: string, args = "") => {
    const res = await pluginRequest(app,"commands/" + name,{args,sessionId:id},"POST");
    expect(res.status).toBe(200);
    return (await res.json()).output as string;
  };
  try {
    expect(await command("skills")).toContain(project);
    const path = resolve(project,"local/SKILL.md");
    await Bun.write(path,"\uFEFF---\r\nname: 'my-skill'\r\ndescription: >\r\n  Folded\r\n  summary\r\n---\r\nLocal instructions\r\nStep 2");
    await Bun.write(resolve(project,".hidden/SKILL.md"),"Hidden");
    await Bun.write(resolve(project,"bad name/SKILL.md"),"Bad name");
    await Bun.write(resolve(cwd,"extra/my-skill/SKILL.md"),"Shadow");
    await Bun.write(resolve(cwd,"extra/plain/SKILL.md"),"\nPlain summary\nMore text");
    await Bun.write(resolve(cwd,"extra/fallback/SKILL.md"),'---\nname: invalid name\ndescription: "Quoted"\n---\nFallback body');
    await Bun.write(resolve(cwd,"linked/SKILL.md"),'---\nname: "link"\ndescription: |\n  Line one\n  Line two\n---\nLinked instructions');
    symlinkSync(resolve(cwd,"linked"),resolve(project,"symlink"),"dir");
    symlinkSync(resolve(cwd,"missing"),resolve(project,"broken"),"dir");
    expect(await command("skills")).not.toContain("$plain");
    const status = await app.pluginHost.setPluginConfig("user:local-skills",{
      dirs:[null, 7, "", "missing", "extra", resolve(cwd,"extra"), ".videcy/skills"],
    });
    expect(status.status).toBe("loaded");
    const list = await command("skills");
    for (const text of ["$my-skill","Folded summary","$plain","Plain summary","$fallback","Quoted","$link","Line one\nLine two"]) {
      expect(list).toContain(text);
    }
    expect(list.match(/\$my-skill/g)).toHaveLength(1);
    expect(list).not.toMatch(/Hidden|Bad name|Shadow/);
    const detail = await command("skill","$my-skill");
    expect(detail).toContain(path);
    expect(detail).toContain("Local instructions\nStep 2");
    expect(detail).toContain("Folded summary");
    expect(await command("skill","my-skill")).toBe(detail);
    expect(await command("skill","plain")).toContain("More text");
    expect(await command("skill")).toContain("/skill <name>");
    const missing = await command("skill","unknown");
    expect(missing).toContain("unknown");
    expect(missing).toContain("$plain");
    const slash = await api(app,id + "/run",{prompt:"/skill $my-skill"});
    expect(await slash.text()).toContain("Local instructions");
    await Bun.write(path,"Updated without reload");
    expect(await command("skill","local")).toContain("Updated without reload");
  } finally { await app.close(); rmSync(cwd,{recursive:true,force:true}); }
});

test("local skills inject only exact references, once each in prompt order after system-prompt", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(),"videcy-inject-"));
  const {app,calls} = await fixture();
  const {id} = app.store.createSession({cwd,backendId:"test:a"});
  const injected: unknown[] = [];
  try {
    await Bun.write(resolve(cwd,".videcy/skills/my-skill/SKILL.md"),"---\ndescription: Demo\n---\nRun this");
    await Bun.write(resolve(cwd,".videcy/skills/next/SKILL.md"),"Next steps");
    await app.kernel.mountPlugin({name:"observations",setup(ctx) {
      ctx.onAfterRun(({metadata}) => { injected.push(metadata.injectedSkills); });
    }});
    const run = async (prompt:string) => {
      const text = await (await api(app,id + "/run",{prompt})).text();
      expect(text).not.toContain("beforeRun hook failed");
      return calls.at(-1)!.systemPrompt;
    };
    const base = await run("normal");
    expect(base).toContain("Videcy");
    expect(await run("$100 $HOME foo$my-skill $$my-skill $my-skill-extra")).toBe(base);
    expect(injected.at(-1)).toBeUndefined();
    const tag = '<skill name="my-skill">\nRun this\n</skill>';
    for (const prompt of ["$my-skill","请用$my-skill审查","Use $my-skill."]) {
      expect(await run(prompt)).toBe(base + "\n\n" + tag);
      expect(injected.at(-1)).toEqual(["my-skill"]);
    }
    expect(await run("$next $my-skill $next $my-skill.")).toBe(
      base + '\n\n<skill name="next">\nNext steps\n</skill>\n\n' + tag);
    expect(injected.at(-1)).toEqual(["next","my-skill"]);
  } finally { await app.close(); rmSync(cwd,{recursive:true,force:true}); }
});

test("smart router registers no hook for empty or invalid rules, including after config reload", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-router-"));
  await Bun.write(resolve(dir,"smart-router.ts"),Bun.file(resolve("plugins/smart-router.ts")));
  const app = await createVidecyApp({cwd:dir,pluginsDir:dir,dbPath:":memory:",watchPlugins:false});
  const set = (rules: unknown) => app.pluginHost.setPluginConfig("user:smart-router",{rules});
  const routes = async () => (await (await pluginRequest(app,"commands/routes",{},"POST")).json()).output;
  try {
    expect(app.kernel.hasBeforeRunHooks).toBe(false);
    expect(await routes()).toMatch(/no .*rules/i);
    expect((await set([{targetBackendId:"local:harness"}])).status).toBe("loaded");
    expect(app.kernel.hasBeforeRunHooks).toBe(true);
    expect((await set([])).status).toBe("loaded");
    expect(app.kernel.hasBeforeRunHooks).toBe(false);
    const targetBackendId = "local:harness";
    for (const rules of [null, "bad", [null, [], {}, {targetBackendId:" "}, {targetBackendId, branchOnly:1},
      {targetBackendId,presetId:false}, {targetBackendId,match:1}, {targetBackendId,match:"[unclosed"},
      {targetBackendId,targetModel:3}]]) {
      expect((await set(rules)).status).toBe("loaded");
      expect(app.kernel.hasBeforeRunHooks).toBe(false);
      expect(await routes()).toMatch(/invalid/i);
    }
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("smart router honors order, branches and presets with actual source in SSE and SQLite", async () => {
  const {app,calls} = await fixture();
  const {id} = app.store.createSession({cwd:process.cwd(),backendId:"test:a",model:"old"});
  const matched: unknown[] = [];
  const run = async (sessionId: string, prompt: string, backendId: string, model: string, presetId?: string) => {
    const response = await api(app,sessionId+"/run",{prompt,presetId});
    expect(response.status).toBe(200);
    const events = frames(await response.text());
    expect(events.filter(e => e.type === "source")).toEqual([{type:"source",backendId,model}]);
    expect(events.some(e => e.type === "error" || (e.type === "status" && e.message.includes("hook failed")))).toBe(false);
    expect(calls.at(-1)).toMatchObject({backendId,prompt});
    expect(app.store.listMessages(sessionId).at(-1)).toMatchObject({role:"assistant",backendId,model,content:"reply "+prompt});
  };
  try {
    await app.kernel.mountPlugin({name:"test:target", setup(ctx) {
      ctx.registerBackend({id:"test:target",name:"target",kind:"local",description:"",defaultModel:"target-default",
        available:()=>true, async run(req,emit) {
          calls.push(req);
          emit({type:"text_delta",text:"reply " + req.prompt});
          emit({type:"done"});
        }});
      ctx.onAfterRun(({metadata}) => { matched.push(metadata.matchedRoute); });
    }});
    await run(id,"code","test:a","old");
    const targetBackendId = "test:target";
    const status = await app.pluginHost.setPluginConfig("user:smart-router",{rules:[
      {id:"broken",match:"[unclosed",targetBackendId},
      {id:"absent",match:"^skip",targetBackendId:"missing"},
      {id:"branch",branchOnly:true,match:"^fork",targetBackendId,targetModel:"child"},
      {id:"reviewer",presetId:"review",targetBackendId,targetModel:"review-model"},
      {id:"same",match:"^same",targetBackendId,targetModel:"old"},
      {id:"code",match:"^(code|skip)",targetBackendId},
      {id:"later",match:"code",targetBackendId:"test:b"},
    ]});
    expect(status.status).toBe("loaded");
    const routes = (await (await pluginRequest(app,"commands/routes",{},"POST")).json()).output;
    for (const text of ["broken","[unclosed","branchOnly","^fork","presetId","review","review-model","test:target","unregistered"]) {
      expect(routes).toContain(text);
    }
    await run(id,"skip code","test:a","old");
    expect(matched.at(-1)).toBeUndefined();
    await run(id,"code now","test:target","target-default");
    expect(calls.at(-1)?.model).toBeUndefined();
    expect(matched.at(-1)).toBe("code");
    await run(id,"same name","test:target","old");
    expect(calls.at(-1)?.model).toBe("old");
    await run(id,"fork","test:a","old","plan");
    await run(id,"check","test:target","review-model","review");
    expect(calls.at(-1)?.model).toBe("review-model");
    const child = app.store.branchSession(id,app.store.listMessages(id).at(-1)!.id,"test:a");
    if (typeof child === "string") throw Error(child);
    await run(child.id,"fork code","test:target","child");
    expect(matched.at(-1)).toBe("branch");
    expect(app.store.getSession(id)).toMatchObject({backendId:"test:a",model:"old"});
    const slash = await api(app,id+"/run",{prompt:"/routes"});
    expect(await slash.text()).toContain("review-model");
  } finally { await app.close(); }
});

test("in-flight verify leaves the host queue free and returns 503 if closed during setup", async () => {
  const dir = mkdtempSync(resolve(tmpdir(),"videcy-verify-close-"));
  const app = await createVidecyApp({cwd:dir,pluginsDir:resolve(dir,"plugins"),dbPath:":memory:",watchPlugins:false});
  const gateFile = resolve(dir,"gate.mjs");
  await Bun.write(gateFile,"export const started = Promise.withResolvers(); export const release = Promise.withResolvers();");
  const { started, release } = await import(gateFile);
  const verifying = pluginRequest(app,"plugins/verify",{
    filename:"pending.ts",
    source:`import {started,release} from ${JSON.stringify(gateFile)};
      export default {name:"pending",async setup(){started.resolve();await release.promise}}`,
  },"POST");
  try {
    await started.promise;
    const saved = await app.pluginHost.saveAndReloadPlugin("live.ts",'export default {name:"live",setup(){}}');
    expect(saved.status.status).toBe("loaded");
    await app.close();
    release.resolve();
    expect((await verifying).status).toBe(503);
  } finally { release.resolve(); rmSync(dir,{recursive:true,force:true}); }
});

test("local skills reserve numeric and environment-like names for explicit commands", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(),"videcy-dollar-"));
  const {app,calls} = await fixture();
  const {id} = app.store.createSession({cwd,backendId:"test:a"});
  try {
    for (const name of ["100","HOME","PATH_2","MixedCase"]) {
      await Bun.write(resolve(cwd,".videcy/skills",name,"SKILL.md"),"Instructions for " + name);
      const response = await pluginRequest(app,"commands/skill",{sessionId:id,args:"$"+name},"POST");
      expect((await response.json()).output).toContain("Instructions for " + name);
    }
    const turn = async (prompt: string) => {
      await (await api(app,id+"/run",{prompt})).text();
      return calls.at(-1)!.systemPrompt;
    };
    const base = await turn("no references");
    expect(await turn("$100 $HOME $PATH_2 $100. $HOME.")).toBe(base);
    expect(await turn("$HOME $MixedCase $100")).toBe(base + '\n\n<skill name="MixedCase">\nInstructions for MixedCase\n</skill>');
  } finally { await app.close(); rmSync(cwd,{recursive:true,force:true}); }
});

test("local skills preserve Markdown indentation and decode quoted descriptions", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(),"videcy-markdown-"));
  const {app,calls} = await fixture();
  const {id} = app.store.createSession({cwd,backendId:"test:a"});
  const body = "    first line\n    second line  ";
  try {
    for (const [name,scalar,expected] of [
      ["single", "'don''t trim'", "don't trim"],
      ["double", String.raw`"say \"hi\" at C:\\src"`, 'say "hi" at C:\\src'],
    ]) {
      const source = "---\ndescription: " + scalar + "\n---\n  \n\n" + body + "\n\t\n";
      await Bun.write(resolve(cwd,".videcy/skills",name,"SKILL.md"),source);
      const res = await pluginRequest(app,"commands/skill",{sessionId:id,args:name},"POST");
      const {output} = await res.json();
      expect(output).toContain(expected);
      expect(output.endsWith("\n\n" + body)).toBe(true);
    }
    await (await api(app,id+"/run",{prompt:"$single"})).text();
    expect(calls.at(-1)?.systemPrompt).toContain('<skill name="single">\n' + body + '\n</skill>');
  } finally { await app.close(); rmSync(cwd,{recursive:true,force:true}); }
});

test("Markdown export validates includeTrace before lookup and refuses requests after shutdown", async () => {
  const {app} = await fixture();
  const get = (query: string) => app.fetch(new Request("http://localhost/api/sessions/missing/export" + query));
  try {
    for (const query of ["?includeTrace=", "?includeTrace=true", "?includeTrace=2",
      "?includeTrace=1&includeTrace=1", "?includeTrace=0&includeTrace=1"]) {
      expect((await get(query)).status).toBe(400);
    }
    expect((await get("")).status).toBe(404);
  } finally { await app.close(); }
  expect((await get("?includeTrace=")).status).toBe(503);
});

test("Markdown export rejects malformed session encoding after shutdown and query checks", async () => {
  const {app} = await fixture();
  const get = (id:string,query = "") => app.fetch(new Request("http://localhost/api/sessions/"+id+"/export"+query));
  try {
    const invalidQuery = await get("%","?includeTrace=true");
    expect(invalidQuery.status).toBe(400);
    expect(await invalidQuery.json()).toEqual({error:"Invalid includeTrace"});
    for (const id of ["%", "%ZZ", "%E0%A4"]) expect((await get(id)).status).toBe(400);
    expect((await get("%25")).status).toBe(404);
  } finally { await app.close(); }
  expect((await get("%","?includeTrace=true")).status).toBe(503);
});

test("Markdown export returns safe attachment headers, optional traces and live parent title", async () => {
  const {app} = await fixture();
  try {
    const {id} = app.store.createSession({cwd:"/tmp",backendId:"test:a",title:"parent"});
    const reply = app.store.appendMessage({sessionId:id,role:"assistant",content:"正文",meta:{
      thinking:"secret",toolCalls:[{id:"t",name:"read",status:"ok",input:"input",output:"result"}],durationMs:42,
    }});
    const child = app.store.branchSession(id,reply.id,"test:b");
    if (typeof child === "string") throw new Error(child);
    app.store.updateSession(id,{title:"renamed parent"});
    app.store.updateSession(child.id,{title:"../中文\r\nX-Evil: \"';\\"});
    const get = (query = "") => app.fetch(new Request("http://localhost/api/sessions/"+child.id+"/export"+query));
    const short = child.id.slice(0,8);
    for (const query of ["","?includeTrace=1","?includeTrace=0"]) {
      const res = await get(query);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.has("x-evil")).toBe(false);
      expect(res.headers.get("content-disposition")).toBe(
        `attachment; filename="videcy-session-${short}.md"; filename*=UTF-8''%E4%B8%AD%E6%96%87X-Evil-${short}.md`);
      const text = await res.text();
      for (const part of ["正文","42 ms","renamed parent",id,"继承 1"]) expect(text).toContain(part);
      for (const part of ["<details>","secret","result"]) expect(text.includes(part)).toBe(query !== "?includeTrace=0");
    }
    app.store.deleteSession(id);
    const orphan = await (await get()).text();
    expect(orphan).toContain(id);
    expect(orphan).not.toContain("renamed parent");
  } finally { await app.close(); }
});

test("Markdown export reads persisted messages while a run and queued request stay intact", async () => {
  const {app,id,run,started,enqueue,release,get} = await controlledRuns();
  try {
    const response = await run("in progress");
    await started;
    expect((await enqueue("next")).status).toBe(202);
    const runs = app.runManager.listRuns();
    expect(runs[0]!.running).toBe(true);
    expect(runs[0]!.queue).toHaveLength(1);
    const messages = app.store.listMessages(id);
    const res = await get("sessions/"+id+"/export");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("in progress");
    expect(app.store.listMessages(id)).toEqual(messages);
    expect(app.runManager.listRuns()).toEqual(runs);
    release.resolve();
    await response.text();
  } finally { release.resolve(); await app.close(); }
});

test("GET /api/sessions/search validates query parameters, clamps limit, filters cwd/archived and returns hits", async () => {
  const { app } = await fixture();
  const search = (qs = "") => app.fetch(new Request("http://localhost/api/sessions/search" + qs));
  try {
    // Empty query returns 200 with empty hits
    const emptyRes = await search("?q=%20%20");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    expect(await emptyRes.json()).toEqual({ query: "", hits: [] });

    // Query > 200 chars -> 400
    const longRes = await search("?q=" + "a".repeat(201));
    expect(longRes.status).toBe(400);
    expect(await longRes.json()).toEqual({ error: "Search query too long (max 200 characters)" });

    // Invalid limit -> 400
    for (const bad of ["0", "-1", "abc", "1.5", ""]) {
      const res = await search(`?q=hello&limit=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid limit" });
    }

    // Invalid archived -> 400
    const badArchived = await search("?q=hello&archived=deleted");
    expect(badArchived.status).toBe(400);
    expect(await badArchived.json()).toEqual({ error: "Invalid archived filter" });

    // Seed sessions across cwds and archived state
    const s1 = app.store.createSession({ cwd: "/nonexistent/work-a", backendId: "test:a", title: "Alpha" });
    const s2 = app.store.createSession({ cwd: "/nonexistent/work-b", backendId: "test:b", title: "Beta" });
    const m1 = app.store.appendMessage({ sessionId: s1.id, role: "assistant", content: "UniqueSearchToken inside s1" });
    app.store.appendMessage({ sessionId: s2.id, role: "user", content: "UniqueSearchToken inside archived s2" });
    app.store.updateSession(s2.id, { archived: true });

    // Default archived=all returns both
    const allRes = await search("?q=UniqueSearchToken&limit=999");
    expect(allRes.status).toBe(200);
    const allData = await allRes.json() as { query: string; hits: Array<Record<string, unknown>> };
    expect(allData.query).toBe("UniqueSearchToken");
    expect(allData.hits).toHaveLength(2);
    const hit1 = allData.hits.find(h => h.sessionId === s1.id)!;
    expect(hit1.matchKind).toBe("message");
    expect(hit1.messageId).toBe(m1.id);
    expect(hit1.role).toBe("assistant");
    expect(hit1.snippet).toBe("UniqueSearchToken inside s1");

    // Filter by archived=active & non-existent cwd
    const activeRes = await search("?q=UniqueSearchToken&archived=active");
    expect(((await activeRes.json()) as { hits: Array<{ sessionId: string }> }).hits.map(h => h.sessionId)).toEqual([s1.id]);

    const cwdRes = await search("?q=UniqueSearchToken&cwd=" + encodeURIComponent("/nonexistent/work-b"));
    expect(((await cwdRes.json()) as { hits: Array<{ sessionId: string }> }).hits.map(h => h.sessionId)).toEqual([s2.id]);
  } finally {
    await app.close();
  }
});

test("GET /api/plugins exposes pluginName ownership for commands, presets, widgets, routes and tools", async () => {
  const { app } = await fixture();
  try {
    await app.kernel.mountPlugin({
      name: "user:omni",
      setup(ctx) {
        ctx.registerCommand({ name: "omni-cmd", description: "cmd desc", run: () => "ok" });
        ctx.registerPreset({ id: "omni-preset", name: "Omni Preset", instructions: "be helpful" });
        ctx.registerWidget({ id: "omni-widget", title: "Omni Widget", slot: "header", render: () => ({ badge: "ok" }) });
        ctx.registerRoute({ method: "GET", path: "/status", handler: () => Response.json({ ok: true }) });
        ctx.registerTool({
          name: "omni_tool",
          description: "tool desc",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          execute: () => "done",
        });
      },
    });
    const res = await app.fetch(new Request("http://localhost/api/plugins"));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      commands: Array<{ name: string; description: string; pluginName?: string }>;
      presets: Array<{ id: string; name: string; pluginName?: string }>;
      widgets: Array<{ id: string; title: string; slot: string; pluginName?: string }>;
      routes: Array<{ method: string; fullPath: string; pluginName: string }>;
      tools: Array<{ name: string; pluginName: string }>;
    };
    expect(data.commands).toContainEqual({ name: "omni-cmd", description: "cmd desc", pluginName: "user:omni" });
    expect(data.presets.find((p) => p.id === "omni-preset")?.pluginName).toBe("user:omni");
    expect(data.widgets).toContainEqual({ id: "omni-widget", title: "Omni Widget", slot: "header", pluginName: "user:omni" });
    expect(data.routes.some((r) => r.pluginName === "user:omni" && r.fullPath === "/api/ext/user:omni/status")).toBe(true);
    expect(data.tools.some((t) => t.pluginName === "user:omni" && t.name === "omni_tool")).toBe(true);

    await app.kernel.unmountPlugin("user:omni");
    const after = (await (await app.fetch(new Request("http://localhost/api/plugins"))).json()) as typeof data;
    expect(after.commands.some((c) => c.name === "omni-cmd")).toBe(false);
    expect(after.presets.some((p) => p.id === "omni-preset")).toBe(false);
    expect(after.widgets.some((w) => w.id === "omni-widget")).toBe(false);
  } finally {
    await app.close();
  }
});

test("JSON session export and import preserve full data, enforce limits/schema, isolate IDs and handle cwd fallback", async () => {
  const { app } = await fixture();
  const exportReq = (id: string, qs = "") => app.fetch(new Request(`http://localhost/api/sessions/${id}/export${qs}`));
  const importReq = (body: string, headers?: Record<string, string>) =>
    app.fetch(new Request("http://localhost/api/sessions/import", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    }));
  try {
    // Format validation runs before includeTrace & lookup
    for (const qs of ["?format=xml", "?format=", "?format=md&format=json", "?format=xml&includeTrace=bad"]) {
      const bad = await exportReq("%", qs);
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "Invalid format" });
    }

    // Seed session with branch, groupName, archivedAt and full trace meta
    const parent = app.store.createSession({ cwd: process.cwd(), backendId: "test:a", model: "m-a", title: "Root", groupName: "Alpha" });
    app.store.appendMessage({ sessionId: parent.id, role: "user", content: "hello" });
    const reply = app.store.appendMessage({
      sessionId: parent.id,
      role: "assistant",
      content: "world",
      backendId: "test:a",
      model: "m-a",
      meta: {
        thinking: "internal",
        toolCalls: [{ id: "t1", name: "read", input: { f: "a" }, output: "ok", status: "ok" }],
        usage: { inputTokens: 12, outputTokens: 8, costUsd: 0.02 },
        durationMs: 33,
      },
    });
    const child = app.store.branchSession(parent.id, reply.id, "test:b");
    if (typeof child === "string") throw new Error(child);
    app.store.updateSession(child.id, { archived: true });

    // Export JSON with full trace
    const jsonRes = await exportReq(child.id, "?format=json");
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(jsonRes.headers.get("cache-control")).toBe("no-store");
    expect(jsonRes.headers.get("content-disposition")).toContain(`.json"`);
    const exportedText = await jsonRes.text();
    const exported = JSON.parse(exportedText) as {
      schemaVersion: number;
      exportedAt: number;
      session: { id: string; title: string; cwd: string; groupName?: string; archivedAt?: number; branch?: unknown };
      messages: Array<{ id: string; meta?: { thinking?: string; toolCalls?: unknown[]; durationMs?: number } }>;
    };
    expect(exported.schemaVersion).toBe(1);
    expect(typeof exported.exportedAt).toBe("number");
    expect(exported.session.id).toBe(child.id);
    expect(exported.session.groupName).toBe("Alpha");
    expect(exported.session.archivedAt).toBeGreaterThan(0);
    expect(exported.messages).toHaveLength(2);
    expect(exported.messages[1]!.meta?.thinking).toBe("internal");
    expect(exported.messages[1]!.meta?.toolCalls).toHaveLength(1);

    // Export JSON with includeTrace=0 strips thinking & toolCalls but preserves usage/durationMs
    const noTraceRes = await exportReq(child.id, "?format=json&includeTrace=0");
    expect(noTraceRes.status).toBe(200);
    const noTrace = (await noTraceRes.json()) as typeof exported;
    expect(noTrace.messages[1]!.meta?.thinking).toBeUndefined();
    expect(noTrace.messages[1]!.meta?.toolCalls).toBeUndefined();
    expect(noTrace.messages[1]!.meta?.durationMs).toBe(33);

    // Lossless import assigns new sessionId and messageIds without overwriting original
    const impRes = await importReq(exportedText);
    expect(impRes.status).toBe(201);
    const impData = (await impRes.json()) as {
      session: { id: string; title: string; cwd: string; groupName?: string; archivedAt?: number; branch?: unknown };
      importedMessages: number;
      cwdFallback: boolean;
    };
    expect(impData.cwdFallback).toBe(false);
    expect(impData.importedMessages).toBe(2);
    expect(impData.session.id).not.toBe(child.id);
    expect(impData.session.groupName).toBe("Alpha");
    expect(impData.session.archivedAt).toBe(exported.session.archivedAt);
    expect(impData.session.branch).toEqual(exported.session.branch);
    const importedMsgs = app.store.listMessages(impData.session.id);
    expect(importedMsgs).toHaveLength(2);
    expect(importedMsgs[0]!.id).not.toBe(exported.messages[0]!.id);
    expect(importedMsgs[1]!.id).not.toBe(exported.messages[1]!.id);
    expect(importedMsgs[1]!.meta?.thinking).toBe("internal");

    // Cross-machine nonexistent cwd falls back explicitly with cwdFallback: true
    const crossMachine = structuredClone(exported);
    crossMachine.session.cwd = "/definitely/nonexistent/videcy-cross-machine-dir";
    const fallbackRes = await importReq(JSON.stringify(crossMachine));
    expect(fallbackRes.status).toBe(201);
    const fallbackData = (await fallbackRes.json()) as typeof impData;
    expect(fallbackData.cwdFallback).toBe(true);
    expect(fallbackData.session.cwd).toBe(process.cwd());

    // Regular file path as cwd also triggers cwdFallback: true
    const fileCwdPayload = structuredClone(exported);
    fileCwdPayload.session.cwd = resolve(process.cwd(), "package.json");
    const fileCwdRes = await importReq(JSON.stringify(fileCwdPayload));
    expect(fileCwdRes.status).toBe(201);
    const fileCwdData = (await fileCwdRes.json()) as typeof impData;
    expect(fileCwdData.cwdFallback).toBe(true);
    expect(fileCwdData.session.cwd).toBe(process.cwd());

    // Size limit: > 5 MiB returns 413 (Content-Length, body, and chunked stream without Content-Length)
    const oversizedHeader = await importReq("{}", { "Content-Length": String(5 * 1024 * 1024 + 1) });
    expect(oversizedHeader.status).toBe(413);
    const oversizedBody = await importReq("x".repeat(5 * 1024 * 1024 + 10));
    expect(oversizedBody.status).toBe(413);

    const totalChunks = 12;
    let chunksPulled = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksPulled >= totalChunks) {
          controller.close();
          return;
        }
        chunksPulled++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const chunkedRes = await app.fetch(
      new Request("http://localhost/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: chunkedStream,
      }),
    );
    expect(chunkedRes.status).toBe(413);
    expect(chunksPulled).toBeLessThan(totalChunks);

    // Invalid JSON and schema violations return 400
    const badPayloads = [
      "{not-json",
      "[]",
      JSON.stringify({ schemaVersion: 2, session: { title: "a", backendId: "b" }, messages: [] }),
      JSON.stringify({ schemaVersion: 1, session: { title: "   ", backendId: "b" }, messages: [] }),
      JSON.stringify({ schemaVersion: 1, session: { title: "a", backendId: "" }, messages: [] }),
      JSON.stringify({ schemaVersion: 1, session: { title: "a", backendId: "b", cwd: 123 }, messages: [] }),
      JSON.stringify({
        schemaVersion: 1,
        session: { title: "a", backendId: "b", branch: { parentId: "p", messageId: "m", inheritedCount: 2 } },
        messages: [{ role: "user", content: "only one" }],
      }),
      JSON.stringify({ schemaVersion: 1, session: { title: "a", backendId: "b" }, messages: [{ role: "admin", content: "x" }] }),
      JSON.stringify({ schemaVersion: 1, session: { title: "a", backendId: "b" }, messages: [{ role: "user", content: 123 }] }),
      JSON.stringify({ schemaVersion: 1, session: { title: "a", backendId: "b" }, messages: [{ role: "user", content: "x", meta: [] }] }),
    ];
    for (const payload of badPayloads) {
      expect((await importReq(payload)).status).toBe(400);
    }
  } finally {
    await app.close();
  }
  expect((await exportReq("x", "?format=json")).status).toBe(503);
  expect((await importReq("{}")).status).toBe(503);
});

test("PATCH /api/sessions/:id supports pinned and favorite flags and GET /api/sessions?favorite=1 filters favorites", async () => {
  const { app } = await fixture();
  try {
    const s1 = app.store.createSession({ title: "One", backendId: "test:a", cwd: process.cwd() });
    const s2 = app.store.createSession({ title: "Two", backendId: "test:a", cwd: process.cwd() });

    // Reject non-boolean pinned / favorite
    const badPin = await app.fetch(new Request(`http://local/api/sessions/${s1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: "yes" }),
    }));
    expect(badPin.status).toBe(400);

    const badFav = await app.fetch(new Request(`http://local/api/sessions/${s1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ favorite: 1 }),
    }));
    expect(badFav.status).toBe(400);

    // Pin & favorite s1
    const ok = await app.fetch(new Request(`http://local/api/sessions/${s1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: true, favorite: true }),
    }));
    expect(ok.status).toBe(200);
    const { session } = await ok.json();
    expect(session.pinnedAt).toBeTypeOf("number");
    expect(session.favorite).toBe(true);

    // GET /api/sessions orders pinned first
    const allRes = await app.fetch(new Request("http://local/api/sessions"));
    expect(allRes.status).toBe(200);
    const allData = await allRes.json();
    expect(allData.sessions[0].id).toBe(s1.id);
    expect(allData.sessions.map((s: { id: string }) => s.id)).toContain(s2.id);

    // GET /api/sessions?favorite=1 returns only favorites
    const favRes = await app.fetch(new Request("http://local/api/sessions?favorite=1"));
    expect(favRes.status).toBe(200);
    const favData = await favRes.json();
    expect(favData.sessions.map((s: { id: string }) => s.id)).toEqual([s1.id]);
  } finally {
    await app.close();
  }
});

test("compact validates HTTP options, locks external commands and excludes same-turn slash command", async () => {
  const {app,id,run,started,release,calls} = await controlledRuns();
  const compact = (body:unknown) => pluginRequest(app,"sessions/"+id+"/compact",body,"POST");
  const command = (args:string) => pluginRequest(app,"commands/compact",{sessionId:id,args},"POST");
  try {
    for (const body of ["{",{keepRecent:-1},{keepRecent:51},{keepRecent:1.2},{focus:9},{focus:"a".repeat(501)}])
      expect((await compact(body)).status).toBe(400);
    expect((await command("keep=no")).status).toBe(400);
    expect((await api(app,"missing/compact",{})).status).toBe(404);
    const first = await run("start");
    await started;
    expect((await compact({})).status).toBe(409);
    expect((await command("")).status).toBe(409);
    release.resolve();
    await first.text();
    await (await run("/compact keep=1 hello")).text();
    await (await run("query",{backendId:"test:a"})).text();
    expect(calls[0]!.history.map(m=>m.role)).toEqual(["system","assistant","assistant"]);
    expect(calls[0]!.history[0]!.meta?.compaction).toMatchObject({focus:"hello"});
    expect(await (await compact({keepRecent:0})).json()).toMatchObject({compacted:true});
    expect(await (await compact({})).json()).toMatchObject({compacted:false});
    expect(await (await run("next",{backendId:"local:harness"})).text()).toContain("History turns**: 1");
  } finally { await app.close(); }
});

test("steer validates before abort, persists partial reply and hands off serially before FIFO", async () => {
  const {app,id,run,enqueue,started,calls} = await controlledRuns();
  const done = Promise.withResolvers<void>();
  const order:string[] = [];
  app.runManager.on("run:start",()=>order.push("start"));
  app.runManager.on("run:end",()=>{
    order.push("end");
    if (order.length===8) done.resolve();
  });
  try {
    const first = await run("first");
    const req = await started;
    await enqueue("Q1");
    await enqueue("Q2");
    await app.kernel.mountPlugin({name:"test:preset",setup(ctx) {
      ctx.registerPreset({id:"only-b",name:"B",backendId:"test:b",instructions:""});
    }});
    for (const patch of [{prompt:" "},{presetId:"only-b"},{backendId:"missing"},{enqueue:true},{enqueue:"true"},{steer:1}]) {
      expect((await run("bad",{steer:true,...patch})).status).toBe(400);
      expect(req.signal.aborted).toBe(false);
    }
    const next = await run("S1",{steer:true,backendId:"test:a"});
    expect(next.status).toBe(202);
    const data = await next.json();
    expect(data).toMatchObject({steered:true,queued:true,cancelledRunId:first.headers.get("X-Videcy-Run-Id")});
    expect(data.queue.map((item:{prompt:string})=>item.prompt)).toEqual(["S1","Q1","Q2"]);
    expect(req.signal.aborted).toBe(true);
    await done.promise;
    expect(order).toEqual(["start","end","start","end","start","end","start","end"]);
    expect(app.store.listMessages(id)[1]).toMatchObject({content:"first!",meta:{finishReason:"aborted"}});
    expect(calls.map(r=>r.prompt)).toEqual(["S1","Q1","Q2"]);
    const idle = await run("idle",{steer:true});
    expect(idle.status).toBe(200);
    expect(idle.headers.get("content-type")).toContain("text/event-stream");
    expect(await idle.text()).toContain("reply idle");
  } finally { await app.close(); }
});

test("two steers plus reentrant run:end steer retain all turns in handoff gap", async () => {
  const {app,id,run,enqueue,started,calls} = await controlledRuns();
  const steer = (prompt:string) => app.runManager.submit({sessionId:id,backendId:"test:a",prompt,steer:true});
  const done = Promise.withResolvers<void>();
  const results:unknown[] = [];
  try {
    await run("first");
    await started;
    await enqueue("tail");
    app.runManager.on("run:end",()=>{
      if (!results.length) results.push(steer("gap"));
      if (calls.length===4) done.resolve();
    });
    expect(steer("one").kind).toBe("steered");
    expect(steer("two").kind).toBe("steered");
    await done.promise;
    expect(results[0]).toMatchObject({kind:"steered",cancelledRunId:null});
    expect(calls.map(r=>r.prompt)).toEqual(["gap","two","one","tail"]);
    expect(app.runManager.listRuns()).toEqual([]);
  } finally { await app.close(); }
});

test("side-chat reads compact context during a main run without hooks, usage, session or run mutations", async () => {
  const {app,id,run,started,calls} = await controlledRuns();
  const side = (body:unknown) => api(app,id+"/side-chat",body);
  try {
    for (let i=0;i<6;i++) app.store.appendMessage({sessionId:id,role:"user",content:"prior-"+i});
    app.store.compactSession(id,{keepRecent:1});
    await run("busy");
    const req = await started;
    let hooks = 0;
    await app.kernel.mountPlugin({name:"test:side-hooks",setup(ctx){
      ctx.onBeforeRun(()=>{hooks++;});
      ctx.onAfterRun(()=>{hooks++;});
    }});
    const state = () => [app.store.getSession(id),app.store.listMessages(id),app.store.getUsageStats(),app.runManager.listRuns()];
    const before = state();
    const body = {prompt:"question",backendId:"test:a",history:[{role:"user",content:"earlier"}]};
    const response = await side(body);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Videcy-Side-Chat-Context-Count")).toBe("3");
    expect(frames(await response.text())).toContainEqual({type:"text_delta",text:"reply question"});
    expect(calls[0]!.sessionId).toBe("sidechat:"+id);
    expect(calls[0]!.systemPrompt).toContain("prior-5");
    expect(calls[0]!.history).toMatchObject(body.history);
    for (const patch of [{contextLimit:0},{includeContext:false}]) {
      const empty = await side({...body,...patch});
      expect(empty.headers.get("X-Videcy-Side-Chat-Context-Count")).toBe("0");
      await empty.text();
      expect(calls.at(-1)!.systemPrompt).not.toContain("prior-5");
    }
    for (const patch of [{prompt:" "},{prompt:"x".repeat(32001)},{backendId:"missing"},{model:1},{includeContext:null},
      {contextLimit:21},{contextLimit:1.5},{history:[{role:"system",content:"x"}]},{history:Array(21).fill(body.history[0])}])
      expect((await side({...body,...patch})).status).toBe(400);
    expect((await api(app,"missing/side-chat",body)).status).toBe(404);
    expect((await api(app,"%XX/side-chat",body)).status).toBe(400);
    expect(hooks).toBe(0);
    expect(req.signal.aborted).toBe(false);
    expect(state()).toEqual(before);
  } finally { await app.close(); }
});

test("side-chat aborts on reader cancellation, request abort and app.close and drains tasks", async () => {
  for (const mode of ["cancel","abort","close"]) {
    const {app,id,started} = await controlledRuns();
    const controller = new AbortController();
    const res = await app.fetch(new Request("http://localhost/api/sessions/"+id+"/side-chat",{
      method:"POST",signal:controller.signal,body:JSON.stringify({prompt:"hold"}),
    }));
    try {
      expect(res.status).toBe(200);
      const req = await started;
      expect(req.signal.aborted).toBe(false);
      if (mode==="cancel") await res.body!.cancel();
      if (mode==="abort") controller.abort();
      if (mode!=="close") expect(req.signal.aborted).toBe(true);
      if (mode==="abort") await res.text();
    } finally { await app.close(); }
    expect((await started).signal.aborted).toBe(true);
    if (mode==="close") await res.text();
  }
}, 2000);

test("invalid /compact on /run never reaches the selected backend", async () => {
  const {app,run,calls} = await controlledRuns();
  try {
    const response = await run("/compact keep=-1",{backendId:"test:a"});
    const stream = frames(await response.text());
    expect(calls).toHaveLength(0);
    expect(stream).toContainEqual({type:"done",finishReason:"plugin_short_circuit"});
    expect(JSON.stringify(stream)).toContain("0..50");
  } finally { await app.close(); }
});

test("compact rechecks the session lock after reading a slow request body", async () => {
  const {app,id,run,started} = await controlledRuns();
  const gate = Promise.withResolvers<void>();
  try {
    const pending = app.fetch(new Request("http://localhost/api/sessions/" + id + "/compact", {
      method:"POST", body:new ReadableStream({async start(controller) {
        await gate.promise;
        controller.enqueue(new TextEncoder().encode('{"keepRecent":0}'));
        controller.close();
      }}),
    }));
    await run("busy");
    const req = await started;
    gate.resolve();
    expect((await pending).status).toBe(409);
    expect(req.signal.aborted).toBe(false);
    expect(app.store.listMessages(id)).toHaveLength(1);
  } finally { gate.resolve(); await app.close(); }
});

test("side-chat redacts interleaved deltas, structured events and thrown provider errors", async () => {
  const { app } = await fixture();
  // The final "e" of " safe" must be released before the terminal error.
  const secret = "e" + crypto.randomUUID();
  const key = crypto.randomUUID();
  const numeric = 918347;
  try {
    expect((await pluginRequest(app, "settings/secrets/SIDE_TEST", {value:secret})).status).toBe(200);
    expect((await pluginRequest(app, "settings/secrets/USAGE_TEST", {value:String(numeric)})).status).toBe(200);
    expect((await pluginRequest(app, "settings/providers/api%3Aopenai", {apiKey:key})).status).toBe(200);
    const backendId = "test:side-replay";
    await app.kernel.mountPlugin({name:"test:side-replay",setup(ctx) {
      ctx.registerBackend({id:backendId, name:"Replay", kind:"local", description:"", available:()=>true,
        async run(_req, emit) {
          emit({type:"text_delta",text:"answer " + secret.slice(0,12)});
          emit({type:"thinking_delta",text:"idea "});
          emit({type:"text_delta",text:secret.slice(12)});
          emit({type:"thinking_delta",text:key.slice(0,10)});
          emit({type:"thinking_delta",text:key.slice(10)});
          emit({type:"text_delta",text:" safe"});
          emit({type:"status",message:secret});
          emit({type:"tool_call",id:key,name:"tool",input:{[secret]:[key,{value:secret}]}});
          emit({type:"tool_result",id:key,name:secret,output:"output "+key});
          emit({type:"usage",inputTokens:numeric,outputTokens:5});
          emit({type:"error",message:"reported "+secret});
          throw Error("thrown "+secret+" "+key);
        }});
    }});
    const {id} = app.store.createSession({backendId,cwd:"/tmp"});
    const response = await api(app,id+"/side-chat",{prompt:"test"});
    const raw = await response.text();
    const events = frames(raw);
    for (const value of [secret,key,String(numeric)]) expect(raw.includes(value)).toBe(false);
    const text = (kind:string) => events.filter(e=>e.type===kind).map(e=>e.text).join("");
    expect(text("text_delta")).toBe("answer [REDACTED] safe");
    expect(text("thinking_delta")).toBe("idea [REDACTED]");
    expect(events.find(e=>e.type==="tool_call").input).toEqual({"[REDACTED]":["[REDACTED]",{value:"[REDACTED]"}]});
    expect(events.find(e=>e.type==="tool_result").output).toBe("output [REDACTED]");
    expect(events.find(e=>e.type==="usage").outputTokens).toBe(5);
    expect(events.at(-2)).toEqual({type:"error",message:"thrown [REDACTED] [REDACTED]"});
    expect(events.at(-1)).toEqual({type:"done",finishReason:"error"});
  } finally { await app.close(); }
});

test("side-chat omits auto-generated title as well as history when snapshot is disabled", async () => {
  const {app,calls} = await fixture();
  try {
    const {id} = app.store.createSession({backendId:"test:a",cwd:"/tmp"});
    const marker = "private-first-turn";
    await (await api(app,id+"/run",{prompt:marker})).text();
    expect(app.store.getSession(id)?.title).toBe(marker);
    for (const options of [{includeContext:false},{contextLimit:0}]) {
      const response = await api(app,id+"/side-chat",{prompt:"isolated",...options});
      await response.text();
      expect(response.headers.get("X-Videcy-Side-Chat-Context-Count")).toBe("0");
      expect(calls.at(-1)!.systemPrompt).not.toContain(marker);
    }
  } finally { await app.close(); }
});

test("steer during synchronous queue:updated handoff runs before the reserved FIFO head", async () => {
  const {app,id,run,started,enqueue,release,calls} = await controlledRuns();
  const done = Promise.withResolvers<void>();
  let steered = false;
  try {
    const first = await run("R1");
    await started;
    await enqueue("Q1");
    await enqueue("Q2");
    app.runManager.on("queue:updated", ({queue}) => {
      if (!steered && queue.length === 1 && queue[0]!.prompt === "Q2") {
        steered = true;
        app.runManager.submit({sessionId:id,backendId:"test:a",prompt:"S1",steer:true});
      }
    });
    app.runManager.on("run:end", () => { if (calls.length===3) done.resolve(); });
    release.resolve();
    await first.text();
    await done.promise;
    expect(calls.map(c=>c.prompt)).toEqual(["S1","Q1","Q2"]);
    expect(app.store.listMessages(id).filter(m=>m.role==="user").map(m=>m.content)).toEqual(["R1","S1","Q1","Q2"]);
    expect(app.runManager.listRuns()).toEqual([]);
  } finally { await app.close(); }
}, 2000);

for (const [bin, mode] of [["codex", "cancel"], ["agy", "close"]] as const) {
  test("side-chat reaps SIGTERM-ignoring " + bin + " on " + mode, async () => {
    const { chmodSync } = await import("node:fs");
    const which = Bun.which;
    const dir = mkdtempSync(resolve(tmpdir(), "videcy-cli-stop-"));
    const {app} = await fixture();
    // Bun.which uses the startup PATH. Only redirect discovery to the real test executable.
    const lookup = spyOn(Bun,"which").mockImplementation((name,opts) =>
      which(name, name === bin ? {PATH:dir} : opts));
    let closed = false;
    try {
      const file = resolve(dir,bin);
      await Bun.write(file, "#!" + process.execPath + "\n" + [
        'process.on("SIGTERM", () => {});',
        'console.log(JSON.stringify({text:String(process.pid)}));',
        'setTimeout(() => process.exit(0), 3000);',
      ].join("\n"));
      chmodSync(file,0o755);
      expect(Bun.which(bin)).toBe(file);
      const {id} = app.store.createSession({backendId:"cli:"+bin,cwd:dir});
      const response = await api(app,id+"/side-chat",{prompt:"hold"});
      const reader = response.body!.getReader();
      let pid = 0;
      while (!pid) {
        const {done,value} = await reader.read();
        if (done) throw Error("CLI exited before ready");
        const frame = frames(new TextDecoder().decode(value)).find(e=>e.type==="text_delta");
        if (frame) pid = Number(frame.text);
      }
      expect(process.kill(pid,0)).toBe(true);
      const start = performance.now();
      if (mode === "cancel") await reader.cancel();
      else {
        await app.close();
        closed = true;
        expect((await reader.read()).done).toBe(true);
      }
      expect(performance.now()-start).toBeLessThan(1200);
      expect(() => process.kill(pid,0)).toThrow(/ESRCH|No such process/i);
    } finally {
      lookup.mockRestore();
      if (!closed) await app.close();
      rmSync(dir,{recursive:true,force:true});
    }
  }, 6000);
}

test("side-chat bounds shutdown when a plugin ignores abort and discards late events", async () => {
  const {app} = await fixture();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<AbortSignal>();
  await app.kernel.mountPlugin({name:"test:uncooperative",setup(ctx) {
    ctx.registerBackend({id:"test:stuck",name:"Stuck",kind:"local",description:"",available:()=>true,
      async run(req,emit) {
        started.resolve(req.signal);
        await gate.promise;
        emit({type:"text_delta",text:"too late"});
      }});
  }});
  const {id} = app.store.createSession({backendId:"test:stuck",cwd:"/tmp"});
  const response = await api(app,id+"/side-chat",{prompt:"hold"});
  const signal = await started.promise;
  const timer = setTimeout(gate.resolve,2200);
  try {
    const start = performance.now();
    await app.close();
    expect(signal.aborted).toBe(true);
    expect(performance.now()-start).toBeLessThan(1500);
    expect(await response.text()).toBe("");
  } finally {
    clearTimeout(timer);
    gate.resolve();
  }
}, 4000);

test("side-chat filters a configured Secret split across OpenAI SSE frames and reasoning channels", async () => {
  const {app} = await fixture();
  const value = crypto.randomUUID();
  const key = crypto.randomUUID();
  const response = new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const delta of [
        { reasoning_content:"cross "+value.slice(0,8) },
        { content:value.slice(8)+" ok " },
        { content:value.slice(0,13) },
        { content:value.slice(13)+" "+key },
      ]) {
        controller.enqueue(encoder.encode("data: "+JSON.stringify({choices:[{delta}]})+"\n\n"));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  }));
  const transport = spyOn(globalThis,"fetch").mockResolvedValueOnce(response);
  try {
    expect((await pluginRequest(app,"settings/secrets/SIDE_FRAME",{value})).status).toBe(200);
    expect((await pluginRequest(app,"settings/providers/api%3Aopenai",{apiKey:key,baseUrl:"https://offline.invalid"})).status).toBe(200);
    const {id} = app.store.createSession({backendId:"api:openai",cwd:"/tmp"});
    const stream = await api(app,id+"/side-chat",{prompt:"test"});
    const events = frames(await stream.text());
    expect(transport).toHaveBeenCalledTimes(1);
    expect(events.filter(e=>e.type==="text_delta" || e.type==="thinking_delta").map(e=>e.text).join(""))
      .toBe("cross [REDACTED] ok [REDACTED] [REDACTED]");
    expect(events.at(-1)).toEqual({type:"done",finishReason:"stop"});
    expect(app.store.listMessages(id)).toEqual([]);
  } finally { transport.mockRestore(); await app.close(); }
});

test("side-chat redacts both provider sources and rotates secrets without discarding pending spans", async () => {
  const {app} = await fixture();
  const previous = process.env.OPENAI_API_KEY;
  const env = crypto.randomUUID(), configured = crypto.randomUUID();
  const old = crypto.randomUUID(), added = crypto.randomUUID(), exception = crypto.randomUUID();
  const rotate = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  try {
    process.env.OPENAI_API_KEY = env;
    expect((await pluginRequest(app,"settings/providers/api%3Aopenai",{apiKey:configured})).status).toBe(200);
    const set = (value:string) => pluginRequest(app,"settings/secrets/SIDE_ROTATION",{value});
    expect((await set(old)).status).toBe(200);
    const backendId = "test:rotation";
    await app.kernel.mountPlugin({name:backendId,setup(ctx) {
      ctx.registerBackend({id:backendId,name:"Rotation",kind:"local",description:"",available:()=>true,
        async run(_req,emit) {
          emit({type:"text_delta",text:env+" "+configured+" "+old.slice(0,8)});
          pending.resolve();
          await rotate.promise;
          emit({type:"text_delta",text:old.slice(8)+" "+added.slice(0,9)});
          emit({type:"text_delta",text:added.slice(9)});
          emit({type:"tool_result",id:"result",name:"test",output:env+" "+configured+" "+old+" "+added});
          written.resolve();
          await fail.promise;
          throw Error(exception+" "+added);
        }});
    }});
    const {id} = app.store.createSession({backendId,cwd:"/tmp"});
    const response = await api(app,id+"/side-chat",{prompt:"question"});
    await pending.promise;
    expect((await set(added)).status).toBe(200);
    rotate.resolve();
    await written.promise;
    expect((await pluginRequest(app,"settings/secrets/SIDE_NEW",{value:exception})).status).toBe(200);
    fail.resolve();
    const raw = await response.text();
    for (const value of [env,configured,old,added,exception]) expect(raw.includes(value)).toBe(false);
    const log = frames(raw);
    const masked = Array(4).fill("[REDACTED]").join(" ");
    expect(log.filter(e=>e.type==="text_delta").map(e=>e.text).join("")).toBe(masked);
    expect(log.find(e=>e.type==="tool_result").output).toBe(masked);
    expect(log.at(-2)).toEqual({type:"error",message:"[REDACTED] [REDACTED]"});
  } finally {
    rotate.resolve();
    fail.resolve();
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
    await app.close();
  }
});

test("runtime compaction exemption cannot escape the /compact beforeRun hook", async () => {
  const {app} = await fixture();
  try {
    const backendId = "test:compact-lock";
    const {id} = app.store.createSession({backendId,cwd:"/tmp"});
    const runtime = app.kernel.getService<import("../src/core/types").RuntimeService>("runtime")!;
    const results: unknown[] = [];
    const tryCompact = () => { results.push(runtime.compactSession(id,{keepRecent:0})); };
    const entered = Promise.withResolvers<void>();
    let late: Promise<void>;
    await app.kernel.mountPlugin({name:backendId,setup(ctx) {
      ctx.onBeforeRun(({request}) => {
        if (request.prompt === "ordinary") tryCompact();
        else late = entered.promise.then(tryCompact);
      }, 1);
      ctx.registerBackend({id:backendId,name:"Lock",kind:"local",description:"",available:()=>true,
        async run(req,emit) {
          if (req.prompt !== "ordinary") {
            entered.resolve();
            await late;
          }
          tryCompact();
          emit({type:"text_delta",text:"done"});
          emit({type:"done",finishReason:"stop"});
        }});
      ctx.onAfterRun(tryCompact);
    }});
    await (await api(app,id+"/run",{prompt:"ordinary"})).text();
    // With slash commands disabled even a literal /compact reaches the backend.
    await app.kernel.unmountPlugin("user:slash-commands");
    await (await api(app,id+"/run",{prompt:"/compact"})).text();
    expect(results).toHaveLength(6);
    for (const result of results) expect(result).toMatchObject({ok:false,status:409});
    expect(app.store.listMessages(id).map(m=>m.role)).toEqual(["user","assistant","user","assistant"]);
  } finally { await app.close(); }
});

test("workbench options, bounded continuation and ephemeral optimization", async () => {
  const {app,calls} = await fixture();
  try {
    expect((await (await app.fetch(new Request("http://localhost/api/health"))).json() as any).hostname).toBe(require("node:os").hostname());
    const {id} = app.store.createSession({cwd:process.cwd(), backendId:"test:a"});
    const patch = (body:unknown) => api(app,id,body,"PATCH");
    for (const body of [{isolated:1},{keepWorking:null},{reasoningEffort:"max"}]) expect((await patch(body)).status).toBe(400);
    const options = {isolated:true,keepWorking:true,reasoningEffort:"high"};
    expect((await patch(options)).status).toBe(200);
    expect(app.store.getSession(id)).toMatchObject(options);
    const optimize = (prompt:string,backendId?:string)=>pluginRequest(app,"prompts/optimize",{sessionId:id,prompt,backendId},"POST");
    for (const p of [" ","x".repeat(16001)]) expect((await optimize(p)).status).toBe(400);
    expect(await (await optimize("draft","local:harness")).json()).toMatchObject({mode:"local-heuristic",optimized:expect.stringContaining("draft")});
    expect(await (await optimize("draft")).json()).toMatchObject({mode:"model",optimized:expect.stringContaining("draft")});
    expect(app.store.listMessages(id)).toEqual([]);
    calls.length=0;
    const remaining: number[] = [];
    const starts: string[] = [];
    const offStart = app.runManager.on("run:start", event => starts.push(event.runId));
    const offProgress = app.runManager.on("run:progress", event => {
      if (event.sessionId === id && event.runId === starts[0]) remaining.push(event.remainingRounds);
    });
    const stream=await (await api(app,id+"/run",{prompt:"go"})).text();
    offProgress();
    offStart();
    expect(starts).toHaveLength(1);
    expect(remaining).toEqual([3, 2, 1, 0]);
    expect(stream.match(/"type":"done"/g)).toHaveLength(1);
    expect(stream.match(/"type":"user_message"/g)).toHaveLength(1);
    expect([...stream.matchAll(/"remainingRounds":(\d)/g)].map(m=>m[1])).toEqual(["3","2","1","0"]);
    expect(calls.length).toBe(4);
    expect(calls.every(c=>c.reasoningEffort==="high")).toBe(true);
    await patch({reasoningEffort:null});
    // test:a prefixes the prompt with "reply ", so put the marker on its own line.
    await (await api(app,id+"/run",{prompt:"finished\nDONE"})).text();
    expect(calls.length).toBe(5);
    expect(calls.at(-1)?.reasoningEffort).toBeUndefined();
  } finally { await app.close(); }
});

test("only disabling continuation can patch a busy session",async()=>{
  const {app,id,run,started,release}=await controlledRuns();
  try {
    await api(app,id,{keepWorking:true},"PATCH");
    const stream=await run("work");
    await started;
    expect((await api(app,id,{keepWorking:false,title:"x"},"PATCH")).status).toBe(409);
    expect((await api(app,id,{keepWorking:false},"PATCH")).status).toBe(200);
    release.resolve();
    await stream.text();
    expect(app.store.listMessages(id)).toHaveLength(2);
  } finally {release.resolve();await app.close();}
});

test("optimization respects cancellation and redacts input, output and errors without history",async()=>{
  const {app,calls}=await fixture();
  const secret=crypto.randomUUID();
  const started=Promise.withResolvers<AbortSignal>();
  try {
    const {id}=app.store.createSession({cwd:process.cwd(),backendId:"test:a"});
    expect((await pluginRequest(app,"settings/secrets/OPTIMIZER",{value:secret})).status).toBe(200);
    await app.kernel.mountPlugin({name:"test:optimizer",setup(ctx){
      ctx.registerBackend({id:"test:optimize",kind:"local",description:"",name:"Test",available:()=>true,
        async run(req,emit){
          if(req.prompt==="abort"){
            started.resolve(req.signal);
            await new Promise<void>(resolve=>req.signal.addEventListener("abort",()=>resolve(),{once:true}));
          }else if(req.prompt==="fail")throw Error("error "+secret);
          else{
            emit({type:"text_delta",text:"rewrite "+secret.slice(0,9)});
            emit({type:"text_delta",text:secret.slice(9)});
          }
        }});
    }});
    const optimize=(prompt:string,signal?:AbortSignal,backendId="test:optimize")=>app.fetch(new Request("http://localhost/api/prompts/optimize",{
      method:"POST",body:JSON.stringify({sessionId:id,prompt,backendId}),signal,
    }));
    const echo=await optimize("prompt "+secret,undefined,"test:a");
    expect(echo.status).toBe(200);
    expect(calls[0].history).toEqual([]);
    expect(calls[0].prompt).not.toContain(secret);
    for(const prompt of ["output","fail"]){
      const response=await optimize(prompt);
      expect(response.status).toBe(prompt==="fail"?502:200);
      expect(await response.text()).not.toContain(secret);
    }
    const cancel=new AbortController();
    const response=optimize("abort",cancel.signal);
    const signal=await started.promise;
    cancel.abort();
    expect((await response).status).toBe(499);
    expect(signal.aborted).toBe(true);
    expect(app.store.listMessages(id)).toHaveLength(0);
  }finally{await app.close()}
});

test("continuation stops on provider error and explicit abort",async()=>{
  const {app,id,started,run,release}=await controlledRuns();
  try {
    await api(app,id,{keepWorking:true},"PATCH");
    const stream=await run("stop");
    await started;
    app.runManager.cancel(id);
    await stream.text();
    expect(app.store.listMessages(id).filter(m=>m.role==="user")).toHaveLength(1);
    let attempts=0;
    await app.kernel.mountPlugin({name:"test:error",setup(ctx){
      ctx.registerBackend({id:"test:error",kind:"local",description:"",name:"Test",available:()=>true,
        async run(req,emit){
          attempts++;
          emit({type:"text_delta",text:"partial"});
          emit({type:"error",message:"failed"});
          emit({type:"done",finishReason:"error"});
        }});
    }});
    await (await run("failed",{backendId:"test:error"})).text();
    expect(attempts).toBe(1);
  }finally{release.resolve();await app.close()}
});

for (const message of ["", "backend failed"]) {
  test(`continuation stops after a partial reply and Error(${JSON.stringify(message)})`, async () => {
    const { app } = await fixture();
    let attempts = 0;
    try {
      await app.kernel.mountPlugin({ name: "test:throw", setup(ctx) {
        ctx.registerBackend({
          id: "test:throw", kind: "local", description: "", name: "Throw", available: () => true,
          async run(_req, emit) {
            attempts++;
            emit({ type: "text_delta", text: "partial" });
            throw message ? new Error(message) : new Error();
          },
        });
      }});
      const { id } = app.store.createSession({ cwd: process.cwd(), backendId: "test:throw" });
      expect((await api(app, id, { keepWorking: true }, "PATCH")).status).toBe(200);
      const events = frames(await (await api(app, id + "/run", { prompt: "go" })).text());
      expect(attempts).toBe(1);
      expect(events.filter(e => e.type === "error")).toEqual([{ type: "error", message }]);
      expect(events.filter(e => e.type === "done")).toEqual([{ type: "done", finishReason: "error" }]);
      expect(events.at(-1)?.type).toBe("done");
      expect(app.store.listMessages(id).at(-1)).toMatchObject({ content: "partial", meta: { finishReason: "error" } });
    } finally {
      await app.close();
    }
  });
}

test("continuation ignores DONE in prose and stops on a standalone final DONE line", async () => {
  const { app } = await fixture();
  const replies = ["尚未完成，下一步会输出 DONE 标记。", "DONE\n还需检查", "检查完毕。\r\n  DONE！  \n"];
  let attempts = 0;
  try {
    await app.kernel.mountPlugin({ name: "test:marker", setup(ctx) {
      ctx.registerBackend({
        id: "test:marker", kind: "local", description: "", name: "Marker", available: () => true,
        async run(_req, emit) {
          emit({ type: "text_delta", text: replies[attempts++] });
          emit({ type: "done", finishReason: "stop" });
        },
      });
    }});
    const { id } = app.store.createSession({ cwd: process.cwd(), backendId: "test:marker" });
    expect((await api(app, id, { keepWorking: true }, "PATCH")).status).toBe(200);
    const events = frames(await (await api(app, id + "/run", { prompt: "go" })).text());
    expect(attempts).toBe(3);
    expect(app.store.listMessages(id).slice(1).map(m => m.content)).toEqual(replies);
    expect(events.filter(e => e.type === "done")).toEqual([{ type: "done", finishReason: "stop" }]);
  } finally {
    await app.close();
  }
});

for (const mode of ["output", "error", "throw"]) {
  test(`optimization masks transient secrets across rotation (${mode})`, async () => {
    const { app } = await fixture();
    const backendId = "test:opt-rotation";
    const transient = crypto.randomUUID();
    const final = crypto.randomUUID();
    const rotate = (value: string) => pluginRequest(app, "settings/secrets/OPT_ROTATION", { value });
    try {
      await app.kernel.mountPlugin({ name: backendId, setup(ctx) {
        ctx.registerBackend({ id: backendId, kind: "local", description: "", name: "Rotation", available: () => true,
          async run(_req, emit) {
            expect((await rotate(transient)).status).toBe(200);
            if (mode === "error") emit({ type: "error", message: "failed " + transient });
            else emit({ type: "text_delta", text: "rewrite " + transient.slice(0, 9) });
            expect((await rotate(final)).status).toBe(200);
            if (mode === "throw") throw new Error("failed " + transient);
            if (mode === "output") emit({ type: "text_delta", text: transient.slice(9) + " " + final });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      }});
      const { id } = app.store.createSession({ cwd: process.cwd(), backendId });
      const response = await pluginRequest(app, "prompts/optimize", { sessionId: id, prompt: "draft" }, "POST");
      expect(response.status).toBe(mode === "output" ? 200 : 502);
      const raw = await response.text();
      expect(raw.includes(transient) || raw.includes(final)).toBe(false);
      expect(JSON.parse(raw)).toMatchObject(mode === "output"
        ? { optimized: "rewrite [REDACTED] [REDACTED]" } : { error: "failed [REDACTED]" });
      expect(app.store.listMessages(id)).toEqual([]);
    } finally { await app.close(); }
  });
}

for (const mode of ["throw", "event"]) {
  test(`optimization rejects partial text after an empty error (${mode})`, async () => {
    const { app } = await fixture();
    const backendId = "test:opt-empty";
    try {
      await app.kernel.mountPlugin({ name: backendId, setup(ctx) {
        ctx.registerBackend({ id: backendId, kind: "local", description: "", name: "Empty", available: () => true,
          async run(_req, emit) {
            emit({ type: "text_delta", text: "partial" });
            if (mode === "throw") throw new Error();
            emit({ type: "error", message: "" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      }});
      const { id } = app.store.createSession({ cwd: process.cwd(), backendId });
      const response = await pluginRequest(app, "prompts/optimize", { sessionId: id, prompt: "draft" }, "POST");
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "提示词优化失败" });
      expect(app.store.listMessages(id)).toEqual([]);
    } finally { await app.close(); }
  });
}
