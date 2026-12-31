import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

let dir: string, app: VidecyApp;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-ssh-"));
  const dbPath = join(dir, "old.db");
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,backend_id TEXT,model TEXT,cwd TEXT,created_at INTEGER,updated_at INTEGER);
    INSERT INTO sessions VALUES('old','local','local:harness',NULL,'/',1,1)`);
  db.close();
  app = await createVidecyApp({ cwd: dir, pluginsDir: join(dir, "plugins"), dbPath, watchPlugins: false });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});
async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await app.fetch(
    new Request("http://localhost/api/" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const data = (await res.json()) as any;
  expect(res.status, path + " " + data.error).toBe(status);
  return data;
}

test("legacy sessions migrate, branches inherit SSH bindings, deletion preserves history", async () => {
  await api("sessions", "POST", { remoteHostId: "missing" }, 404);
  const host = app.store.remoteHosts.create({ name: "cloud", host: "srv", defaultCwd: "~/repo" });
  const remoteHostId = host.id;
  await api("sessions", "POST", { remoteHostId, useWorktree: true }, 400);
  await api("settings/secrets/REMOTE_TEST", "PUT", { value: "example-remote-secret" });
  await api("sessions", "POST", { remoteHostId, remoteCwd: "~/example-remote-secret" }, 400);
  await api("sessions", "POST", { remoteHostId, password: "forbidden" }, 400);
  await api("sessions", "POST", { remoteHostId, remoteCwd: "~/../etc" }, 400);
  await api("sessions", "POST", { remoteCwd: "/tmp" }, 400);
  const { session } = await api("sessions", "POST", { remoteHostId }, 201);
  expect(session).toMatchObject({ cwd: dir, remoteHostId, remoteCwd: "~/repo" });
  expect((await api("sessions?remoteHostId=local")).sessions.map((s: any) => s.id)).toEqual(["old"]);
  const url = "sessions/" + session.id;
  await api(url, "PATCH", { remoteCwd: "/a\nb" }, 400);
  await api(url, "PATCH", { remoteHostId: "missing" }, 404);
  await api(url, "PATCH", { remoteCwd: "~/example-remote-secret" }, 400);
  expect((await api(url, "PATCH", { remoteCwd: null })).session.remoteCwd).toBeUndefined();
  await api(url, "PATCH", { remoteCwd: "/src/custom" });
  expect((await api("sessions?q=custom&remoteHostId=" + remoteHostId)).sessions).toHaveLength(1);
  const msg = app.store.appendMessage({ sessionId: session.id, role: "assistant", content: "saved" });
  expect(app.store.branchSession(session.id, msg.id, session.backendId)).toMatchObject({
    remoteHostId,
    remoteCwd: "/src/custom",
  });
  expect((await api(url, "PATCH", { remoteHostId: null })).session.remoteCwd).toBeUndefined();
  await api(url, "PATCH", { remoteHostId });
  expect(app.store.remoteHosts.delete(remoteHostId)).toBe(true);
  expect(app.store.listSessions({ remoteHostId: "local" })).toHaveLength(3);
  expect(app.store.getSession(session.id)?.remoteCwd).toBeUndefined();
  expect(app.store.listMessages(session.id)[0].content).toBe("saved");
});

const base = "ext/remote-hosts/";
async function mount() {
  const sshBin = join(dir, "ssh"),
    sshConfigPath = join(dir, "config");
  writeFileSync(
    sshBin,
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
export HOME="$PWD" PATH="$PWD:$PATH"
printf '%s\\0' "$@" > argv
if read -r line; then exit 91; fi
while [ "$1" != "--" ]; do shift; done
case "$2" in
  fail) echo "failure ssh-sensitive-value" >&2; exit 255;;
  wait) echo $$ > pid; exec sleep 60;;
  race)
    if mkdir first-probe 2>/dev/null; then
      while [ ! -f release ]; do sleep 0.01; done
      exit 255
    fi;;

esac
printf '%s\\n' "$3" | /bin/sh
`,
  );
  chmodSync(sshBin, 0o700);
  symlinkSync("/bin/true", join(dir, "codex"));
  const modulePath = join(process.cwd(), "plugins/remote-hosts.ts");
  await Bun.write(
    join(dir, "plugins/remote-hosts.ts"),
    `
    import { createRemoteHostsPlugin } from ${JSON.stringify(modulePath)};
    export default createRemoteHostsPlugin(${JSON.stringify({ sshBin, sshConfigPath })});
  `,
  );
  await app.close();
  app = await createVidecyApp({
    cwd: dir,
    pluginsDir: join(dir, "plugins"),
    dbPath: join(dir, "old.db"),
    watchPlugins: false,
  });
  return sshConfigPath;
}
const create = async (input: object) => (await api(base + "hosts", "POST", { name: "Cloud", ...input }, 201)).host;
test("host CRUD, alias conflicts, credential and SSH option validation before persistence", async () => {
  await mount();
  const host = await create({ host: "::1", sshConfigAlias: "dev" });
  await api(base + "hosts", "POST", { name: "duplicate", sshConfigAlias: "dev" }, 409);
  await api(base + "hosts", "POST", { id: host.id, name: "duplicate", sshConfigAlias: "dev" }, 400);
  for (const key of ["password", "passphrase", "privateKey", "privateKeyContent"]) {
    await api(base + "hosts", "POST", { name: "bad", host: "dev", [key]: "forbidden" }, 400);
    await api(base + "hosts", "PUT", { id: host.id, [key]: "forbidden" }, 400);
  }
  for (const key of ["host", "user", "sshConfigAlias", "identityFile"])
    for (const value of ["-oProxyCommand=test", "--help", "a b", "a;b", "a`b", "a\nb"])
      await api(base + "hosts", "PUT", { id: host.id, [key]: value }, 400);
  for (const patch of [
    { host: "bad@target" },
    { port: 0 },
    { port: 65536 },
    { identityFile: "/a/../b" },
    { identityFile: "/a;b" },
    { defaultCwd: "~/.." },
  ])
    await api(base + "hosts", "PUT", { id: host.id, ...patch }, 400);
  for (const key of ["sshBin", "sshConfigPath", "password"])
    await api("plugins/remote-hosts/config", "PUT", { config: { [key]: "bad" } }, 400);
  expect(app.pluginHost.getPluginConfig("remote-hosts")).not.toHaveProperty("sshBin");
  await api(base + "hosts", "PUT", { id: host.id, name: "new" });
  expect((await api(base + "hosts")).hosts).toMatchObject([{ name: "new", host: "::1", defaultCwd: "~" }]);
  const { session } = await api("sessions", "POST", { remoteHostId: host.id }, 201);
  app.store.appendMessage({ sessionId: session.id, role: "user", content: "keep" });
  await api(base + "hosts?id=" + host.id, "DELETE");
  expect(app.store.getSession(session.id)?.remoteHostId).toBeUndefined();
  expect(app.store.listMessages(session.id)[0].content).toBe("keep");
  await api(base + "hosts?id=" + host.id, "DELETE", undefined, 404);
});
test("SSH config parsing and import are read only, selective and idempotent", async () => {
  const path = await mount();
  expect((await api(base + "ssh-config")).exists).toBe(false);
  const fixture =
    "Host *\n User default\nHost dev prod -bad !omitted a?\n HostName box.local\n User alice\n Port 2222\n IdentityFile ~/.ssh/key\nMatch all\n User wrong\nHost invalid\n HostName -evil\n";
  writeFileSync(path, fixture);
  const { entries } = await api(base + "ssh-config");
  expect(entries).toHaveLength(2);
  expect(entries[0]).toEqual({
    alias: "dev",
    host: "box.local",
    user: "alice",
    port: 2222,
    identityFile: "~/.ssh/key",
    alreadyImported: false,
  });
  const url = base + "import-ssh-config";
  expect((await api(url, "POST", { aliases: ["prod"] })).imported[0].sshConfigAlias).toBe("prod");
  expect((await api(url, "POST", {})).imported).toHaveLength(1);
  expect((await api(url, "POST", {})).skipped).toHaveLength(2);
  expect((await api(base + "ssh-config")).entries[0].alreadyImported).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(fixture);
});
test("real SSH argv, probe persistence, redacted failure, timeout and plugin disposal", async () => {
  await mount();
  const host = await create({ host: "dev", port: 2201, user: "alice", identityFile: "~/.ssh/key" });
  const probe = (id: string, timeoutMs?: number) => api(base + "probe", "POST", { id, timeoutMs });
  const result = await probe(host.id);
  expect(result.probe).toMatchObject({
    ok: true,
    cwdExists: true,
    resolvedCwd: dir,
    tools: { git: true, codex: true },
  });
  expect(result.probe.os).toBeTruthy();
  expect(result.probe.arch).toBeTruthy();
  expect(app.store.remoteHosts.get(host.id)).toMatchObject({
    status: "online",
    lastCheckedAt: result.probe.checkedAt,
    probe: result.probe,
  });
  const args = readFileSync(join(dir, "argv"), "utf8").split("\0").slice(0, -1);
  expect(args.slice(-3, -1)).toEqual(["--", "dev"]);
  for (const arg of [
    "-T",
    "-n",
    "BatchMode=yes",
    "NumberOfPasswordPrompts=0",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=2",
    "LogLevel=ERROR",
    "IdentitiesOnly=yes",
  ])
    expect(args).toContain(arg);
  for (const [flag, value] of [
    ["-p", "2201"],
    ["-l", "alice"],
    ["-i", "~/.ssh/key"],
    ["-o", "BatchMode=yes"],
  ])
    expect(args[args.indexOf(flag) + 1]).toBe(value);
  expect(args.join(" ")).not.toMatch(/StrictHostKeyChecking=no|sh -c/);
  await api("settings/secrets/SSH_TEST", "PUT", { value: "ssh-sensitive-value" });
  const failed = await probe((await create({ host: "fail" })).id);
  expect(failed.host.status).toBe("offline");
  expect(failed.probe.error).toContain("[REDACTED]");
  expect(JSON.stringify(app.store.remoteHosts.list())).not.toContain("ssh-sensitive-value");
  const wait = await create({ host: "wait" });
  expect((await probe(wait.id, 150)).host.status).toBe("offline");
  const pid = join(dir, "pid");
  const dead = () => {
    const child = Number(readFileSync(pid, "utf8"));
    expect(child).toBeGreaterThan(0);
    expect(() => process.kill(child, 0)).toThrow(/ESRCH|No such process/i);
  };
  dead();
  rmSync(pid);
  const pending = probe(wait.id);
  for (let i = 0; i < 100 && !existsSync(pid); i++) await Bun.sleep(10);
  expect(existsSync(pid)).toBe(true);
  await app.kernel.unmountPlugin("remote-hosts");
  expect((await pending).probe.ok).toBe(false);
  dead();
});
test("an earlier failed SSH probe cannot overwrite a later success", async () => {
  await mount();
  const { id } = await create({ host: "race" });
  const probe = () => api(base + "probe", "POST", { id, timeoutMs: 3000 });
  const first = probe();
  const started = join(dir, "first-probe");
  for (let i = 0; i < 100 && !existsSync(started); i++) await Bun.sleep(10);
  expect(existsSync(started)).toBe(true);
  const newer = await probe();
  expect(newer.host.status).toBe("online");
  writeFileSync(join(dir, "release"), "");
  const older = await first;
  expect(older.probe.ok).toBe(false);
  expect(app.store.remoteHosts.get(id)).toEqual(newer.host);
  expect(older.host).toEqual(newer.host);
});

async function gitWorkspace() {
  await mount();
  const root = join(dir, "git");
  mkdirSync(root);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  };
  git("init", "-b", "main");
  const path = join(root, "tracked");
  writeFileSync(path, "before\n");
  git("add", "tracked");
  git("-c", "user.name=Test", "-c", "user.email=t@example.org", "commit", "-m", "init");
  const { id } = await create({ host: "dev", defaultCwd: root });
  return { git, path, get: (route: string) => api(base + route + "?hostId=" + id) };
}

test("detached HEAD preserves the empty current branch and dirty porcelain records", async () => {
  const { git, path, get } = await gitWorkspace();
  git("checkout", "--detach", "HEAD");
  writeFileSync(path, "after\n");
  const changes = await get("changes");
  expect(changes.branch).toBeNull();
  expect(changes.files).toMatchObject([{ path: "tracked", status: " M" }]);
  expect(changes.diff).toContain("+after");
  expect(await get("branches")).toEqual({ isGitRepo: true, current: "", branches: ["main"] });
});

test("remote diff byte cap applies after invalid UTF-8 expands during decoding", async () => {
  const { path, get } = await gitWorkspace();
  writeFileSync(path, Buffer.alloc(90000, 0xff));
  const { diff, truncated } = await get("changes");
  expect(diff).toContain("\uFFFD");
  expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(200000);
  expect(Buffer.byteLength(diff)).toBeGreaterThan(199996);
  expect(truncated).toBe(true);
});

test("remote diff byte cap includes redaction growth and preserves whole Unicode characters", async () => {
  const { path, get } = await gitWorkspace();
  await api("settings/secrets/DIFF_TEST", "PUT", { value: "testkey" });
  writeFileSync(path, "testkey".repeat(16000) + "🦊".repeat(12000));
  const { diff, truncated } = await get("changes");
  expect(diff).toContain("[REDACTED]");
  expect(diff).not.toContain("testkey");
  expect(diff.endsWith("🦊")).toBe(true);
  expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(200000);
  expect(Buffer.byteLength(diff)).toBeGreaterThan(199996);
  expect(truncated).toBe(true);
});

test("remote workspace enforces session scope, handles quoted paths, binary files, limits and real Git changes", async () => {
  await mount();
  const root = join(dir, "repo ' $(touch injected)");
  mkdirSync(root);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  };
  git("init", "-b", "main");
  const write = (name: string, value: string) => writeFileSync(join(root, name), value);
  const quoted = "a'b c.txt";
  write(quoted, "old\n");
  write("before", "rename");
  write("deleted", "gone");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=t@example.org", "commit", "-m", "init");
  git("branch", "feature");
  git("mv", "before", "after");
  git("rm", "deleted");
  write(quoted, "hello\n");
  write("added", "new");
  git("add", "added");
  write("bin", "a\0b");
  write("large", "x".repeat(2000));
  mkdirSync(join(root, "src"));
  write("src/nested", "nested");
  mkdirSync(join(root, "node_modules"));
  write("node_modules/pkg", "ignored");
  symlinkSync(dir, join(root, "escape"));
  symlinkSync(join(dir, "ssh"), join(root, "outside"));
  const { id } = await create({ host: "dev", defaultCwd: root });
  const { session } = await api("sessions", "POST", { remoteHostId: id }, 201);
  const get = (route: string, params: Record<string, string> = {}, status = 200) =>
    api(base + route + "?" + new URLSearchParams({ sessionId: session.id, ...params }), "GET", undefined, status);
  for (const route of ["tree", "changes", "file", "branches", "search"]) {
    await get(route, { hostId: "other" }, 403);
    await get(route, { cwd: "/" }, 403);
    await get(route, { sessionId: "old" }, 400);
    await get(route, { sessionId: "missing" }, 404);
  }
  const tree = await get("tree");
  expect(tree.entries.find((e: any) => e.name === "src").children[0]).toMatchObject({
    kind: "file",
    path: "src/nested",
  });
  expect(JSON.stringify(tree.entries)).not.toMatch(/node_modules|\.git|escape|outside/);
  expect(JSON.stringify(await get("tree", { maxDepth: "1" }))).not.toContain("nested");
  expect(await get("tree", { maxEntries: "1" })).toMatchObject({ truncated: true });
  expect((await get("tree", { maxEntries: "1" })).entries).toHaveLength(1);
  expect(await get("file", { path: quoted })).toMatchObject({ content: "hello\n", size: 6, isBinary: false });
  expect((await get("file", { path: "bin" })).isBinary).toBe(true);
  expect(await get("file", { path: "large", maxBytes: "1024" })).toMatchObject({
    truncated: true,
    content: "x".repeat(1024),
  });
  await get("file", { path: "src" }, 400);
  await get("file", { path: "deleted" }, 404);
  for (const path of ["../ssh", "outside", "escape/ssh", "escape/missing", "/etc", "bad\\path"]) {
    await get("file", { path }, 403);
    await get("changes", { path }, 403);
  }
  const changes = await get("changes");
  expect(changes.branch).toBe("main");
  for (const [path, status] of [
    [quoted, " M"],
    ["after", "R "],
    ["added", "A "],
    ["bin", "??"],
  ])
    expect(changes.files.find((f: any) => f.path === path)).toMatchObject({ status });
  expect(changes.files.find((f: any) => f.path === "after").previousPath).toBe("before");
  expect((await get("changes", { path: quoted })).diff).toContain("+hello");
  expect((await get("changes", { path: "deleted" })).diff).toContain("-gone");
  expect(await get("branches")).toEqual({ isGitRepo: true, current: "main", branches: ["feature", "main"] });
  expect(existsSync(join(dir, "injected"))).toBe(false);
  write(quoted, "z".repeat(250000));
  const large = await get("changes");
  expect(large.truncated).toBe(true);
  expect(Buffer.byteLength(large.diff)).toBeLessThanOrEqual(200000);
  expect((await api(base + "changes?hostId=" + id + "&cwd=~")).isGitRepo).toBe(false);
});

test("local artifact and terminal routes cannot use a remote session's fallback cwd", async () => {
  const { default: artifacts } = await import("../plugins/workspace-artifacts");
  const { default: runner } = await import("../plugins/workspace-runner");
  await app.kernel.mountPlugin(artifacts);
  await app.kernel.mountPlugin(runner);
  const host = app.store.remoteHosts.create({ name: "Cloud", host: "dev" });
  const { session } = await api("sessions", "POST", { remoteHostId: host.id }, 201);
  for (const route of ["workspace-artifacts/tree", "workspace-runner/list"])
    await api("ext/" + route + "?sessionId=" + session.id, "GET", undefined, 404);
  await api("ext/workspace-artifacts/commit", "POST", { sessionId: session.id, message: "test" }, 404);
});

test("remote search quotes literal arguments, isolates the tree and redacts before clipping", async () => {
  await mount();
  const root = join(dir, "repo ' quoted");
  mkdirSync(root);
  const { id } = await create({ host: "dev", defaultCwd: root });
  const search = (q: string, status = 200, params: Record<string, string> = {}) =>
    api(base + "search?" + new URLSearchParams({ hostId: id, q, ...params }), "GET", undefined, status);
  for (const q of ["", "  ", "a\0b", "abc\n", "\rabc", "x".repeat(501)]) await search(q, 400);
  for (const maxResults of ["0", "201", "1.5"]) await search("a", 400, { maxResults });
  const path = "a'b c.txt";
  const args = ["-e", "-n", "--help", "-oProxyCommand=x", "it's [literal]"];
  const secret = "example-vault-boundary-value";
  await api("settings/secrets/SEARCH_TEST", "PUT", { value: secret });
  writeFileSync(join(root, path), [
    args.join(" "), "Needle found", "clip" + ".".repeat(150) + secret,
    secret + ".".repeat(70) + "clip", "clip -----BEGIN PRIVATE KEY-----hidden",
  ].join("\n"));
  for (const folder of [".git", "node_modules"]) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, "ignored"), "needle");
  }
  await search("needle", 403, { cwd: join(root, ".git") });
  writeFileSync(join(root, "binary"), "needle\0data");
  writeFileSync(join(dir, "external"), "needle");
  symlinkSync(dir, join(root, "escape"));
  symlinkSync(join(dir, "external"), join(root, "outside"));
  expect(await search(" nEeDle ")).toEqual({ matches: [{ path, line: 2, snippet: "Needle found" }], truncated: false });
  for (const q of args) expect((await search(q)).matches).toEqual([{ path, line: 1, snippet: args.join(" ") }]);
  const hits = await search("clip");
  expect(hits.matches).toHaveLength(3);
  expect(JSON.stringify(hits)).not.toMatch(/example|vault|boundary|value|PRIVATE KEY|hidden/);
  expect(hits.matches[2].snippet).toBe("clip [REDACTED]");
  expect(await search("clip", 200, { maxResults: "2" })).toEqual({ matches: hits.matches.slice(0, 2), truncated: true });
});

test("remote tree keeps siblings before descendants with GNU and portable find", async () => {
  await mount();
  const root = join(dir, "portable");
  mkdirSync(join(root, "a"), { recursive: true });
  for (let i = 0; i < 80; i++) writeFileSync(join(root, "a", String(i)), "中文");
  writeFileSync(join(root, "root.txt"), "top");
  const { id } = await create({ host: "dev", defaultCwd: root });
  const tree = () => api(base + "tree?hostId=" + id + "&maxEntries=3");
  const gnu = await tree();
  writeFileSync(join(dir, "find"), '#!/bin/sh\nfor arg do if [ "$arg" = -printf ]; then exit 1; fi; done\nexec /usr/bin/find "$@"\n', { mode: 0o700 });
  const portable = await tree();
  for (const result of [gnu, portable]) {
    expect(result.truncated).toBe(true);
    expect(result.entries[1]).toMatchObject({ path: "root.txt", size: 3 });
    expect(result.entries[0].children).toMatchObject([{ size: 6 }]);
  }
});

test("remote byte boundaries preserve Unicode and never expose a partial Vault value", async () => {
  const { path, get } = await gitWorkspace();
  const { id } = app.store.remoteHosts.list()[0];
  for (const char of ["中", "🦊"]) {
    const prefix = "x".repeat(1023);
    writeFileSync(path, prefix + char);
    expect(await api(base + "file?hostId=" + id + "&path=tracked&maxBytes=1024")).toMatchObject({ content: prefix, truncated: true });
  }
  const secret = "boundary-sensitive-fragment";
  await api("settings/secrets/BOUNDARY_TEST", "PUT", { value: secret });
  writeFileSync(path, secret.repeat(9000));
  const { diff, truncated } = await get("changes");
  expect(truncated).toBe(true);
  expect(diff).not.toContain("boundary");
});

test("subdirectory rename preserves the outside source path", async () => {
  const { git } = await gitWorkspace();
  mkdirSync(join(dir, "git/sub"));
  git("mv", "tracked", "sub/new");
  writeFileSync(join(dir, "git/unrelated"), "outside");
  git("add", "unrelated");
  const [host] = app.store.remoteHosts.list();
  const { session } = await api("sessions", "POST", { remoteHostId: host.id, remoteCwd: join(dir, "git/sub") }, 201);
  const changes = await api(base + "changes?sessionId=" + session.id);
  expect(changes.files).toMatchObject([{ path: "new", previousPath: "tracked", status: "R " }]);
  expect(JSON.stringify(changes)).not.toContain("unrelated");
});

test("remote search treats find placeholders as literal queries", async () => {
  await mount();
  const root = join(dir, "braces");
  mkdirSync(root);
  writeFileSync(join(root, "main.ts"), "let f = () => {}\nhello {}");
  const { id } = await create({ host: "dev", defaultCwd: root });
  for (const [q, lines] of [["{}", [1, 2]], ["hello {}", [2]], ["let f = () => {}", [1]]] as const) {
    const data = await api(base + "search?" + new URLSearchParams({ hostId: id, q }));
    expect(data.matches.map((m: { line: number }) => m.line)).toEqual(lines);
  }
});

test("remote search streams full long lines through redaction before counting and clipping", async () => {
  await mount();
  const root = join(dir, "long-lines");
  mkdirSync(root);
  await api("settings/secrets/STREAM_TEST", "PUT", { value: "stream-boundary-sensitive" });
  for (let i = 0; i < 6; i++)
    writeFileSync(join(root, i + ".txt"), "文".repeat(150000) + "hit" + ".".repeat(150) + "stream-boundary-sensitive");
  const { id } = await create({ host: "dev", defaultCwd: root });
  for (const max of [5, 6]) {
    const data = await api(base + "search?hostId=" + id + "&q=hit&maxResults=" + max);
    expect(data.matches).toHaveLength(max);
    expect(data.truncated).toBe(max === 5);
    for (const match of data.matches) {
      expect(match.line).toBe(1);
      expect(match.snippet).toBe("文".repeat(80) + "hit" + ".".repeat(150) + "[REDACT");
    }
  }
}, 30_000); // Two searches through 2.7 MB of real SSH output each.

test("remote tree distinguishes actual depth overflow from empty and pruned children", async () => {
  await mount();
  const root = join(dir, "depth");
  const folder = join(root, "a/b/c/d/e/f");
  mkdirSync(join(folder, "node_modules"), { recursive: true });
  const { id } = await create({ host: "dev", defaultCwd: root });
  const tree = () => api(base + "tree?hostId=" + id + "&maxDepth=6");
  expect((await tree()).truncated).toBe(false);
  writeFileSync(join(folder, "deep.txt"), "deep");
  const result = await tree();
  expect(result.truncated).toBe(true);
  expect(JSON.stringify(result.entries)).not.toContain("deep.txt");
  expect((await api(base + "tree?hostId=" + id + "&maxDepth=7")).truncated).toBe(false);
});

test("aborting a workspace request terminates its hanging SSH process immediately", async () => {
  await mount();
  const { id } = await create({ host: "wait" });
  const pidFile = join(dir, "pid");
  const controller = new AbortController();
  const pending = app.fetch(new Request("http://localhost/api/" + base + "search?hostId=" + id + "&q=text", {
    signal: controller.signal,
  }));
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await Bun.sleep(10);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(0);
  controller.abort();
  const response = await Promise.race([pending, Bun.sleep(1000).then(() => null)]);
  expect(response?.status).toBe(499);
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
});

test("remote search keeps both snippet boundaries on complete Unicode code points", async () => {
  await mount();
  const root = join(dir, "unicode");
  mkdirSync(root);
  const head = "testemoji" + "a".repeat(150);
  const tail = "b".repeat(79) + "testemoji";
  writeFileSync(join(root, "emoji.txt"), head + "🦊end\nstart🦊" + tail);
  const { id } = await create({ host: "dev", defaultCwd: root });
  const { matches } = await api(base + "search?hostId=" + id + "&q=testemoji");
  expect(matches).toHaveLength(2);
  for (const { snippet } of matches) {
    expect(snippet.isWellFormed()).toBe(true);
    expect(snippet).not.toMatch(/[\uFFFD\uD800-\uDFFF]/u);
  }
  expect(matches[0].snippet).toBe(head);
  expect(matches[1].snippet).toBe(tail);
});
