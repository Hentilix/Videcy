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
import artifacts from "../plugins/workspace-artifacts";
test("commit instructions, language, idempotent ignores and non-force upstream push", async () => {
  await app.kernel.mountPlugin(artifacts);
  const settings = (patch: object, status = 200) => api("settings/git", "PUT", patch, status);
  for (const bad of [
    { defaultRemote: "-x" },
    { branchPrefix: "a..b" },
    { defaultBaseBranch: "--help" },
    { commitInstructions: "a\0" },
    { commitInstructions: "a".repeat(4001) },
  ])
    await settings(bad, 400);
  const post = (action: string, data = {}) => api("ext/workspace-artifacts/" + action, "POST", { cwd: repo, ...data });
  for (const ignoreMode of ["off", "exclude", "gitignore"]) {
    await settings({ ignoreMode });
    await post("apply-ignore");
    await post("apply-ignore");
    expect(readFileSync(join(repo, ".git/info/exclude"), "utf8").split(".videcy/").length).toBe(
      ignoreMode === "off" ? 1 : 2,
    );
    expect(existsSync(join(repo, ".gitignore"))).toBe(ignoreMode === "gitignore");
  }
  const upstream = join(dir, "upstream.git");
  git("init", "--bare", upstream);
  git("remote", "add", "upstream", upstream);
  await settings({ defaultRemote: "upstream", commitInstructions: "subject only" });
  await app.kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerBackend({
        ...ctx.kernel.getBackend("local:harness")!,
        id: "test:msg",
        async run(req, emit) {
          emit({ type: "text_delta", text: req.systemPrompt });
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  await api("settings/models", "PUT", { toolModel: "test:msg" });
  for (const pushAfterCommit of [false, true]) {
    const lang = pushAfterCommit ? "zh" : "en";
    await settings({ pushAfterCommit, appendVidecyBadge: pushAfterCommit, commitMessageLanguage: lang });
    writeFileSync(join(repo, "readme"), lang);
    git("add", "readme");
    const { message } = await post("commit-message");
    expect(message).toContain(lang);
    expect(message).toContain("subject only");
    const result = await post("commit", { message: "test" });
    expect(result.pushed).toBe(pushAfterCommit);
    expect(git("log", "-1", "--format=%B").includes("Powered by Videcy")).toBe(pushAfterCommit);
    expect(!!git("ls-remote", "upstream")).toBe(pushAfterCommit);
  }
  const tip = git("rev-parse", "HEAD");
  git("reset", "--soft", "HEAD~1");
  writeFileSync(join(repo, "readme"), "diverge");
  git("add", "readme");
  expect((await post("commit", { message: "diverge" })).pushed).toBe(false);
  expect(git("ls-remote", "upstream")).toContain(tip);
});
