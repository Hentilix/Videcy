import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import schedulerPlugin, {
  nextCronTime,
  validateCron,
  type ScheduledJob,
} from "../plugins/scheduler";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

const tempDirs: string[] = [];
const apps: VidecyApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSchedulerApp(opts?: {
  dbPath?: string;
  config?: Record<string, unknown>;
  workspaceDir?: string;
}): Promise<{ app: VidecyApp; ws: string }> {
  const ws = opts?.workspaceDir ?? (await makeTempDir("videcy-sched-ws-"));
  const pluginsDir = await makeTempDir("videcy-sched-plugins-");
  const app = await createVidecyApp({
    cwd: ws,
    pluginsDir,
    dbPath: opts?.dbPath ?? ":memory:",
    watchPlugins: false,
  });
  apps.push(app);
  await app.kernel.mountPlugin(
    schedulerPlugin,
    undefined,
    opts?.config ? { config: opts.config } : undefined,
  );
  return { app, ws };
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cron parser", () => {
  test("validates 5-field expressions and computes deterministic nextCronTime", () => {
    expect(validateCron("*/15 9-17 * * 1-5").ok).toBe(true);
    expect(validateCron("0,30 8 * * 7").ok).toBe(true);
    expect(validateCron("* * * *").ok).toBe(false);
    expect(validateCron("60 * * * *").ok).toBe(false);
    expect(validateCron("*/0 * * * *").ok).toBe(false);
    expect(validateCron("10-5 * * * *").ok).toBe(false);

    // 2026-12-29 10:07:30 local -> next */15 is 10:15:00 local
    const base = new Date(2026, 11, 29, 10, 7, 30, 0).getTime();
    const next15 = nextCronTime("*/15 * * * *", base);
    expect(next15).toBe(new Date(2026, 11, 29, 10, 15, 0, 0).getTime());

    // Exact match at 10:15:00 advances to next occurrence 10:30:00
    const nextAfterExact = nextCronTime("*/15 * * * *", next15!);
    expect(nextAfterExact).toBe(new Date(2026, 11, 29, 10, 30, 0, 0).getTime());

    // Specific date & time: Jan 1 00:00
    const nextNewYear = nextCronTime("0 0 1 1 *", base);
    expect(nextNewYear).toBe(new Date(2027, 0, 1, 0, 0, 0, 0).getTime());

    // Impossible calendar date (Feb 31) returns null
    expect(nextCronTime("0 0 31 2 *", base)).toBeNull();
  });
});

describe("scheduler plugin", () => {
  test("runs in memory under :memory: dbPath, validates inputs, triggers and queues turns", async () => {
    const { app, ws } = await createSchedulerApp({ config: { maxJobs: 2 } });

    const seenPrompts: string[] = [];
    const holdGate = Promise.withResolvers<void>();
    await app.kernel.mountPlugin({
      name: "test:echo-backend",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:echo",
          name: "Test Echo",
          kind: "local",
          description: "Deterministic backend for scheduler tests",
          available: () => true,
          async run(req, emit) {
            seenPrompts.push(req.prompt);
            if (req.prompt === "HOLD_TURN") {
              await holdGate.promise;
            }
            emit({ type: "text_delta", text: "ack:" + req.prompt });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });

    const session = app.store.createSession({
      title: "sched-session",
      backendId: "test:echo",
      cwd: ws,
    });

    // :memory: mode must have persistedPath === null
    const initListRes = await app.fetch(new Request("http://localhost/api/ext/scheduler/jobs"));
    expect(initListRes.status).toBe(200);
    const initList = (await initListRes.json()) as { jobs: ScheduledJob[]; persistedPath: string | null };
    expect(initList.persistedPath).toBeNull();
    expect(initList.jobs).toEqual([]);

    // Reject missing session
    const badSession = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "missing", prompt: "hi", intervalSeconds: 60 }),
      }),
    );
    expect(badSession.status).toBe(404);

    // Reject both intervalSeconds and cron
    const bothSpec = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          prompt: "hi",
          intervalSeconds: 60,
          cron: "*/5 * * * *",
        }),
      }),
    );
    expect(bothSpec.status).toBe(400);

    // Reject impossible calendar date cron (e.g. Feb 31)
    const impossibleCron = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          prompt: "never runs",
          cron: "0 0 31 2 *",
        }),
      }),
    );
    expect(impossibleCron.status).toBe(400);

    // Create job 1 (enabled: false so we test manual trigger + queue cleanly)
    const createRes = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "hold-job",
          sessionId: session.id,
          prompt: "HOLD_TURN",
          intervalSeconds: 300,
          enabled: false,
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { job: job1 } = (await createRes.json()) as { job: ScheduledJob };

    // Create job 2 (cron)
    const createRes2 = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "queued-job",
          sessionId: session.id,
          prompt: "FOLLOW_UP",
          cron: "0 9 * * *",
          enabled: false,
        }),
      }),
    );
    expect(createRes2.status).toBe(201);
    const { job: job2 } = (await createRes2.json()) as { job: ScheduledJob };

    // Max jobs (2) enforced
    const overLimit = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          prompt: "third",
          intervalSeconds: 60,
        }),
      }),
    );
    expect(overLimit.status).toBe(400);

    // Trigger job 1 -> starts immediately
    const trig1 = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: job1.id }),
      }),
    );
    expect(trig1.status).toBe(200);
    const t1 = (await trig1.json()) as { job: ScheduledJob; result: { kind: string } };
    expect(t1.result.kind).toBe("started");
    expect(t1.job.runCount).toBe(1);

    // Trigger job 2 while job 1 is active -> enqueued into session queue
    const trig2 = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: job2.id }),
      }),
    );
    expect(trig2.status).toBe(200);
    const t2 = (await trig2.json()) as { job: ScheduledJob; result: { kind: string; queueLength: number } };
    expect(t2.result.kind).toBe("queued");
    expect(t2.result.queueLength).toBe(1);

    // Release gate and wait for both turns to complete and archive in SQLite
    holdGate.resolve();
    for (let i = 0; i < 40 && app.store.listMessages(session.id).length < 4; i++) {
      await Bun.sleep(25);
    }
    expect(seenPrompts).toEqual(["HOLD_TURN", "FOLLOW_UP"]);
    const msgs = app.store.listMessages(session.id);
    expect(msgs.some((m) => m.role === "assistant" && m.content === "ack:HOLD_TURN")).toBe(true);
    expect(msgs.some((m) => m.role === "assistant" && m.content === "ack:FOLLOW_UP")).toBe(true);

    // Delete job 2
    const delRes = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: job2.id }),
      }),
    );
    expect(delRes.status).toBe(200);
    const afterDel = (await (
      await app.fetch(new Request("http://localhost/api/ext/scheduler/jobs"))
    ).json()) as { jobs: ScheduledJob[] };
    expect(afterDel.jobs.map((j) => j.id)).toEqual([job1.id]);
  });

  test("persists jobs atomically to JSON and restores across restarts", async () => {
    const dataDir = await makeTempDir("videcy-sched-data-");
    const dbPath = join(dataDir, "videcy.db");
    const ws = await makeTempDir("videcy-sched-ws-");

    const { app: app1 } = await createSchedulerApp({ dbPath, workspaceDir: ws });
    const session = app1.store.createSession({
      title: "persist-session",
      backendId: "local:harness",
      cwd: ws,
    });

    const createRes = await app1.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "nightly",
          sessionId: session.id,
          prompt: "daily summary",
          cron: "0 9 * * *",
          enabled: true,
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { job: created } = (await createRes.json()) as { job: ScheduledJob };

    const expectedFile = join(dataDir, "scheduler.json");
    expect(existsSync(expectedFile)).toBe(true);

    // Close app1 and boot app2 pointing to same dbPath
    await app1.close();
    apps.pop();

    const { app: app2 } = await createSchedulerApp({ dbPath, workspaceDir: ws });
    const listRes = await app2.fetch(new Request("http://localhost/api/ext/scheduler/jobs"));
    const data = (await listRes.json()) as { jobs: ScheduledJob[]; persistedPath: string };
    expect(data.persistedPath).toBe(expectedFile);
    expect(data.jobs.length).toBe(1);
    expect(data.jobs[0]!.id).toBe(created.id);
    expect(data.jobs[0]!.name).toBe("nightly");
    expect(data.jobs[0]!.cron).toBe("0 9 * * *");
    expect(data.jobs[0]!.enabled).toBe(true);
    expect(typeof data.jobs[0]!.nextRunAt).toBe("number");
  });

  test("clears all timers on toggle-off and unmountPlugin with zero leaked firings", async () => {
    const { app, ws } = await createSchedulerApp();
    let triggerCount = 0;
    await app.kernel.mountPlugin({
      name: "test:counter-backend",
      setup(ctx) {
        ctx.registerBackend({
          id: "test:counter",
          name: "Counter",
          kind: "local",
          description: "Counts runs",
          available: () => true,
          async run(_req, emit) {
            triggerCount++;
            emit({ type: "text_delta", text: "ok" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    });
    const session = app.store.createSession({
      title: "timer-session",
      backendId: "test:counter",
      cwd: ws,
    });

    // Create 1s interval job and immediately pause it -> must not fire
    const r1 = await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "fast-paused",
          sessionId: session.id,
          prompt: "should-not-fire",
          intervalSeconds: 1,
          enabled: true,
        }),
      }),
    );
    const { job: j1 } = (await r1.json()) as { job: ScheduledJob };
    await app.fetch(
      new Request("http://localhost/api/ext/scheduler/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: j1.id, enabled: false }),
      }),
    );

    // Create another 1s interval job and immediately unmount scheduler -> must not fire
    await app.fetch(
      new Request("http://localhost/api/ext/scheduler/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "fast-unmounted",
          sessionId: session.id,
          prompt: "should-not-fire-either",
          intervalSeconds: 1,
          enabled: true,
        }),
      }),
    );
    await app.kernel.unmountPlugin("scheduler");

    await Bun.sleep(1250);
    expect(triggerCount).toBe(0);
  });

  test("supports /schedule slash command and inspector scheduler-status widget", async () => {
    const { app, ws } = await createSchedulerApp();
    const session = app.store.createSession({
      title: "cmd-session",
      backendId: "local:harness",
      cwd: ws,
    });

    const cmd = app.kernel.listCommands().find((c) => c.name === "schedule");
    expect(cmd).toBeDefined();

    const emptyOut = await cmd!.run("list", { sessionId: session.id, cwd: ws, kernel: app.kernel });
    expect(emptyOut).toContain("暂无定时任务");

    const addOut = await cmd!.run('add --cron "*/5 * * * *" 检查构建状态', {
      sessionId: session.id,
      cwd: ws,
      kernel: app.kernel,
    });
    expect(addOut).toContain("已创建定时任务");
    const idMatch = addOut.match(/`([a-f0-9-]+)`/);
    expect(idMatch).not.toBeNull();
    const shortId = idMatch![1]!;

    const widget = app.kernel.listWidgets().find((w) => w.id === "scheduler-status");
    expect(widget).toBeDefined();
    expect(widget!.slot).toBe("inspector");
    const rendered = await widget!.render({ cwd: ws, sessionId: session.id });
    expect(rendered.badge).toBe("1 active");
    expect(rendered.actions?.[0]?.command).toBe("schedule");

    const pauseOut = await cmd!.run(`pause ${shortId}`, {
      sessionId: session.id,
      cwd: ws,
      kernel: app.kernel,
    });
    expect(pauseOut).toContain("已暂停");

    const resumeOut = await cmd!.run(`resume ${shortId}`, {
      sessionId: session.id,
      cwd: ws,
      kernel: app.kernel,
    });
    expect(resumeOut).toContain("已恢复");

    const removeOut = await cmd!.run(`remove ${shortId}`, {
      sessionId: session.id,
      cwd: ws,
      kernel: app.kernel,
    });
    expect(removeOut).toContain("已删除");
  });
});
