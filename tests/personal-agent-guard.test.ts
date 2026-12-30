import { expect, test, spyOn, setSystemTime } from "bun:test";
import { resolve } from "node:path";
import { fixture } from "./phase2-fixture";
import type { RuntimeService } from "../src/core/types";
import { SessionStore } from "../src/core/store";
import { isCompletedReply, type AgentBackend } from "../src/core/types";
const base = "ext/personal-agent/";
type F = Awaited<ReturnType<typeof fixture>>;
async function enable(f: F, name = "personal-agent") {
  expect((await f.app.pluginHost.loadFile(resolve("plugins/" + name + ".ts"))).status).toBe("disabled");
  await f.call("ext/" + name + "/status", "GET", undefined, 404);
  await f.call("plugins/user%3A" + name + "/enabled", "PUT", { enabled: true });
}
async function wait(predicate: () => boolean) {
  for (let i = 0; i < 150 && !predicate(); i++) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}
async function setup(f: F) {
  await enable(f);
  const stats = { runs: 0, tools: 0 };
  await f.call("settings/secrets/PRIVATE", "PUT", { value: f.secret });
  await f.app.kernel.mountPlugin({
    name: "test:agent",
    setup(ctx) {
      ctx.registerTool({
        name: "workspace_run_command",
        description: "test",
        parameters: { type: "object" },
        execute() {
          stats.tools++;
          return "ran";
        },
      });
      ctx.registerBackend({
        id: "api:guard",
        kind: "api",
        name: "test",
        description: "",
        available: () => true,
        async run(req, emit) {
          stats.runs++;
          if (req.prompt === "cost") emit({ type: "usage", costUsd: 0.06 });
          if (!req.prompt.includes("route"))
            await ctx.kernel.callTool("workspace_run_command", { command: "echo " + f.secret }, req);
          emit({ type: "text_delta", text: "done " + f.secret });
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const id = await f.session("api:guard");
  const set = (patch: object, status = 200) => f.call("settings/personalAgent", "PUT", patch, status);
  await set({ enabled: true });
  const rt = f.app.kernel.getService<RuntimeService>("runtime")!;
  const start = (prompt = "go") => rt.submitTurn({ sessionId: id, background: true, prompt });
  const runs = async () => (await f.call(base + "runs")).runs;
  return { stats, set, start, runs, id, rt };
}
test("background ask suspends and resumes once, rejected/denied tools never execute; foreground independent", async () => {
  await using f = await fixture();
  const { stats, set, start, runs, rt, id } = await setup(f);
  await set({ permissions: { command: "bypass" } }, 400);
  const updated: string[] = [];
  f.app.kernel.on("agent:approval_updated", (e) => updated.push(e.status));
  for (const approved of [true, false]) {
    expect(start().kind).toBe("started");
    await wait(() => rt.store.background.listApprovals().length === 1);
    const row = (await f.call(base + "approvals")).approvals[0];
    expect(row.actionKind).toBe("command");
    expect(stats.tools).toBe(approved ? 0 : 1);
    await f.call(base + "approvals/resolve", "POST", { id: row.id, approved });
    await wait(() => !f.app.runManager.isRunning(id));
    expect(stats.tools).toBe(1);
    expect((await runs())[0].status).toBe(approved ? "completed" : "blocked_policy");
    await f.call(base + "approvals/resolve", "POST", { id: row.id, approved }, 409);
  }
  expect(updated).toEqual(["pending", "approved", "pending", "rejected"]);
  await set({ permissions: { command: "deny" } });
  start();
  await wait(() => !f.app.runManager.isRunning(id));
  expect((await runs())[0].status).toBe("blocked_policy");
  expect(stats.tools).toBe(1);
  await f.run(id);
  expect(stats.tools).toBe(2);
  await set({ permissions: { command: "allow" } });
  start();
  await wait(() => !f.app.runManager.isRunning(id));
  expect(stats.tools).toBe(3);
});
test("daily cost >= budget immediately stops tools and all subsequent background starts", async () => {
  await using f = await fixture();
  const { stats, set, start, runs, id, rt } = await setup(f);
  await set({ dailyBudgetUsd: 0.05, permissions: { command: "allow" } });
  start("cost");
  await wait(() => !f.app.runManager.isRunning(id));
  expect(stats.tools).toBe(0);
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.06);
  rt.submitTurn({ sessionId: id, prompt: "again", scheduled: true });
  await wait(() => !f.app.runManager.isRunning(id));
  expect(stats.runs).toBe(1);
  expect((await runs()).map((x: any) => x.status)).toEqual(["blocked_budget", "blocked_budget"]);
  expect((await f.call(base + "status")).blocked).toBe(true);
});
test("only explicit enabled bridge events route; approval, reports and redacted audit", async () => {
  await using f = await fixture();
  const { stats, set, id, rt, runs } = await setup(f);
  const event = { channel: "telegram", senderId: "u", chatId: "chat", text: "route " + f.secret };
  const route = { channel: "telegram", allowAutoStart: false };
  await set({ mainSessionId: id, routes: [route] });
  await f.call(base + "route-test", "POST", event, 403);
  await enable(f, "channel-bridge");
  await f.call("settings/channels", "PUT", {
    telegram: { enabled: true, allowedUsers: ["u"], allowedChats: ["chat"] },
    bindings: { telegram: { backendId: "api:guard" } },
  });
  await f.call(base + "route-test", "POST", { ...event, senderId: "other" }, 403);
  await f.call("ext/channel-bridge/inbound", "POST", event);
  const row = (await f.call(base + "approvals")).approvals[0];
  expect(stats.runs).toBe(0);
  await f.call(base + "approvals/resolve", "POST", { id: row.id, approved: true });
  await wait(() => rt.store.listMessages(id).length > 0);
  expect(rt.store.listMessages(id)[0].content).toContain("done");
  expect(JSON.stringify(rt.store.listMessages(id))).not.toContain(f.secret);
  await set({ reportToMainChat: false, routes: [{ ...route, allowAutoStart: true }] });
  await f.call(base + "route-test", "POST", event);
  await wait(() => stats.runs === 2 && !f.app.runManager.hasActiveRuns());
  expect(rt.store.listMessages(id)).toHaveLength(1);
  expect(await runs()).toHaveLength(2);
});
test("cancellation, plugin unload and concurrent budget cutoff retire pending approvals", async () => {
  await using f = await fixture();
  const { stats, set, start, id, rt } = await setup(f);
  start();
  await wait(() => rt.store.background.listApprovals().length === 1);
  f.app.runManager.cancel(id);
  await wait(() => !f.app.runManager.hasActiveRuns());
  expect(rt.store.background.listApprovals()).toEqual([]);
  await set({ dailyBudgetUsd: 0.06 });
  start();
  await wait(() => rt.store.background.listApprovals().length === 1);
  const other = await f.session("api:guard");
  rt.submitTurn({ sessionId: other, prompt: "cost", background: true });
  await wait(() => !f.app.runManager.hasActiveRuns());
  expect(rt.store.background.listApprovals()).toEqual([]);
  expect(
    rt.store.background
      .listRuns()
      .slice(0, 2)
      .map((row) => row.status),
  ).toEqual(["blocked_budget", "blocked_budget"]);
  await set({ dailyBudgetUsd: 1 });
  start();
  await wait(() => rt.store.background.listApprovals().length === 1);
  await f.call("plugins/user%3Apersonal-agent/enabled", "PUT", { enabled: false });
  await wait(() => !f.app.runManager.hasActiveRuns());
  expect(rt.store.background.listApprovals()).toEqual([]);
  expect(stats.tools).toBe(0);
});
test("revoked channel admission cancels pending route before any backend invocation", async () => {
  await using f = await fixture();
  const { stats, set, rt } = await setup(f);
  await enable(f, "channel-bridge");
  await set({ routes: [{ channel: "telegram", allowAutoStart: false }] });
  await f.call("settings/channels", "PUT", {
    telegram: { enabled: true, allowedUsers: ["u"], allowedChats: ["c"] },
    bindings: { telegram: { backendId: "api:guard" } },
  });
  await f.call(base + "route-test", "POST", { channel: "telegram", senderId: "u", chatId: "c", text: "route" });
  expect(rt.store.background.listApprovals()).toHaveLength(1);
  await f.call("settings/channels", "PUT", { telegram: { allowedUsers: [] } });
  expect(rt.store.background.listApprovals()).toHaveLength(0);
  expect(stats.runs).toBe(0);
});

async function backend(f: F, run: AgentBackend["run"]) {
  await f.app.kernel.mountPlugin({
    name: "test:meter",
    setup(ctx) {
      ctx.registerBackend({
        id: "api:meter",
        kind: "api",
        name: "meter",
        description: "",
        available: () => true,
        run,
      });
    },
  });
  return f.session("api:meter");
}
test("UTC midnight splits one run's usage and resets the cap only at UTC midnight", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  await set({ dailyBudgetUsd: 0.05 });
  const day = (iso: string) => setSystemTime(new Date(iso + "Z"));
  const costs: number[] = [];
  const id = await backend(f, async (_, emit) => {
    emit({ type: "usage", costUsd: 0.03 });
    costs.push(rt.store.background.sumTodayCostUsd());
    day("2026-12-31T00:00:01");
    costs.push(rt.store.background.sumTodayCostUsd());
    emit({ type: "usage", costUsd: 0.04 });
    emit({ type: "done", finishReason: "stop" });
  });
  try {
    day("2026-12-30T23:59:59");
    rt.submitTurn({ sessionId: id, prompt: "midnight", background: true });
    await wait(() => !f.app.runManager.isRunning(id));
    expect(costs).toEqual([0.03, 0]);
    expect((await runs())[0]).toMatchObject({ costUsd: 0.07, status: "completed" });
    day("2026-12-31T16:01:00");
    expect(rt.store.background.sumTodayCostUsd()).toBe(0.04);
    day("2027-01-01T00:00:00");
    expect(rt.store.background.sumTodayCostUsd()).toBe(0);
  } finally {
    setSystemTime();
  }
});
test("ten cents in ten usage events exactly exhausts ten-cent budget", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  await set({ dailyBudgetUsd: 0.1 });
  let calls = 0,
    stopped = false;
  const id = await backend(f, async (req, emit) => {
    calls++;
    for (let i = 0; i < 10; i++) emit({ type: "usage", costUsd: 0.01 });
    stopped = req.signal.aborted;
    emit({ type: "done", finishReason: "stop" });
  });
  for (let i = 0; i < 2; i++) {
    rt.submitTurn({ sessionId: id, prompt: "cents", background: true });
    await wait(() => !f.app.runManager.isRunning(id));
  }
  expect(calls).toBe(1);
  expect(stopped).toBe(true);
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.1);
  expect((await runs()).map((r: any) => r.status)).toEqual(["blocked_budget", "blocked_budget"]);
});
test("delayed automatic title charges its originating run after completion, never a foreground run", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  const main = await f.session("api:guard");
  await set({ dailyBudgetUsd: 0.05, reportToMainChat: true, mainSessionId: main });
  const release = Promise.withResolvers<void>();
  let calls = 0,
    titles = 0;
  const id = await backend(f, async (req, emit) => {
    const utility = req.sessionId.startsWith("utility:");
    if (utility) {
      await release.promise;
      titles++;
    } else calls++;
    emit({ type: "usage", costUsd: utility ? 0.04 : 0.01 });
    emit({ type: "text_delta", text: utility ? "title" : "answer" });
    emit({ type: "done", finishReason: "stop" });
  });
  await f.call("settings/models", "PUT", { autoUpdateTitle: true, toolModel: "api:meter" });
  f.app.store.appendMessage({ sessionId: id, role: "assistant", content: "history" });
  const submit = () => rt.submitTurn({ sessionId: id, prompt: "charged", background: true });
  let reportId: string | undefined;
  try {
    submit();
    await wait(() => !f.app.runManager.isRunning(id));
    const initial = rt.store.listMessages(main)[0];
    expect(initial.content).toContain("completed · $0.0100");
    reportId = initial.id;
  } finally {
    release.resolve();
  }
  await wait(() => titles === 1);
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.05);
  expect((await runs())[0]).toMatchObject({ costUsd: 0.05, status: "blocked_budget" });
  const reports = rt.store.listMessages(main);
  expect(reports).toHaveLength(1);
  expect(reports[0].id).toBe(reportId);
  expect(reports[0].content).toContain("blocked_budget · $0.0500");
  submit();
  await wait(() => !f.app.runManager.isRunning(id));
  expect(calls).toBe(1);
  await f.run(id);
  await wait(() => titles === 2);
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.05);
});
test("approved channel events on one session run in FIFO order; submission failure is audited", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  const release = Promise.withResolvers<void>(),
    seen: string[] = [];
  await backend(f, async (req, emit) => {
    seen.push(req.prompt);
    await release.promise;
    emit({ type: "text_delta", text: "ok" });
    emit({ type: "done", finishReason: "stop" });
  });
  await enable(f, "channel-bridge");
  await set({ reportToMainChat: false, routes: [{ channel: "telegram", allowAutoStart: false }] });
  await f.call("settings/channels", "PUT", {
    telegram: { enabled: true, allowedUsers: ["u"], allowedChats: ["c"] },
    bindings: { telegram: { backendId: "api:meter" } },
  });
  const route = (text: string) =>
    f.call(base + "route-test", "POST", { channel: "telegram", senderId: "u", chatId: "c", text });
  await route("one");
  await route("two");
  const rows = rt.store.background.listApprovals();
  expect(rows).toHaveLength(2);
  const approve = (id: string) => f.call(base + "approvals/resolve", "POST", { id, approved: true });
  try {
    await approve(rows[0].id);
    await wait(() => seen.length === 1);
    await approve(rows[1].id);
    expect(seen).toEqual(["[telegram] one"]);
    expect(f.app.runManager.getSessionRun(rows[0].sessionId)?.queue).toHaveLength(1);
  } finally {
    release.resolve();
  }
  await wait(() => !f.app.runManager.isRunning(rows[0].sessionId));
  expect(seen).toEqual(["[telegram] one", "[telegram] two"]);
  await route("missing");
  const last = rt.store.background.listApprovals()[0];
  f.app.store.deleteSession(last.sessionId);
  await approve(last.id);
  expect((await runs())[0]).toMatchObject({ status: "error", triggerLabel: "[telegram] missing" });
});
test("default reporting uses most recent local session independent of pins", async () => {
  await using f = await fixture();
  const { start, rt, id } = await setup(f);
  const old = await f.session("api:guard");
  f.app.store.updateSession(old, { pinned: true });
  await Bun.sleep(5);
  const recent = await f.session("api:guard");
  start("route");
  await wait(() => !f.app.runManager.isRunning(id));
  expect(rt.store.listMessages(recent).at(-1)?.content).toContain("后台运行");
  expect(rt.store.listMessages(old)).toEqual([]);
});
test("Worker audit tracks running, cancelled and blocked terminal reasons even with partial text", async () => {
  await using f = await fixture();
  const { id, runs, rt } = await setup(f);
  const worker = f.app.store.createSession({
    parentSessionId: id,
    workerRole: "worker",
    backendId: "api:guard",
    cwd: f.options.cwd,
  });
  rt.submitTurn({ sessionId: worker.id, prompt: "go", background: true });
  await wait(() => rt.store.background.listApprovals().length === 1);
  const status = async () => (await runs()).find((r: any) => r.source === "worker").status;
  expect(await status()).toBe("running");
  f.app.runManager.cancel(worker.id);
  await wait(() => !f.app.runManager.isRunning(worker.id));
  expect(await status()).toBe("aborted");
  for (const finishReason of ["blocked_policy", "blocked_budget", "error", "aborted"]) {
    f.app.store.appendMessage({
      sessionId: worker.id,
      role: "assistant",
      content: "partial",
      meta: { finishReason },
    });
    expect(await status()).toBe(finishReason);
  }
});
test("blocked partial replies cannot create branches or qualify for reading and quick replies", async () => {
  await using f = await fixture();
  const { set, id, start, rt } = await setup(f);
  await set({ dailyBudgetUsd: 0.05, permissions: { command: "deny" } });
  for (const [prompt, reason] of [
    ["go", "blocked_policy"],
    ["cost", "blocked_budget"],
  ]) {
    start(prompt);
    await wait(() => !f.app.runManager.isRunning(id));
    const reply = rt.store.listMessages(id).at(-1)!;
    expect(reply.content).toContain("done");
    expect(reply.meta?.finishReason).toBe(reason);
    expect(isCompletedReply(reply)).toBe(false);
    expect(f.app.store.branchSession(id, reply.id, "api:guard")).toBe("invalid");
  }
});
test("sidebar preference preserves connected channels and pending routes; revoke only changed channel", async () => {
  await using f = await fixture();
  const { set, rt } = await setup(f);
  await enable(f, "channel-bridge");
  const channels = ["feishu", "lark"];
  await set({ routes: channels.map((channel) => ({ channel, allowAutoStart: false })) });
  const conf = {
    enabled: true,
    allowedUsers: ["u"],
    allowedChats: ["c"],
    appId: "test",
    appSecretKey: "PRIVATE",
    allowLocalEndpoint: true,
    baseUrl: "http://127.0.0.1:19001",
  };
  rt.guardedFetch = async () => Response.json({ tenant_access_token: "tenant" });
  const ext = "ext/channel-bridge/";
  await f.call("settings/channels", "PUT", { feishu: conf, lark: conf });
  for (const channel of channels) {
    await f.call(ext + "connect", "POST", { channel });
    await f.call(base + "route-test", "POST", { channel, senderId: "u", chatId: "c", text: "route" });
  }
  const pending = () => rt.store.background.listApprovals().map((r) => r.toolName);
  expect(pending()).toEqual(channels);
  await f.call("settings/channels", "PUT", { showInSidebar: true });
  expect((await f.call(ext + "status")).connected).toEqual(channels);
  expect(pending()).toEqual(channels);
  await f.call("settings/channels", "PUT", { feishu: { allowedUsers: [] } });
  expect((await f.call(ext + "status")).connected).toEqual(["lark"]);
  expect(pending()).toEqual(["lark"]);
});
test("a background vision fallback can exhaust the daily budget before the primary request", async () => {
  await using f = await fixture();
  const { rt, set } = await setup(f);
  await f.create(undefined, { models: [{ id: "m", enabled: true, capabilities: { vision: false } }] });
  await backend(f, async (_req, emit) => {
    emit({ type: "usage", costUsd: 0.05 });
    emit({ type: "text_delta", text: "vision" });
    emit({ type: "done", finishReason: "stop" });
  });
  await set({ dailyBudgetUsd: 0.05 });
  await f.call("settings/models", "PUT", { visionFallbackModel: "api:meter" });
  const id = await f.session();
  const dataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const network = spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected primary call"));
  try {
    expect(
      rt.submitTurn({
        sessionId: id,
        prompt: "describe",
        background: true,
        attachments: [{ id: "img", name: "a.png", mimeType: "image/png", size: 68, dataUrl }],
      }).kind,
    ).toBe("started");
    await wait(() => !f.app.runManager.isRunning(id));
    expect(network).not.toHaveBeenCalled();
    expect(rt.store.background.listRuns()[0]).toMatchObject({ status: "blocked_budget", costUsd: 0.05 });
  } finally {
    network.mockRestore();
  }
});
test("sidebar changes keep running and queued routes alive, revoked admission blocks both", async () => {
  await using f = await fixture();
  const { rt, set } = await setup(f);
  await enable(f, "channel-bridge");
  const release = Promise.withResolvers<void>();
  let calls = 0;
  await backend(f, async (_req, emit) => {
    calls++;
    await release.promise;
    emit({ type: "done", finishReason: "stop" });
  });
  await set({ routes: [{ channel: "telegram", allowAutoStart: true }] });
  await f.call("settings/channels", "PUT", {
    telegram: { enabled: true, allowedUsers: ["u"], allowedChats: ["c"] },
    bindings: { telegram: { backendId: "api:meter" } },
  });
  const submit = () =>
    f.call(base + "route-test", "POST", { channel: "telegram", senderId: "u", chatId: "c", text: "route" });
  try {
    const { sessionId } = await submit();
    await wait(() => calls === 1);
    await submit();
    await f.call("settings/channels", "PUT", { showInSidebar: true });
    expect(f.app.runManager.getSessionRun(sessionId)?.activeRun?.cancelling).toBe(false);
    expect(f.app.runManager.getSessionRun(sessionId)?.queue.length).toBe(1);
    await f.call("settings/channels", "PUT", { telegram: { allowedUsers: [] } });
    expect(f.app.runManager.getSessionRun(sessionId)?.queue.length).toBe(0);
  } finally {
    release.resolve();
  }
  await wait(() => !f.app.runManager.hasActiveRuns());
  expect(calls).toBe(1);
  expect(rt.store.background.listRuns().map((row) => row.status)).toEqual(["blocked_policy", "blocked_policy"]);
});

test("fractional microdollars accumulate to the exact daily cap before the next request", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  await set({ dailyBudgetUsd: 0.01 });
  let calls = 0;
  const stopped: boolean[] = [];
  const id = await backend(f, async (req, emit) => {
    calls++;
    emit({ type: "usage", costUsd: 0.008996 });
    for (let i = 0; i < 10; i++) {
      emit({ type: "usage", costUsd: 0.0001004 });
      stopped.push(req.signal.aborted);
    }
    emit({ type: "done", finishReason: "stop" });
  });
  const submit = () => rt.submitTurn({ sessionId: id, background: true, prompt: "fraction" });
  submit();
  await wait(() => !f.app.runManager.isRunning(id));
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.01);
  expect(stopped).toEqual([...Array(9).fill(false), true]);
  expect((await runs())[0]).toMatchObject({ costUsd: 0.01, status: "blocked_budget" });
  submit();
  await wait(() => !f.app.runManager.isRunning(id));
  expect(calls).toBe(1);
});

for (const mode of ["disable", "unload", "app.close", "clearQueue", "DELETE"]) {
  test("approved FIFO routes are audited and cancelled on personal agent " + mode, async () => {
    await using f = await fixture();
    const { set, rt } = await setup(f);
    await enable(f, "channel-bridge");
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    await backend(f, async (req, emit) => {
      calls.push(req.prompt);
      await release.promise;
      emit({ type: "done", finishReason: "stop" });
    });
    await set({ routes: [{ channel: "telegram", allowAutoStart: false }] });
    await f.call("settings/channels", "PUT", {
      telegram: { enabled: true, allowedUsers: ["u"], allowedChats: ["c"] },
      bindings: { telegram: { backendId: "api:meter" } },
    });
    const approve = async (text: string) => {
      const { sessionId } = await f.call(base + "route-test", "POST", {
        channel: "telegram",
        senderId: "u",
        chatId: "c",
        text,
      });
      const [pending] = rt.store.background.listApprovals();
      await f.call(base + "approvals/resolve", "POST", { id: pending.id, approved: true });
      return sessionId;
    };
    let queuedId: string;
    let closing: Promise<void> | undefined;
    try {
      const id = await approve("one");
      await wait(() => calls.length === 1);
      expect(await approve("two")).toBe(id);
      const queue = f.app.runManager.getSessionRun(id)!.queue;
      expect(queue).toHaveLength(1);
      queuedId = queue[0].id;
      if (mode === "disable") await set({ enabled: false });
      else if (mode === "unload") await f.call("plugins/user%3Apersonal-agent/enabled", "PUT", { enabled: false });
      else if (mode === "app.close") closing = f.app.close();
      else if (mode === "clearQueue") {
        const clear = () => f.call("sessions/" + id + "/cancel", "POST", { clearQueue: true });
        expect((await clear()).clearedQueueCount).toBe(1);
        expect((await clear()).clearedQueueCount).toBe(0);
      } else {
        const path = "sessions/" + id + "/queue/" + queuedId;
        expect((await f.call(path, "DELETE")).removedId).toBe(queuedId);
        await f.call(path, "DELETE", undefined, 404);
      }
      expect(f.app.runManager.getSessionRun(id)?.queue).toHaveLength(0);
    } finally {
      release.resolve();
      await closing;
    }
    await wait(() => !f.app.runManager.hasActiveRuns());
    expect(calls).toEqual(["[telegram] one"]);
    const reopened = closing ? new SessionStore(f.options.dbPath) : undefined;
    try {
      const audit = reopened?.background ?? rt.store.background;
      const rows = audit.listRuns();
      expect(rows.map((r) => r.triggerLabel).sort()).toEqual(["[telegram] one", "[telegram] two"]);
      const status = mode === "disable" || mode === "unload" ? "blocked_policy" : "aborted";
      expect(rows.every((r) => r.source === "channel-route" && r.finishedAt !== null)).toBe(true);
      expect(rows.find((r) => r.id === queuedId)).toMatchObject({
        triggerLabel: "[telegram] two",
        status,
        costUsd: 0,
      });
      expect(rows.find((r) => r.triggerLabel === "[telegram] one")?.status).toBe(
        mode === "DELETE" ? "completed" : status,
      );
      expect(audit.sumTodayCostUsd()).toBe(0);
    } finally {
      reopened?.close();
    }
  });
}
test("immediate Worker cancellation persists one aborted result before any model request", async () => {
  await using f = await fixture();
  const { id, rt, stats, runs } = await setup(f);
  const worker = f.app.store.createSession({
    parentSessionId: id,
    workerRole: "worker",
    backendId: "api:guard",
    cwd: f.options.cwd,
  });
  expect(rt.submitTurn({ sessionId: worker.id, prompt: "cancel now", background: true }).kind).toBe("started");
  expect(f.app.runManager.cancel(worker.id).kind).toBe("ok");
  await wait(() => !f.app.runManager.isRunning(worker.id));
  expect(stats.runs).toBe(0);
  const rows = (await runs()).filter((r: any) => r.sessionId === worker.id);
  expect(rows.map((r: any) => r.status)).toEqual(["aborted", "aborted"]);
  expect(
    rt.store
      .listMessages(worker.id)
      .filter((m) => m.role === "assistant")
      .map((m) => m.meta?.finishReason),
  ).toEqual(["aborted"]);
});

test("late fractional title charges refresh the original report below the cap and carry old daily spend only once", async () => {
  await using f = await fixture();
  const { set, rt, runs } = await setup(f);
  const main = await f.session("api:guard");
  await set({ dailyBudgetUsd: 1, mainSessionId: main });
  const day = new Date().toISOString().slice(0, 10);
  f.app.store.setSetting("agent:usage-micros:" + day, 15000);
  const release = Promise.withResolvers<void>();
  const refreshed: string[] = [];
  f.app.kernel.on("agent:report", (event) => refreshed.push(event.sessionId));
  const id = await backend(f, async (req, emit) => {
    const title = req.sessionId.startsWith("utility:");
    if (title) await release.promise;
    emit({ type: "usage", costUsd: title ? 0.0001004 : 0.01 });
    emit({ type: "text_delta", text: title ? "title" : "answer" });
    emit({ type: "done", finishReason: "stop" });
  });
  await f.call("settings/models", "PUT", { autoUpdateTitle: true, toolModel: "api:meter" });
  f.app.store.appendMessage({ sessionId: id, role: "assistant", content: "history" });
  try {
    rt.submitTurn({ sessionId: id, background: true, prompt: "accounting" });
    await wait(() => !f.app.runManager.isRunning(id));
    expect(rt.store.background.sumTodayCostUsd()).toBe(0.025);
    await set({ mainSessionId: await f.session("api:guard") });
  } finally {
    release.resolve();
  }
  await wait(() => refreshed.length === 2);
  expect(refreshed).toEqual([main, main]);
  expect(rt.store.background.sumTodayCostUsd()).toBe(0.0251004);
  expect((await runs())[0]).toMatchObject({ status: "completed", costUsd: 0.0101004 });
  expect(rt.store.listMessages(main)[0].content).toContain("completed · $0.0101004");
});

test("clearing during the FIFO handoff audits the reserved background turn and scheduler only", async () => {
  await using f = await fixture();
  const { start, id, rt, stats } = await setup(f);
  start();
  await wait(() => rt.store.background.listApprovals().length === 1);
  const [pending] = rt.store.background.listApprovals();
  for (const flags of [{ background: true }, { scheduled: true }, {}]) {
    expect(rt.submitTurn({ sessionId: id, prompt: "waiting " + f.secret, enqueue: true, ...flags }).kind).toBe(
      "queued",
    );
  }
  let count = 0;
  f.app.runManager.on("queue:updated", (event) => {
    if (event.sessionId === id && event.queue.length === 2) {
      const result = f.app.runManager.cancel(id, { clearQueue: true });
      if (result.kind === "ok") count = result.clearedQueueCount;
    }
  });
  await f.call(base + "approvals/resolve", "POST", { id: pending.id, approved: true });
  await wait(() => !f.app.runManager.isRunning(id));
  expect(count).toBe(3);
  expect(stats.runs).toBe(1);
  const rows = rt.store.background.listRuns();
  expect(rows).toHaveLength(3);
  expect(
    rows
      .filter((r) => r.status === "aborted")
      .map((r) => r.source)
      .sort(),
  ).toEqual(["personal-agent", "scheduler"]);
  expect(JSON.stringify(rows)).not.toContain(f.secret);
});
