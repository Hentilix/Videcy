import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createVidecyApp, type VidecyApp } from "../src/server/app";
let dir: string, app: VidecyApp;
const start = () =>
  createVidecyApp({ cwd: dir, pluginsDir: join(dir, "plugins"), dbPath: join(dir, "db"), watchPlugins: false });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-"));
  app = await start();
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { force: true, recursive: true });
});
async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await app.fetch(new Request("http://localhost/api/" + path, { method, body: JSON.stringify(body) }));
  const data = (await res.json()) as any;
  expect(res.status, path).toBe(status);
  return data;
}
import scheduler from "../plugins/scheduler";
test("scheduler edits live modes, starts isolated job sessions, persists history", async () => {
  await app.kernel.mountPlugin(scheduler);
  const seen: any[] = [];
  await app.kernel.mountPlugin({
    name: "capture",
    setup(ctx) {
      ctx.registerBackend({
        ...ctx.kernel.getBackend("local:harness")!,
        id: "test:capture",
        async run(req, emit) {
          seen.push(req);
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const session = app.store.createSession({ cwd: dir, backendId: "test:capture" });
  const path = "ext/scheduler/";
  const { job } = await api(
    path + "jobs",
    "POST",
    { sessionId: session.id, prompt: "run", scheduleMode: "interval", intervalSeconds: 90 },
    201,
  );
  const id = job.id;
  expect(job.nextRunAt).toBeGreaterThan(Date.now());
  for (const args of [
    { scheduleMode: "daily", runAt: "09:30" },
    { scheduleMode: "weekdays", runAt: "09:00" },
    { scheduleMode: "cron", cron: "0 5 * * *" },
    { scheduleMode: "once", runAt: Date.now() + 60000 },
  ]) {
    const data = await api(path + "jobs", "PUT", {
      id,
      ...args,
      sessionStrategy: "new",
      reasoningEffort: "low",
      mcpServers: ["demo"],
    });
    expect(data.job.scheduleMode).toBe(args.scheduleMode);
    expect(data.job.nextRunAt).toBeGreaterThan(Date.now());
  }
  const result = await api(path + "trigger", "POST", { id });
  expect(result.job.enabled).toBe(false);
  expect(result.job.history).toHaveLength(1);
  expect(result.job.lastSessionId).not.toBe(session.id);
  await app.close();
  app = await start();
  await app.kernel.mountPlugin(scheduler);
  expect(seen[0]).toMatchObject({ scheduled: true, allowedMcpServers: ["demo"], reasoningEffort: "low" });
  expect((await api(path + "jobs")).jobs[0]).toMatchObject({
    runCount: 1,
    enabled: false,
    history: result.job.history,
  });
  await api(path + "delete", "POST", { id });
  expect(JSON.parse(readFileSync(join(dir, "scheduler.json"), "utf8")).jobs).toHaveLength(0);
});

import { spyOn } from "bun:test";
test("live API loop applies per-job MCP whitelist to advertisement and execution with round limit", async () => {
  await api(
    "settings/providers",
    "POST",
    { id: "api:offline", baseUrl: "https://example.invalid/v1", defaultModel: "m", requireApiKey: false },
    201,
  );
  await api("settings/chat", "PUT", { streamResponse: false });
  const allowed = "mcp__one__echo",
    denied = "mcp__two__echo",
    executed: string[] = [];
  await app.kernel.mountPlugin({
    name: "test:tools",
    setup(ctx) {
      for (const name of [allowed, denied])
        ctx.registerTool({
          name,
          description: "test",
          parameters: { type: "object" },
          execute() {
            executed.push(name);
            return "ok";
          },
        });
    },
  });
  const requests: string[][] = [];
  let tool = allowed;
  const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
    const args = JSON.parse(String(init!.body));
    requests.push((args.tools ?? []).map((t: any) => t.function.name));
    return Response.json({
      choices: [
        {
          message: { tool_calls: [{ id: "id", type: "function", function: { name: tool, arguments: "{}" } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
  }) as typeof fetch);
  try {
    const session = app.store.createSession({ cwd: dir, backendId: "api:offline" });
    const run = async () => {
      const res = app.runManager.submit({
        sessionId: session.id,
        scheduled: true,
        allowedMcpServers: ["one"],
        prompt: "test",
      });
      if (res.kind !== "stream") throw Error(res.kind);
      return new Response(res.stream).text();
    };
    for (const rounds of [2, 1]) {
      await api("settings/agents", "PUT", { maxToolRounds: rounds });
      executed.length = 0;
      expect(await run()).toContain("max_tool_rounds");
      expect(executed).toEqual(Array(rounds).fill(allowed));
    }
    tool = denied;
    expect(await run()).toContain("Tool not selected");
    expect(executed).not.toContain(denied);
    for (const names of requests) {
      expect(names).toContain(allowed);
      expect(names).not.toContain(denied);
    }
  } finally {
    transport.mockRestore();
  }
});

test("lower maxJobs only limits additions across reload and subsequent edits", async () => {
  await Bun.write(join(dir, "plugins/scheduler.ts"), Bun.file("plugins/scheduler.ts"));
  await app.close();
  app = await start();
  const sessionId = app.store.createSession({ cwd: dir, backendId: "local:harness" }).id;
  const url = "ext/scheduler/jobs";
  const create = (prompt: string, status = 201) =>
    api(url, "POST", { sessionId, prompt, intervalSeconds: 600 }, status);
  const a = await create("one");
  const b = await create("two");
  await api("plugins/scheduler/config", "PUT", { config: { maxJobs: 1 } });
  expect((await api(url)).jobs).toHaveLength(2);
  await create("blocked", 400);
  await api(url, "PUT", { id: a.job.id, prompt: "edited" });
  await app.close();
  app = await start();
  expect((await api(url)).jobs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: a.job.id, prompt: "edited" }),
      expect.objectContaining({ id: b.job.id, prompt: "two" }),
    ]),
  );
});

test("failed scheduler rename preserves the old jobs and only the original timer fires", async () => {
  await app.kernel.mountPlugin(scheduler);
  const sessionId = app.store.createSession({ cwd: dir, backendId: "local:harness" }).id;
  const url = "ext/scheduler/jobs";
  const runAt = Date.now() + 1300;
  const create = async (enabled: boolean) =>
    (
      await api(
        url,
        "POST",
        {
          sessionId,
          prompt: enabled ? "original" : "disabled",
          scheduleMode: "once",
          runAt,
          enabled,
        },
        201,
      )
    ).job;
  const active = await create(true),
    paused = await create(false);
  const file = join(dir, "scheduler.json");
  renameSync(file, file + ".bak");
  mkdirSync(file);
  try {
    await api(url, "PUT", { id: paused.id, enabled: true, prompt: "unexpected" }, 500);
    await api(url, "PUT", { id: active.id, enabled: false }, 500);
  } finally {
    rmdirSync(file);
    renameSync(file + ".bak", file);
  }
  const pending = await api(url);
  await Bun.sleep(Math.max(0, runAt - Date.now()) + 300);
  expect(
    app.store
      .listMessages(sessionId)
      .filter((m) => m.role === "user")
      .map((m) => m.content),
  ).toEqual(["original"]);
  expect(pending.jobs).toEqual(expect.arrayContaining([active, paused]));
  const after = (await api(url)).jobs;
  expect(after).toContainEqual(paused);
  expect(after).toContainEqual(expect.objectContaining({ id: active.id, runCount: 1, enabled: false }));
});
