import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

const tempDirs: string[] = [];
const apps: VidecyApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createTestApp(workspaceDir: string, pluginsDir?: string): Promise<VidecyApp> {
  const stateDir = await makeTempDir("videcy-art-state-");
  const pDir = pluginsDir ?? join(stateDir, "plugins");
  await mkdir(pDir, { recursive: true });
  const source = await readFile(join(process.cwd(), "plugins/workspace-artifacts.ts"), "utf8");
  // Point relative imports to the real project src/ so the isolated pluginsDir loads cleanly.
  const rewritten = source
    .replaceAll("../src/core/", join(process.cwd(), "src/core/"));
  await writeFile(join(pDir, "fixture-workspace-artifacts.ts"), rewritten, "utf8");

  const app = await createVidecyApp({
    cwd: workspaceDir,
    pluginsDir: pDir,
    dbPath: join(stateDir, "videcy.sqlite"),
    watchPlugins: false,
  });
  apps.push(app);
  return app;
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`);
  }
}

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("workspace-artifacts plugin", () => {
  test("lists tree respecting ignored dirs, maxDepth, maxEntries, and symlink boundaries", async () => {
    const root = await makeTempDir("videcy-ws-tree-");
    const outside = await makeTempDir("videcy-ws-outside-");
    await writeFile(join(outside, "secret.txt"), "top-secret");

    await mkdir(join(root, "src/nested/deep"), { recursive: true });
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "README.md"), "# Hello");
    await writeFile(join(root, "src/index.ts"), "export const x = 1;\n");
    await writeFile(join(root, "src/nested/deep/leaf.ts"), "export const y = 2;\n");
    await writeFile(join(root, "node_modules/pkg/index.js"), "module.exports = {};");
    await writeFile(join(root, "dist/bundle.js"), "console.log(1);");
    await symlink(join(outside, "secret.txt"), join(root, "escape-link.txt"));

    const app = await createTestApp(root);
    const res = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree?maxDepth=2"));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      cwd: string;
      entries: Array<{ name: string; path: string; kind: string; children?: Array<{ name: string; path: string; children?: unknown[] }> }>;
      totalFiles: number;
      truncated: boolean;
    };
    expect(data.cwd).toBe(await realpath(root));
    const names = data.entries.map((e) => e.name);
    expect(names).toEqual(["src", "README.md"]);
    expect(names).not.toContain("node_modules");
    expect(names).not.toContain("dist");
    expect(names).not.toContain("escape-link.txt");

    // maxDepth=2 stops before expanding src/nested/deep
    const srcDir = data.entries[0]!;
    const nestedDir = srcDir.children?.find((c) => c.name === "nested");
    expect(nestedDir?.children).toEqual([]);

    // maxEntries truncation
    const truncRes = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree?maxEntries=1"));
    const truncData = (await truncRes.json()) as { truncated: boolean; entries: unknown[] };
    expect(truncData.truncated).toBe(true);
    expect(truncData.entries).toHaveLength(1);
  });

  test("rejects path traversal, sibling-prefix escape, symlink escape, and sessionId/cwd mismatch with 403", async () => {
    const parent = await makeTempDir("videcy-ws-sec-");
    const root = join(parent, "app");
    const sibling = join(parent, "app-secret");
    await mkdir(root, { recursive: true });
    await mkdir(sibling, { recursive: true });
    await writeFile(join(root, "ok.txt"), "hello world");
    await writeFile(join(sibling, "leak.txt"), "sibling secret");
    await symlink(join(sibling, "leak.txt"), join(root, "symlink-leak.txt"));

    const app = await createTestApp(root);
    const session = app.store.createSession({ title: "s1", backendId: "local:harness", cwd: root });

    // Path traversal (../)
    const r1 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/file?path=../app-secret/leak.txt"),
    );
    expect(r1.status).toBe(403);

    // Absolute sibling-prefix path
    const r2 = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/file?path=${encodeURIComponent(join(sibling, "leak.txt"))}`),
    );
    expect(r2.status).toBe(403);

    // Symlink escape
    const r3 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/file?path=symlink-leak.txt"),
    );
    expect(r3.status).toBe(403);

    // sessionId + mismatched cwd
    const r4 = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-artifacts/file?sessionId=${encodeURIComponent(session.id)}&cwd=${encodeURIComponent(sibling)}&path=ok.txt`,
      ),
    );
    expect(r4.status).toBe(403);

    // Unknown sessionId -> 404
    const r5 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/file?sessionId=missing-session&path=ok.txt"),
    );
    expect(r5.status).toBe(404);

    // Valid read with matching sessionId
    const ok = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-artifacts/file?sessionId=${encodeURIComponent(session.id)}&path=ok.txt`,
      ),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ path: "ok.txt", isBinary: false, truncated: false, content: "hello world" });
  });

  test("detects binary files and truncates oversized text files", async () => {
    const root = await makeTempDir("videcy-ws-bin-");
    await writeFile(join(root, "img.bin"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    await writeFile(join(root, "big.txt"), "A".repeat(4096));

    const app = await createTestApp(root);

    const binRes = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/file?path=img.bin"));
    expect(binRes.status).toBe(200);
    expect(await binRes.json()).toMatchObject({ path: "img.bin", isBinary: true, content: "" });

    const bigRes = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/file?path=big.txt&maxBytes=1024"),
    );
    expect(bigRes.status).toBe(200);
    const big = (await bigRes.json()) as { truncated: boolean; content: string; size: number };
    expect(big.size).toBe(4096);
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBe(1024);
  });

  test("returns isGitRepo: false for non-git directory and returns branch/files/diff for real git repo", async () => {
    const nonGit = await makeTempDir("videcy-ws-nongit-");
    const gitRepo = await makeTempDir("videcy-ws-git-");
    await writeFile(join(nonGit, "plain.txt"), "no git here");

    await git(gitRepo, "init");
    await git(gitRepo, "config", "user.email", "test@example.com");
    await git(gitRepo, "config", "user.name", "Test User");
    await writeFile(join(gitRepo, "a.txt"), "line1\nline2\n");
    await writeFile(join(gitRepo, "b.txt"), "keep\n");
    await git(gitRepo, "add", ".");
    await git(gitRepo, "commit", "-m", "init");

    // Modify a.txt and add untracked c.txt
    await writeFile(join(gitRepo, "a.txt"), "line1\nline2-changed\n");
    await writeFile(join(gitRepo, "c.txt"), "new untracked file\n");

    const app = await createTestApp(nonGit);

    // Non-git directory
    const rNonGit = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(nonGit)}`),
    );
    expect(rNonGit.status).toBe(200);
    expect(await rNonGit.json()).toMatchObject({
      isGitRepo: false,
      branch: null,
      files: [],
      diff: "",
      truncated: false,
    });

    // Real git repo
    const rGit = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(gitRepo)}`),
    );
    expect(rGit.status).toBe(200);
    const gitData = (await rGit.json()) as {
      isGitRepo: boolean;
      branch: string | null;
      files: Array<{ path: string; status: string; unstaged: boolean; untracked: boolean }>;
      diff: string;
    };
    expect(gitData.isGitRepo).toBe(true);
    expect(typeof gitData.branch).toBe("string");
    expect(gitData.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "a.txt", unstaged: true, untracked: false }),
        expect.objectContaining({ path: "c.txt", untracked: true }),
      ]),
    );
    expect(gitData.diff).toContain("-line2");
    expect(gitData.diff).toContain("+line2-changed");

    // Single-file diff & traversal guard
    const rSingle = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(gitRepo)}&path=b.txt`),
    );
    expect(rSingle.status).toBe(200);
    expect(((await rSingle.json()) as { diff: string }).diff).toBe("");

    const rEscape = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(gitRepo)}&path=../escape`),
    );
    expect(rEscape.status).toBe(403);
  });

  test("unregisters /api/ext routes immediately on disable, reload, and unload, and enforces 405/400/500", async () => {
    const root = await makeTempDir("videcy-ws-life-");
    await writeFile(join(root, "a.txt"), "hello");
    const app = await createTestApp(root);

    // GET /api/plugins lists registered routes
    const pluginsRes = await app.fetch(new Request("http://localhost/api/plugins"));
    const pluginsData = (await pluginsRes.json()) as { routes: Array<{ fullPath: string; method: string }> };
    expect(pluginsData.routes.map((r) => `${r.method} ${r.fullPath}`)).toEqual(
      expect.arrayContaining([
        "GET /api/ext/workspace-artifacts/tree",
        "GET /api/ext/workspace-artifacts/file",
        "GET /api/ext/workspace-artifacts/changes",
      ]),
    );

    // 405 Method Not Allowed with Allow header
    const r405 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/tree", { method: "POST" }),
    );
    expect(r405.status).toBe(405);
    expect(r405.headers.get("Allow")).toBe("GET");

    // 400 Invalid route encoding
    const r400 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/%E0%A4%A"),
    );
    expect(r400.status).toBe(400);

    // Disable plugin -> 404 immediately
    await app.pluginHost.setPluginEnabled("workspace-artifacts", false);
    const rDisabled = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree"));
    expect(rDisabled.status).toBe(404);

    // Re-enable plugin -> 200 again
    await app.pluginHost.setPluginEnabled("workspace-artifacts", true);
    const rReenabled = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree"));
    expect(rReenabled.status).toBe(200);

    // Hot-reload replacing route set -> old route becomes 404, new route works
    const saveRes = await app.pluginHost.saveAndReloadPlugin(
      "fixture-workspace-artifacts.ts",
      `export default {
        name: "workspace-artifacts",
        setup(ctx) {
          ctx.registerRoute({ method: "GET", path: "/v2", handler: () => new Response("v2") });
          ctx.registerRoute({ method: "GET", path: "/boom", handler: () => { throw new Error("kaboom"); } });
          ctx.registerRoute({ method: "GET", path: "/bad-return", handler: () => ("not-a-response" as unknown as Response) });
        },
      };`,
    );
    expect(saveRes.status.status).toBe("loaded");
    expect((await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree"))).status).toBe(404);
    expect(await (await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/v2"))).text()).toBe("v2");

    // 500 on handler error or non-Response return
    const rBoom = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/boom"));
    expect(rBoom.status).toBe(500);
    expect(await rBoom.json()).toMatchObject({ error: "kaboom" });

    const rBad = await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/bad-return"));
    expect(rBad.status).toBe(500);

    // Unmount -> 404
    await app.kernel.unmountPlugin("workspace-artifacts");
    expect((await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/v2"))).status).toBe(404);
  });

  test("POST /api/plugins/verify dry-runs workspace-artifacts and reports capabilities.routes without polluting kernel", async () => {
    const root = await makeTempDir("videcy-ws-verify-");
    const emptyPluginsDir = await makeTempDir("videcy-ws-empty-plugins-");
    const stateDir = await makeTempDir("videcy-ws-verify-state-");
    const app = await createVidecyApp({
      cwd: root,
      pluginsDir: emptyPluginsDir,
      dbPath: join(stateDir, "videcy.sqlite"),
      watchPlugins: false,
    });
    apps.push(app);

    const realHost = app.pluginHost;
    // Verify against real repo plugins/ directory so relative imports resolve
    const realSource = await readFile(join(process.cwd(), "plugins/workspace-artifacts.ts"), "utf8");
    const res = await app.fetch(
      new Request("http://localhost/api/plugins/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: "workspace-artifacts.ts",
          source: realSource
            .replaceAll("../src/core/", join(process.cwd(), "src/core/")),
        }),
      }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; pluginName: string; capabilities: { routes: string[] } };
    expect(data.ok).toBe(true);
    expect(data.pluginName).toBe("workspace-artifacts");
    expect(data.capabilities.routes).toEqual([
      "POST /api/ext/workspace-artifacts/checkout",
      "GET /api/ext/workspace-artifacts/branches",
      "GET /api/ext/workspace-artifacts/search",
      "POST /api/ext/workspace-artifacts/commit-message",
      "POST /api/ext/workspace-artifacts/apply-ignore",
      "GET /api/ext/workspace-artifacts/git-info",
      "POST /api/ext/workspace-artifacts/stage",
      "POST /api/ext/workspace-artifacts/commit",
      "GET /api/ext/workspace-artifacts/tree",
      "GET /api/ext/workspace-artifacts/file",
      "GET /api/ext/workspace-artifacts/changes",
    ]);
    // Live kernel remains unpolluted
    expect(app.kernel.listRoutes()).toEqual([]);
    expect((await app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/tree"))).status).toBe(404);
    void realHost;
  });

  test("handles UTF-8 filenames in git status/diff, streams large diffs with truncation, and returns 400 on symlink loops (ELOOP)", async () => {
    const gitRepo = await makeTempDir("videcy-ws-edge-");
    await git(gitRepo, "init");
    await git(gitRepo, "config", "user.email", "test@example.com");
    await git(gitRepo, "config", "user.name", "Test User");
    await writeFile(join(gitRepo, "测试文件.txt"), "初始内容\n");
    await writeFile(join(gitRepo, "large.txt"), "0".repeat(100) + "\n");
    await git(gitRepo, "add", ".");
    await git(gitRepo, "commit", "-m", "init");

    // Modify UTF-8 file and create a >250KB diff in large.txt
    await writeFile(join(gitRepo, "测试文件.txt"), "更新内容\n");
    await writeFile(join(gitRepo, "large.txt"), ("X".repeat(100) + "\n").repeat(2500));

    // Create a circular symlink loop (a -> b, b -> a)
    await symlink(join(gitRepo, "loop-b"), join(gitRepo, "loop-a"));
    await symlink(join(gitRepo, "loop-a"), join(gitRepo, "loop-b"));

    const app = await createTestApp(gitRepo);

    await git(gitRepo, "branch", "phase4/topic");
    const base = "http://localhost/api/ext/workspace-artifacts";
    const branches = () => app.fetch(new Request(base + "/branches")).then((r) => r.json());
    expect(await branches()).toMatchObject({ isGitRepo: true, branches: expect.arrayContaining(["phase4/topic"]) });
    for (const [branch, status] of [["--detach", 400], ["missing", 404], ["phase4/topic", 200]] as const) {
      const response = await app.fetch(new Request(base + "/checkout", {
        method: "POST", body: JSON.stringify({ branch }),
      }));
      expect(response.status).toBe(status);
    }
    expect(await branches()).toMatchObject({ current: "phase4/topic" });

    // UTF-8 filename appears unescaped in git status and works with single-file diff
    const rUtf8 = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(gitRepo)}&path=${encodeURIComponent("测试文件.txt")}`,
      ),
    );
    expect(rUtf8.status).toBe(200);
    const utf8Data = (await rUtf8.json()) as {
      files: Array<{ path: string }>;
      diff: string;
    };
    expect(utf8Data.files.some((f) => f.path === "测试文件.txt")).toBe(true);
    expect(utf8Data.diff).toContain("更新内容");

    // Streaming truncation for large diff (> 200_000 bytes)
    const rLarge = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-artifacts/changes?cwd=${encodeURIComponent(gitRepo)}`),
    );
    expect(rLarge.status).toBe(200);
    const largeData = (await rLarge.json()) as { truncated: boolean; diff: string };
    expect(largeData.truncated).toBe(true);
    expect(largeData.diff.length).toBeLessThanOrEqual(200_000);

    // ELOOP returns 400 instead of 500
    const rLoopFile = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/file?path=loop-a"),
    );
    expect(rLoopFile.status).toBe(400);

    const rLoopChanges = await app.fetch(
      new Request("http://localhost/api/ext/workspace-artifacts/changes?path=loop-a"),
    );
    expect(rLoopChanges.status).toBe(400);
  });
});

test("stage and commit operate on literal paths in a disposable workspace only",async()=>{
  const root=await makeTempDir("videcy-write-");
  const app=await createTestApp(root);
  const post=(route:string,body:object)=>app.fetch(new Request("http://localhost/api/ext/workspace-artifacts/"+route,{method:"POST",body:JSON.stringify(body)}));
  expect((await post("commit",{message:"empty"})).status).toBe(400);
  await git(root,"init","-q");
  await git(root,"config","user.name","fixture");
  await git(root,"config","user.email","test@example.invalid");
  await writeFile(join(root,"-file"),"text");
  await symlink(tmpdir(),join(root,"outside"));
  for(const path of ["../escape","outside","outside/missing"]) expect((await post("stage",{paths:[path]})).status).toBe(403);
  for(const message of [" ","a\0","a".repeat(4001),"empty"]) expect((await post("commit",{message})).status).toBe(400);
  const paths=["-file"];
  expect((await post("stage?sessionId=%20",{cwd:tmpdir(),paths})).status).toBe(403);
  expect((await post("stage",{paths})).status).toBe(200);
  expect((await post("stage",{paths,unstage:true})).status).toBe(200);
  expect((await post("commit",{message:"empty before initial commit"})).status).toBe(400);
  expect((await post("stage",{paths})).status).toBe(200);
  expect(await (await post("commit",{message:"literal $(echo foo)"})).json()).toMatchObject({ok:true,hash:expect.stringMatching(/^[a-f0-9]{40,64}$/)});
  await writeFile(join(root,"-file"),"updated");
  expect((await post("stage",{paths})).status).toBe(200);
  expect((await post("stage",{paths,unstage:true})).status).toBe(200);
  expect((await post("commit",{message:"empty"})).status).toBe(400);
  await rm(join(root,"outside"));
  expect((await post("commit",{message:"include changes",stageAll:true})).status).toBe(200);
});

for (const [oldPath, newPath] of [["old", "new"], ["旧文件 -> old", "新文件 -> new"]]) {
  test(`unstaging a rename clears both sides of the cached diff (${oldPath})`, async () => {
    const root = await makeTempDir("videcy-rename-");
    const app = await createTestApp(root);
    const url = "http://localhost/api/ext/workspace-artifacts/";
    await git(root, "init", "-q");
    await git(root, "config", "user.name", "fixture");
    await git(root, "config", "user.email", "test@example.invalid");
    await writeFile(join(root, oldPath), "unchanged\n");
    const initial = await app.fetch(new Request(url + "commit", {
      method: "POST", body: JSON.stringify({ message: "initial", stageAll: true }),
    }));
    expect(initial.status).toBe(200);
    await git(root, "mv", "--", oldPath, newPath);
    const changes = await app.fetch(new Request(url + "changes"));
    expect(changes.status).toBe(200);
    const { files } = await changes.json() as { files: { path: string; previousPath?: string }[] };
    expect(files).toHaveLength(1);
    const result = await app.fetch(new Request(url + "stage", {
      method: "POST", body: JSON.stringify({ paths: [files[0].path], unstage: true }),
    }));
    expect(result.status).toBe(200);
    const diff = Bun.spawnSync(["git", "diff", "--cached", "--name-status"], { cwd: root });
    expect(diff.exitCode).toBe(0);
    expect(diff.stdout.toString()).toBe("");
    expect(files[0]).toMatchObject({ path: newPath, previousPath: oldPath, staged: true });
    expect(await readFile(join(root, newPath), "utf8")).toBe("unchanged\n");
  });
}

async function gitWorkspace() {
  const root = await makeTempDir("videcy-index-");
  await git(root, "init", "-q");
  await git(root, "config", "user.name", "fixture");
  await git(root, "config", "user.email", "test@example.invalid");
  const app = await createTestApp(root);
  const api = (route: string, body?: object) => app.fetch(new Request(
    "http://localhost/api/ext/workspace-artifacts/" + route,
    body && { method: "POST", body: JSON.stringify(body) },
  ));
  return { root, api };
}

test("unstage before HEAD preserves edits made after staging", async () => {
  const { root, api } = await gitWorkspace();
  const paths = ["draft"];
  await writeFile(join(root, "draft"), "first");
  expect((await api("stage", { paths })).status).toBe(200);
  await writeFile(join(root, "draft"), "second");
  expect((await api("stage", { paths, unstage: true })).status).toBe(200);
  const index = Bun.spawnSync(["git", "ls-files"], { cwd: root });
  expect(index.exitCode).toBe(0);
  expect(index.stdout.toString()).toBe("");
  expect(await readFile(join(root, "draft"), "utf8")).toBe("second");
});

for (const length of [201, 186]) {
  test(`bulk commit checks file list completeness and reports real HEAD (${length} byte names)`, async () => {
    const { root, api } = await gitWorkspace();
    // Both batches exceed 200 KB in verbose commit output. Only the first exceeds it in status -z.
    const names = Array.from({ length: 1001 }, (_, i) => String(i).padStart(length, "x"));
    for (const name of names) await writeFile(join(root, name), "content\n");
    if (length === 201) {
      // With only untracked files the diff is empty, so only status can cause truncation.
      const untracked = await api("changes");
      expect(untracked.status).toBe(200);
      expect(await untracked.json()).toMatchObject({ diff: "", truncated: true, filesTruncated: true });
      const all = await api("commit", { message: "blind", stageAll: true });
      expect(all.status).toBe(409);
      const index = Bun.spawnSync(["git", "ls-files"], { cwd: root });
      expect(index.exitCode).toBe(0);
      expect(index.stdout.length).toBe(0);
    }
    const staged = await api("stage", { paths: ["."] });
    expect(staged.status).toBe(200);
    expect(await staged.json()).toMatchObject({ filesTruncated: length === 201 });
    const changes = await api("changes");
    expect(changes.status).toBe(200);
    const data = await changes.json() as { files: { path: string }[]; truncated: boolean; filesTruncated: boolean };
    expect(data.truncated).toBe(true);
    if (length === 201) {
      expect(data.filesTruncated).toBe(true);
      expect(data.files.length).toBeGreaterThan(0);
      expect(data.files.length).toBeLessThan(names.length);
      expect(data.files.every(file => file.path.length === length)).toBe(true);
      const blocked = await api("commit", { message: "blind" });
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: expect.stringMatching(/文件列表.*截断/) });
      expect(Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD"], { cwd: root }).exitCode).not.toBe(0);
      return;
    }
    expect(data.files).toHaveLength(names.length);
    const result = await api("commit", { message: "bulk subject\n\nbody" });
    expect(result.status).toBe(200);
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });
    expect(head.exitCode).toBe(0);
    expect(await result.json()).toMatchObject({
      ok: true, hash: head.stdout.toString().trim(), summary: expect.stringContaining("bulk subject"),
    });
    expect(data.filesTruncated).toBe(false);
    const tree = Bun.spawnSync(["git", "ls-tree", "-r", "--name-only", "HEAD"], { cwd: root });
    expect(tree.exitCode).toBe(0);
    expect(tree.stdout.toString().trim().split("\n").sort()).toEqual(names.sort());
  }, 15000);
}

test("commit drains noisy hooks and returns the subject actually recorded by Git", async () => {
  const { root, api } = await gitWorkspace();
  await writeFile(join(root, "draft"), "content");
  await writeFile(join(root, ".git", "hooks", "commit-msg"), [
    "#!/bin/sh",
    "set -e",
    "printf '%0250000d' 0",
    "printf '%0250000d' 0 >&2",
    'echo "reviewed subject" > "$1"',
    "",
  ].join("\n"), { mode: 0o755 });
  const response = await api("commit", { stageAll: true, message: "draft subject" });
  expect(response.status).toBe(200);
  const head = Bun.spawnSync(["git", "log", "-1", "--format=%H%n%s"], { cwd: root });
  expect(head.exitCode).toBe(0);
  const [hash, subject] = head.stdout.toString().trim().split("\n");
  expect(subject).toBe("reviewed subject");
  expect(await response.json()).toMatchObject({ hash, summary: expect.stringContaining(subject) });
});

for (const next of ["commit", "stage"]) {
  test(`concurrent Git writes bind each hash to its own commit before the next ${next}`, async () => {
    const { root, api } = await gitWorkspace();
    const marker = join(root, ".git", "first-hook");
    const alias = join(root, ".git", "repo-alias");
    await symlink(root, alias, "dir");
    await writeFile(join(root, ".git", "hooks", "post-commit"), [
      "#!/bin/sh",
      "if [ ! -f .git/first-hook ]; then",
      "  touch .git/first-hook",
      "  sleep 0.7",
      "fi",
      "",
    ].join("\n"), { mode: 0o755 });
    await writeFile(join(root, "draft"), "first");
    const first = api("commit", { message: "first", stageAll: true });
    // Wait until HEAD moved but the first commit command is still inside post-commit.
    for (let i = 0; i < 200 && !await Bun.file(marker).exists(); i++) await Bun.sleep(10);
    expect(await Bun.file(marker).exists()).toBe(true);
    await writeFile(join(root, "draft"), "second");
    const second = next === "commit" ? api("commit", { cwd: alias, message: "second", stageAll: true })
      : api("stage", { cwd: alias, paths: ["draft"] });
    const winner = await Promise.race([first, second]);
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const last = next === "commit" ? b : await api("commit", { message: "second" });
    expect(last.status).toBe(200);
    const history = Bun.spawnSync(["git", "log", "--reverse", "--format=%H"], { cwd: root });
    expect(history.exitCode).toBe(0);
    const hashes = history.stdout.toString().trim().split("\n");
    expect(hashes).toHaveLength(2);
    expect(await a.json()).toMatchObject({ hash: hashes[0], summary: expect.stringContaining("first") });
    expect(await last.json()).toMatchObject({ hash: hashes[1], summary: expect.stringContaining("second") });
    expect(winner === a).toBe(true);
  });
}
