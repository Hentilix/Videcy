import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
let repo: string;
function git(...args: string[]) {
  const run = Bun.spawnSync(["git", ...args], { cwd: repo });
  if (run.exitCode) throw Error(run.stderr.toString());
  return run.stdout.toString().trim();
}
beforeEach(() => {
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-b", "main");
  git("config", "user.name", "offline");
  git("config", "user.email", "test@example.org");
  writeFileSync(join(repo, "readme"), "base");
  git("add", ".");
  git("commit", "-m", "base");
});
import type { ProjectRecord } from "../src/core/types";
import workspace from "../plugins/workspace-tools";
test("registered project overrides cwd and branch, pins safe files, cleans only inactive clean worktrees", async () => {
  const trees = join(dir, "trees");
  mkdirSync(trees);
  await api("settings/projects", "PUT", { defaultCwd: dir, worktreesDir: trees });
  const session = async (body = {}) => (await api("sessions", "POST", body, 201)).session;
  expect((await session()).cwd).toBe(dir);
  await api("settings/projects", "PUT", { defaultCwd: "/nonexistent-v3" }, 400);
  await api("projects", "POST", { path: "/nonexistent-v3" }, 400);
  git("branch", "develop");
  writeFileSync(join(repo, "readme"), "main version");
  git("commit", "-am", "main");
  const { project } = await api(
    "projects",
    "POST",
    {
      path: repo,
      name: "demo",
      trusted: false,
      pinnedRefs: [
        { kind: "instruction", value: "read this" },
        { kind: "file", value: "readme" },
        { kind: "file", value: "../private" },
      ],
    },
    201,
  );
  const url = "projects/" + project.id;
  const other = join(dir, "other");
  mkdirSync(other);
  const { project: second } = await api("projects", "POST", { path: other }, 201);
  expect((await api("projects")).projects[0].id).toBe(second.id);
  await api(url + "/move-top", "POST");
  expect((await api("projects")).projects[0].id).toBe(project.id);
  await api("projects/" + second.id, "PUT", { isDefault: true, visible: false });
  expect((await session()).cwd).toBe(other);
  expect((await api("projects?q=other")).projects[0].visible).toBe(false);
  await api(url, "PUT", { isDefault: true });
  expect((await session()).cwd).toBe(repo);
  expect((await api("projects")).projects.filter((p: ProjectRecord) => p.isDefault)).toHaveLength(1);
  expect((await api("projects?q=demo")).projects).toHaveLength(1);
  expect((await api("projects?q=absent")).projects).toHaveLength(0);
  expect((await api("projects")).temporaryWorkspaces).toContain(dir);
  await api("settings/projects", "PUT", { showTemporaryProjects: false, autoWorktree: true, autoCleanWorktrees: true });
  expect((await api("projects")).temporaryWorkspaces).toHaveLength(0);
  await api("settings/git", "PUT", { defaultBaseBranch: "develop", branchPrefix: "feat/" });
  expect((await session({ useWorktree: false })).cwd).toBe(repo);
  await api("settings/projects", "PUT", { autoCleanWorktrees: false });
  const retained = await session();
  await api("sessions/" + retained.id, "DELETE");
  expect(existsSync(retained.cwd)).toBe(true);
  writeFileSync(join(retained.cwd, "readme"), "tracked changes");
  expect((await api("projects/worktrees/cleanup", "POST")).skippedDirty).toContain(retained.cwd);
  expect(readFileSync(join(retained.cwd, "readme"), "utf8")).toBe("tracked changes");
  await api("settings/projects", "PUT", { autoCleanWorktrees: true });
  const clean = await session();
  expect(clean.cwd.startsWith(trees + "/")).toBe(true);
  expect(readFileSync(join(clean.cwd, "readme"), "utf8")).toBe("base");
  expect((await api("projects")).worktrees[0].branch).toStartWith("feat/");
  const cleanup = () => api("projects/worktrees/cleanup", "POST", {});
  expect((await cleanup()).skippedActive).toContain(clean.cwd);
  await api("sessions/" + clean.id, "PATCH", { archived: true });
  expect(existsSync(clean.cwd)).toBe(false);
  await api(url, "PUT", { baseBranch: "main" });
  const dirty = await session();
  expect(readFileSync(join(dirty.cwd, "readme"), "utf8")).toBe("main version");
  await app.kernel.mountPlugin(workspace, undefined, { config: { allowWrite: true } });
  const write = () =>
    app.kernel.callTool(
      "workspace_write_file",
      { path: "new", content: "preserve" },
      { sessionId: dirty.id, cwd: dirty.cwd, signal: new AbortController().signal },
    );
  expect((await write()).isError).toBe(true);
  await api(url, "PUT", { trusted: true });
  expect((await write()).isError).toBe(false);
  writeFileSync(join(trees, "private"), "outside-secret");
  let prompt = "";
  await app.kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerBackend({
        ...ctx.kernel.getBackend("local:harness")!,
        id: "test:prompt",
        async run(req, emit) {
          prompt = req.systemPrompt;
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const run = app.runManager.submit({ sessionId: dirty.id, prompt: "x", backendId: "test:prompt" });
  if (run.kind !== "stream") throw Error(run.kind);
  await new Response(run.stream).text();
  expect(prompt).toContain("read this");
  expect(prompt).toContain("main version");
  expect(prompt).not.toContain("outside-secret");
  await api("sessions/" + dirty.id, "DELETE");
  expect((await cleanup()).skippedDirty).toContain(dirty.cwd);
  expect(readFileSync(join(dirty.cwd, "new"), "utf8")).toBe("preserve");
  await api(url + "/open", "POST", { dryRun: true });
  await api(url, "DELETE");
  expect(existsSync(repo)).toBe(true);
});

test("subdirectory project ownership, trust and pinned files survive derived worktrees and restart", async () => {
  const sub = join(repo, "module");
  mkdirSync(sub);
  writeFileSync(join(sub, "readme"), "module documentation");
  git("add", "module");
  git("commit", "-m", "module");
  const { project } = await api(
    "projects",
    "POST",
    {
      path: sub,
      trusted: false,
      pinnedRefs: [
        { kind: "instruction", value: "module policy" },
        { kind: "file", value: "readme" },
        { kind: "file", value: "../readme" },
      ],
    },
    201,
  );
  await api("settings/projects", "PUT", { autoWorktree: true });
  const { session } = await api("sessions", "POST", { cwd: sub }, 201);
  const root = app.store.listWorktrees()[0].path;
  writeFileSync(join(root, "module/readme"), "edited module documentation");
  const { session: derived } = await api("sessions", "POST", { cwd: root }, 201);
  expect(derived.cwd).not.toBe(root);
  writeFileSync(join(derived.cwd, "module/readme"), "derived module documentation");
  await app.close();
  app = await start();
  await app.kernel.mountPlugin(workspace, undefined, { config: { allowWrite: true } });
  let prompt = "";
  await app.kernel.mountPlugin({
    name: "test:pins",
    setup(ctx) {
      ctx.registerBackend({
        ...ctx.kernel.getBackend("local:harness")!,
        id: "test:module",
        async run(req, emit) {
          prompt = req.systemPrompt;
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const trees = app.store.listWorktrees();
  for (const [owner, expected] of [
    [session, "edited module documentation"],
    [derived, "derived module documentation"],
  ] as const) {
    expect(trees.find((tree) => tree.path === owner.cwd)).toMatchObject({
      repoRoot: repo,
      projectId: project.id,
      projectRelativePath: "module",
    });
    for (const cwd of [owner.cwd, join(owner.cwd, "module")]) {
      const write = () =>
        app.kernel.callTool(
          "workspace_write_file",
          { path: "probe", content: "test" },
          { cwd, sessionId: owner.id, signal: new AbortController().signal },
        );
      expect((await write()).isError).toBe(true);
      expect(existsSync(join(cwd, "probe"))).toBe(false);
      const chat = app.store.createSession({ cwd, backendId: "test:module" });
      const run = app.runManager.submit({ sessionId: chat.id, prompt: "query" });
      if (run.kind !== "stream") throw Error(run.kind);
      await new Response(run.stream).text();
      expect(prompt).toContain("module policy");
      expect(prompt).toContain(expected);
      expect(prompt).not.toContain("base");
    }
  }
  await api("projects/" + project.id, "PUT", { trusted: true });
  expect(
    (
      await app.kernel.callTool(
        "workspace_write_file",
        { path: "probe", content: "test" },
        { cwd: root, sessionId: session.id, signal: new AbortController().signal },
      )
    ).isError,
  ).toBe(false);
});
