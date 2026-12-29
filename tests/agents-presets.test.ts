import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
import lead from "../plugins/lead-mode";
import presets from "../plugins/agent-presets";
import workspace from "../plugins/workspace-tools";
import { isHighRiskToolCall } from "../src/core/kernel";
test("ask highRiskOnly preserves sensitive writes and commands", async () => {
  await app.kernel.mountPlugin(workspace, undefined, { config: { allowWrite: true } });
  const write = (path: string) =>
    app.kernel.callTool(
      "workspace_write_file",
      { path, content: "demo" },
      { sessionId: "s", cwd: dir, signal: new AbortController().signal },
    );
  await api("settings/security", "PUT", { defaultToolMode: "ask" });
  expect((await write("demo")).isError).toBe(true);
  await api("settings/security", "PUT", { highRiskOnly: true });
  expect((await write("demo")).isError).toBe(false);
  expect((await write("package.json")).isError).toBe(true);
  for (const cmd of ["rm -rf x", "git status; rm x", "git reset --hard"])
    expect(isHighRiskToolCall("workspace_run_command", { command: cmd })).toBe(true);
  expect(isHighRiskToolCall("workspace_run_command", { command: "git status" })).toBe(false);
  for (const tool of ["plugin_forge_install", "mcp__a"]) expect(isHighRiskToolCall(tool, {})).toBe(true);
});
test("live team limits, routing, inheritance and editor validation", async () => {
  const set = (body: object, status = 200) => api("settings/agents", "PUT", body, status);
  const { session } = await api("sessions", "POST", { reasoningEffort: "high" }, 201);
  const spawn = (status = 201, id = session.id) => api("sessions/" + id + "/workers", "POST", { prompt: "x" }, status);
  await app.kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerBackend({ ...ctx.kernel.getBackend("local:harness")!, id: "test:coding" });
    },
  });
  await app.kernel.mountPlugin(lead);
  const exposed = () => app.kernel.listTools().some((t) => t.name === "lead_spawn");
  expect(exposed()).toBe(true);
  for (const field of ["enabled", "subAgentsEnabled"]) {
    await set({ [field]: false });
    expect(exposed()).toBe(false);
    await spawn(400);
    await set({ [field]: true });
    expect(exposed()).toBe(true);
  }
  for (const patch of [
    { maxToolRounds: 33 },
    { maxWorkersPerLead: 17 },
    { codingAgentBackendId: "bad" },
    { externalEditor: "code;id" },
  ])
    await set(patch, 400);
  await set({
    maxWorkersPerLead: 2,
    codingAgentBackendId: "test:coding",
    workerReasoningEffort: "low",
    externalEditor: "vscode",
  });
  const { worker } = await spawn();
  expect(worker).toMatchObject({ backendId: "test:coding", reasoningEffort: "low" });
  await spawn(400, worker.id);
  await set({ codingAgentBackendId: "", workerReasoningEffort: "inherit" });
  expect((await spawn()).worker).toMatchObject({ backendId: session.backendId, reasoningEffort: "high" });
  await spawn(400);
  const editor = () => api("system/open-editor", "POST", { dryRun: true });
  expect(await editor()).toMatchObject({ editor: "code", spawned: false });
  await set({ externalEditor: join(dir, "missing-editor") });
  await api("system/open-editor", "POST", { dryRun: true }, 400);
  await set({ externalEditor: process.execPath });
  expect((await editor()).editor).toBe(process.execPath);
});
test("SQLite presets update live, survive reopen, restore builtins and count runs", async () => {
  const path = "agents/presets";
  await app.kernel.mountPlugin(presets);
  await api(
    path,
    "POST",
    { id: "tester", name: "first", instructions: "test", isolated: true, reasoningEffort: "high" },
    201,
  );
  await api(path + "/tester", "PUT", { name: "second", enabled: false });
  expect(app.kernel.listPresets().some((p) => p.id === "tester")).toBe(false);
  await api(path + "/tester", "PUT", { enabled: true });
  const session = app.store.createSession({ cwd: dir, backendId: "local:harness" });
  const run = app.runManager.submit({ sessionId: session.id, prompt: "x", presetId: "tester" });
  if (run.kind !== "stream") throw Error(run.kind);
  await new Response(run.stream).text();
  await api(path + "/review", "DELETE");
  await app.close();
  app = await start();
  expect((await api(path)).presets.map((p: any) => p.id)).not.toContain("review");
  await api(path + "/restore-builtins", "POST", {});
  expect((await api(path)).presets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "review" }),
      expect.objectContaining({ name: "second", useCount: 1 }),
    ]),
  );
});
