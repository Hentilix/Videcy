import { beforeEach, afterEach, expect, test } from "bun:test";
import {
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
import { createRemoteHostsPlugin } from "../plugins/remote-hosts";

const base = "ext/remote-hosts/";
const remoteCwd = "~/space ' $(touch injected)";
let dir: string, app: VidecyApp, sessionId: string, hostId: string;
function executable(name: string, script: string) {
  writeFileSync(join(dir, name), "#!/bin/sh\nset -eu\n" + script, { mode: 0o700 });
}
const read = (name: string) => readFileSync(join(dir, name), "utf8");
function request(path: string, method = "GET", body?: unknown) {
  return app.fetch(
    new Request("http://localhost/api/" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await request(path, method, body);
  const data = (await res.json()) as any;
  expect(res.status, path + " " + data.error).toBe(status);
  return data;
}
async function openApp() {
  app = await createVidecyApp({
    cwd: dir,
    dbPath: join(dir, "data.db"),
    pluginsDir: join(dir, "plugins"),
    watchPlugins: false,
  });
  await app.kernel.mountPlugin(
    createRemoteHostsPlugin({
      sshBin: join(dir, "ssh"),
      terminalMaxConcurrent: 1,
      terminalMaxHistory: 2,
      minTimeoutMs: 10,
      terminalMaxOutputBytes: 4096,
    }),
  );
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-remote-"));
  mkdirSync(join(dir, remoteCwd.slice(2)));
  for (const name of ["uname", "hostname", "sleep", "cat", "yes", "head", "sh", "touch"])
    symlinkSync("/usr/bin/" + name, join(dir, name));
  executable(
    "ssh",
    `
cd "$(dirname "$0")"
export HOME="$PWD" PATH="$PWD"
printf '%s\\0' "$@" > argv
while [ "$1" != "--" ]; do shift; done
[ "$2" != offline ] || exit 255
printf '%s\\n' "$3" > script-$$
exec /bin/sh script-$$
`,
  );
  executable(
    "hold",
    `
trap 'wait "$child"; exit 0' TERM
sleep 60 &
child=$!
echo "$$ $child" > "$HOME/pids"
echo ready
wait "$child"
`,
  );
  await openApp();
  hostId = (await api(base + "hosts", "POST", { name: "Dev", host: "dev", defaultCwd: remoteCwd }, 201)).host
    .id;
  sessionId = (await api("sessions", "POST", { remoteHostId: hostId, backendId: "local:harness" }, 201))
    .session.id;
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});
async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw Error("condition timed out: " + check);
}
async function dead() {
  const pids = read("pids").trim().split(" ").map(Number);
  expect(pids).toHaveLength(2);
  for (const pid of pids)
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        expect((e as NodeJS.ErrnoException).code).toBe("ESRCH");
        return true;
      }
    });
}
const run = (command: string, extra = {}, status = 201) =>
  api(base + "run", "POST", { sessionId, command, ...extra }, status);
const stream = (runId: string) => request(base + "stream?" + new URLSearchParams({ sessionId, runId }));
const events = (s: string) =>
  s
    .trim()
    .split("\n\n")
    .map((x) => JSON.parse(x.slice(6)));
const history = async () => (await api(base + "runs?sessionId=" + sessionId)).runs;
test("terminal validates scope and rejects credentials before spawn", async () => {
  const local = (await api("sessions", "POST", {}, 201)).session;
  await run("pwd", { sessionId: local.id }, 400);
  await run("pwd", { sessionId: "missing" }, 404);
  for (const extra of [{ hostId: "x" }, { cwd: "/etc" }, { cwd: "../" }]) await run("pwd", extra, 403);
  for (const extra of [
    { sessionId: "" },
    { secretKeys: [] },
    { password: "bad" },
    { apiKey: "bad" },
    { timeoutMs: 9 },
    { timeoutMs: 300001 },
    { timeoutMs: null },
  ])
    await run("pwd", extra, 400);
  for (const cmd of [" ", "a\0b", "a".repeat(4097)]) await run(cmd, {}, 400);
  expect(existsSync(join(dir, "argv"))).toBeFalse();
});
test("live SSH stdout before exit, separate stderr, exact replay and workspace isolation", async () => {
  const { runId } = await run(
    "echo '$(touch injected)'; while [ ! -e \"$HOME/go\" ]; do sleep .01; done; echo err >&2; exit 7",
    { cwd: remoteCwd + "/." },
  );
  const res = await stream(runId);
  expect(res.headers.get("Content-Type")).toContain("text/event-stream");
  const reader = res.body!.getReader(),
    decoder = new TextDecoder();
  let raw = "";
  while (!raw.includes("$(touch injected)\\n")) {
    const { done, value } = await reader.read();
    expect(done).toBeFalse();
    raw += decoder.decode(value);
  }
  expect(events(raw).map((e) => e.type)).toEqual(["start", "stdout"]);
  writeFileSync(join(dir, "go"), "");
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value);
  }
  const trace = events(raw);
  expect(trace.map((e) => e.type)).toEqual(["start", "stdout", "stderr", "exit"]);
  expect(trace[2].text).toBe("err\n");
  expect(trace[3]).toMatchObject({
    exitCode: 7,
    status: "exited",
    previewUrls: [],
    durationMs: expect.any(Number),
  });
  expect(await (await stream(runId)).text()).toBe(raw);
  expect(await history()).toMatchObject([{ runId, hostId, cwd: remoteCwd, exitCode: 7, previewUrls: [] }]);
  const argv = read("argv").split("\0").slice(0, -1);
  expect(argv.slice(0, 4)).toEqual(["-T", "-n", "-o", "BatchMode=yes"]);
  expect(argv.slice(-3, -1)).toEqual(["--", "dev"]);
  expect(argv.slice(0, -1)).not.toContain("-c");
  expect(argv.join(" ")).not.toContain("StrictHostKeyChecking=no");
  for (const d of [dir, join(dir, remoteCwd.slice(2))]) expect(existsSync(join(d, "injected"))).toBeFalse();
  const other = (await api("sessions", "POST", { remoteHostId: hostId }, 201)).session;
  for (const extra of [{ sessionId: other.id }, { hostId: "x" }, { cwd: "/other" }]) {
    const body = { runId, sessionId, ...extra };
    await api(base + "stream?" + new URLSearchParams(Object.entries(body)), "GET", undefined, 403);
    await api(base + "stop", "POST", body, 403);
  }
  await api("sessions/" + sessionId, "PATCH", { remoteCwd: "~" });
  expect(await history()).toEqual([]);
  expect((await stream(runId)).status).toBe(403);
  await api(base + "stop", "POST", { sessionId, runId }, 403);
});
for (const action of ["stop", "timeout", "delete", "unmount"])
  test("terminal closes SSE and reaps process tree on " + action, async () => {
    const { runId } = await run("exec hold", action === "timeout" ? { timeoutMs: 500 } : {});
    const output = (await stream(runId)).text();
    await until(() => existsSync(join(dir, "pids")));
    await run("pwd", {}, 429);
    if (action === "stop")
      expect((await api(base + "stop", "POST", { sessionId, runId })).stopped).toBeTrue();
    if (action === "delete") await api(base + "hosts?id=" + hostId, "DELETE");
    if (action === "unmount") await app.kernel.unmountPlugin("remote-hosts");
    expect(events(await output).at(-1)).toMatchObject({
      type: "exit",
      status: action === "timeout" ? "timed_out" : "stopped",
    });
    await dead();
  });
test("terminal masks split Vault, PEM and password output, bounds history and strips environment", async () => {
  await api("settings/secrets/SSH_TEST", "PUT", { value: "hidden-value" });
  const old = process.env.SSH_TEST;
  process.env.SSH_TEST = "should-not-forward";
  try {
    executable(
      "split",
      `echo "${"$"}{SSH_TEST-}"; printf hidden-; sleep .02; echo value; printf '%s' '-----BEGIN RSA PRI'; sleep .02; echo 'VATE KEY-----'; echo sensitive; sleep .02; echo '-----END RSA PRIVATE KEY-----'; printf passw; sleep .02; echo ord=unsafe; echo visible`,
    );
    const { runId, command } = await run("split # hidden-value");
    const raw = await (await stream(runId)).text();
    expect(command).not.toContain("hidden-value");
    expect(raw).not.toMatch(/hidden-|sensitive|unsafe|should-not-forward/);
    expect(raw).toContain("visible");
    expect(raw.match(/\[REDACTED\]/g)!.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(await history())).not.toContain("hidden-value");
  } finally {
    if (old === undefined) delete process.env.SSH_TEST;
    else process.env.SSH_TEST = old;
  }
  const { runId } = await run("yes a | head -c 8192; echo tail");
  await (await stream(runId)).text();
  expect((await history())[0].truncated).toBeTrue();
  const text = events(await (await stream(runId)).text())
    .map((e) => e.text)
    .join("");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  expect(text.endsWith("tail\n")).toBeTrue();
});

test("detaching SSE leaves execution live, history prunes only completed runs", async () => {
  const { runId } = await run('echo ready; while [ ! -f "$HOME/go" ]; do sleep .01; done; echo final');
  const reader = (await stream(runId)).body!.getReader();
  expect(events(new TextDecoder().decode((await reader.read()).value))[0].type).toBe("start");
  await reader.cancel();
  expect((await history())[0].status).toBe("running");
  writeFileSync(join(dir, "go"), "");
  const trace = events(await (await stream(runId)).text());
  expect(
    trace
      .filter((e) => e.type === "stdout")
      .map((e) => e.text)
      .join(""),
  ).toBe("ready\nfinal\n");
  for (const command of ["echo second", "echo third"]) {
    const next = await run(command);
    expect(events(await (await stream(next.runId)).text()).at(-1).exitCode).toBe(0);
  }
  expect((await history()).map((r: { command: string }) => r.command)).toEqual(["echo third", "echo second"]);
  expect((await stream(runId)).status).toBe(404);
});

const backend = (agent = "codex") => "ssh:" + hostId + ":" + agent;
const chat = (input: object = {}, id = sessionId) =>
  request("sessions/" + id + "/run", "POST", { prompt: "question", backendId: backend(), ...input });
const backends = async () =>
  (await api("backends")).backends.filter((b: { id: string }) => b.id.startsWith("ssh:"));
test("SSH registrations track rename, CLI availability, offline probe and deletion without implicit SSH", async () => {
  expect(await backends()).toHaveLength(3);
  await api(base + "hosts", "PUT", { id: hostId, name: "Lab" });
  for (const b of await backends()) {
    expect(b.name).toStartWith("Lab · ");
    expect(b).toMatchObject({ available: true, kind: "cli" });
  }
  expect(existsSync(join(dir, "argv"))).toBeFalse();
  executable("codex", "exit 0");
  await api(base + "probe", "POST", { id: hostId });
  for (const b of await backends()) expect(b.available).toBe(b.id === backend());
  await api(base + "hosts", "PUT", { id: hostId, host: "offline" });
  await api(base + "probe", "POST", { id: hostId });
  for (const b of await backends()) expect(b.available).toBeFalse();
  await api(base + "hosts?id=" + hostId, "DELETE");
  expect(await backends()).toEqual([]);
});

test("SSH backend selection requires matching binding across create, patch, branch, run and global defaults", async () => {
  const backendId = backend();
  const other = (await api(base + "hosts", "POST", { name: "Other", host: "other" }, 201)).host.id;
  for (const remoteHostId of [undefined, other]) {
    await api("sessions", "POST", { backendId, remoteHostId }, 400);
    const { session } = await api("sessions", "POST", { backendId: "local:harness", remoteHostId }, 201);
    const path = "sessions/" + session.id;
    await api(path, "PATCH", { backendId }, 400);
    expect((await chat({}, session.id)).status).toBe(400);
    const msg = app.store.appendMessage({ sessionId: session.id, role: "assistant", content: "ok" });
    await api(path + "/branch", "POST", { backendId, messageId: msg.id }, 400);
  }
  await api("settings/general", "PUT", { defaultBackendId: backendId }, 400);
  await api("settings/chat", "PUT", { newChatModel: backendId }, 400);
  await api("settings/chat", "PUT", { fallbackModels: [backendId] }, 400);
  await api("settings/models", "PUT", { toolModel: backendId }, 400);
  await api("settings/tool-model/test", "POST", { toolModel: backendId + "::test" }, 400);
  await api("settings/chat", "PUT", { newChatModel: "lastUsed" });
  const { session } = await api("sessions", "POST", { backendId, remoteHostId: hostId }, 201);
  expect((await api("sessions", "POST", {}, 201)).session.backendId).not.toStartWith("ssh:");
  await api("sessions/" + session.id, "PATCH", { remoteHostId: other }, 400);
  expect(
    (await api("sessions/" + session.id, "PATCH", { remoteHostId: null })).session.backendId,
  ).not.toStartWith("ssh:");
  expect(existsSync(join(dir, "argv"))).toBeFalse();
});
const usage = { input_tokens: 11, output_tokens: 4 };
const lines = {
  codex: [
    { type: "item.completed", item: { type: "reasoning", text: "idea" } },
    { type: "item.completed", item: { type: "agent_message", text: "answer" } },
    { type: "turn.completed", usage },
  ],
  claude: [
    { type: "stream_event", event: { delta: { type: "thinking_delta", thinking: "idea" } } },
    { type: "stream_event", event: { delta: { type: "text_delta", text: "ans" } } },
    {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "idea" },
          { type: "text", text: "answer" },
        ],
      },
    },
    { type: "result", result: "answer", usage, total_cost_usd: 0.02 },
  ],
  agy: [{ thinking: "idea" }, { text: "ans" }, { text: "answer" }, { result: "answer", usage }],
};
function install(agent: keyof typeof lines, waitForReader = false) {
  const frames = lines[agent].map((obj) => JSON.stringify(obj));
  executable(
    agent,
    `printf '%s\\0' "$@" > "$HOME/cliargs"
cat > "$HOME/input"
printf '%s\\n' '${frames.slice(0, 2).join("\n")}'
${waitForReader ? 'while [ ! -f "$HOME/go" ]; do sleep .01; done' : ""}
printf '%s' '${frames.slice(2).join("\n")}'`,
  );
}
for (const agent of ["codex", "claude", "agy"] as const) {
  test(agent + " SSH stdin, CLI arguments, stream snapshots, EOF and persisted history", async () => {
    install(agent, true);
    await app.kernel.mountPlugin({
      name: "test-ssh-preset",
      setup(ctx) {
        ctx.registerPreset({ id: "review", name: "Review", instructions: "Check offline." });
      },
    });
    for (let i = 0; i < 12; i++)
      app.store.appendMessage({ sessionId, role: "user", content: "past-" + i + "!" });
    const prompt = "question $(touch injected) " + "x".repeat(140000);
    const res = await chat({
      presetId: "review",
      backendId: backend(agent),
      prompt,
      model: "model-1",
      reasoningEffort: "high",
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    while (!raw.includes('"type":"text_delta"')) {
      const { done, value } = await reader.read();
      expect(done).toBeFalse();
      raw += decoder.decode(value, { stream: true });
    }
    expect(raw).toContain('"type":"thinking_delta"');
    expect(raw).not.toContain('"type":"done"');
    writeFileSync(join(dir, "go"), "");
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    const trace = events(raw + decoder.decode());
    expect(trace.find((e) => e.type === "error")).toBeUndefined();
    expect(
      trace
        .filter((e) => e.type === "thinking_delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("idea");
    expect(
      trace
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("answer");
    expect(trace.find((e) => e.type === "usage")).toMatchObject({
      inputTokens: 11,
      outputTokens: 4,
      ...(agent === "claude" ? { costUsd: 0.02 } : {}),
    });
    expect(trace.filter((e) => e.type === "done")).toEqual([{ type: "done", finishReason: "stop" }]);
    const args = read("argv").split("\0").slice(0, -1);
    expect(args).not.toContain("-n");
    expect(args[0]).toBe("-T");
    expect(args.slice(-3, -1)).toEqual(["--", "dev"]);
    expect(args.join(" ")).not.toContain("question");
    const cliargs = read("cliargs").split("\0").slice(0, -1);
    expect(cliargs).toEqual(
      agent === "codex"
        ? [
            "exec",
            "--json",
            "--skip-git-repo-check",
            "-C",
            join(dir, remoteCwd.slice(2)),
            "-m",
            "model-1",
            "-c",
            'model_reasoning_effort="high"',
            "-",
          ]
        : [
            "-p",
            "--output-format",
            "stream-json",
            ...(agent === "claude" ? ["--verbose"] : []),
            "--model",
            "model-1",
            ...(agent === "agy" ? ["--effort", "high"] : []),
          ],
    );
    const input = read("input");
    expect(input).toContain("[System Instructions]\nCheck offline.");
    expect(input).toContain("past-2!");
    expect(input).not.toContain("past-1!");
    expect(input).toEndWith("[Current User Request]\n" + prompt);
    expect(existsSync(join(dir, remoteCwd.slice(2), "injected"))).toBeFalse();
    await app.close();
    await openApp();
    expect(await backends()).toHaveLength(3);
    expect(app.store.listMessages(sessionId).at(-1)).toMatchObject({
      role: "assistant",
      content: "answer",
      meta: { thinking: "idea", usage: { inputTokens: 11, outputTokens: 4 }, finishReason: "stop" },
    });
  });
  test(agent + " cancellation reaps child and emits aborted", async () => {
    executable(agent, "cat >/dev/null; exec hold");
    const output = (await chat({ backendId: backend(agent) })).text();
    await until(() => existsSync(join(dir, "pids")));
    await api("sessions/" + sessionId + "/cancel", "POST", {});
    expect(events(await output).filter((e) => e.type === "done")).toEqual([
      { type: "done", finishReason: "aborted" },
    ]);
    await dead();
  });
  test(agent + " reports missing CLI, cwd, sanitized stderr and structured errors", async () => {
    const err = async () =>
      events(await (await chat({ backendId: backend(agent) })).text()).find((e) => e.type === "error")
        ?.message;
    await api("sessions/" + sessionId, "PATCH", { remoteCwd: "~/missing" });
    expect(await err()).toContain("远程工作目录不存在或无法访问");
    await api("sessions/" + sessionId, "PATCH", { remoteCwd: "~" });
    expect(await err()).toContain("未安装 " + agent + " CLI");
    await api("settings/secrets/SSH_TEST", "PUT", { value: "hidden-value" });
    executable(
      agent,
      `echo 'failure hidden-value -----BEGIN PRIVATE KEY-----sensitive-----END PRIVATE KEY-----' >&2;exit 9`,
    );
    expect(await err()).toBe("failure [REDACTED] [REDACTED]");
    executable(agent, `cat >/dev/null; echo '{"type":"error","message":"oops hidden-value"}'`);
    expect(await err()).toBe("oops [REDACTED]");
  });
}
for (const action of ["delete", "unmount"])
  test("active agent aborted on " + action, async () => {
    executable("codex", "cat >/dev/null; exec hold");
    const output = (await chat()).text();
    await until(() => existsSync(join(dir, "pids")));
    if (action === "delete") await api(base + "hosts?id=" + hostId, "DELETE");
    else await app.kernel.unmountPlugin("remote-hosts");
    expect(events(await output).filter((e) => e.type === "done")).toEqual([
      { type: "done", finishReason: "aborted" },
    ]);
    await dead();
  });
test("slash lead, lead_spawn and board dispatch bind the worker and complete", async () => {
  await app.kernel.mountPlugin((await import("../plugins/lead-mode")).default);
  install("codex");
  const backendId = backend();
  await api("sessions/" + sessionId, "PATCH", { remoteCwd: "~" });
  const slash = await (
    await chat({ backendId: "local:harness", prompt: "/lead --backend " + backendId + " check" })
  ).text();
  expect(slash).not.toContain('"type":"error"');
  const result = await app.kernel.callTool(
    "lead_spawn",
    { prompt: "check", backendId },
    { sessionId, cwd: dir, signal: new AbortController().signal },
  );
  expect(result.isError).toBeFalsy();
  const workers = app.store.listWorkers(sessionId);
  expect(workers).toHaveLength(2);
  const { card } = await api("board/cards", "POST", { title: "task" }, 201);
  const { session } = await api("board/cards/" + card.id + "/dispatch", "POST", { backendId }, 201);
  for (const w of [...workers, session]) {
    expect(w).toMatchObject({
      remoteHostId: hostId,
      remoteCwd: w.id === session.id ? remoteCwd : "~",
      backendId,
    });
    await until(() => app.store.listMessages(w.id).at(-1)?.content === "answer");
  }
});

test("early SSH exit keeps diagnostics even with a full stdin pipe", async () => {
  executable("codex", "echo 'remote failed early' >&2; exit 12");
  const trace = events(await (await chat({ prompt: "large".repeat(100000) })).text());
  expect(trace.find((e) => e.type === "error")?.message).toBe("remote failed early");
});
test("invalid remote models never start SSH and plain text is visible before EOF", async () => {
  for (const model of ["-m", "x;exit", "../unsafe", "a".repeat(161)]) {
    const trace = events(await (await chat({ model })).text());
    expect(trace.find((e) => e.type === "error")?.message).toContain("无效的远端模型");
    expect(existsSync(join(dir, "argv"))).toBeFalse();
  }
  executable(
    "codex",
    `cat >/dev/null
echo first
while [ ! -f "$HOME/go" ]; do sleep .01; done
printf last`,
  );
  const reader = (await chat({ model: "valid" })).body!.getReader();
  const decoder = new TextDecoder();
  let data = "";
  while (!data.includes('"type":"text_delta"')) {
    const { done, value } = await reader.read();
    expect(done).toBeFalse();
    data += decoder.decode(value);
  }
  expect(data).toContain("first");
  writeFileSync(join(dir, "go"), "");
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    data += decoder.decode(value);
  }
  expect(
    events(data)
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("first\nlast");
});

test("CLI progress and user echoes stay out of assistant text", async () => {
  for (const [agent, record] of [
    ["agy", { type: "progress", text: "waiting" }],
    ["agy", { type: "tool_progress", text: "tool running" }],
    ["codex", { type: "progress", text: "waiting" }],
    ["codex", { type: "item.started", item: { type: "agent_message", text: "partial" } }],
    ["claude", { type: "user", message: { content: [{ type: "text", text: "echo" }] } }],
  ] as const) {
    executable(
      agent,
      `cat >/dev/null
echo '${JSON.stringify(record)}'
echo final`,
    );
    const trace = events(await (await chat({ backendId: backend(agent) })).text());
    expect(
      trace
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("final\n");
    expect(trace).toContainEqual({ type: "status", message: agent + ": " + record.type });
  }
});

test("terminal and agent strip API_KEY and keep SSH_AUTH_SOCK", async () => {
  const { API_KEY, SSH_AUTH_SOCK } = process.env;
  process.env.API_KEY = "fixture-key";
  process.env.SSH_AUTH_SOCK = "/tmp/fixture-socket";
  try {
    executable("check-env", 'echo "${API_KEY-unset} $SSH_AUTH_SOCK"');
    const { runId } = await run("check-env");
    const terminal = events(await (await stream(runId)).text());
    expect(
      terminal
        .filter((e) => e.type === "stdout")
        .map((e) => e.text)
        .join(""),
    ).toBe("unset /tmp/fixture-socket\n");
    executable("agy", "cat >/dev/null; exec check-env");
    const trace = events(await (await chat({ backendId: backend("agy") })).text());
    expect(
      trace
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("unset /tmp/fixture-socket\n");
  } finally {
    for (const [name, value] of Object.entries({ API_KEY, SSH_AUTH_SOCK })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

for (const action of ["delete", "unmount"]) {
  test("probe reaps TERM-resistant descendants on " + action, async () => {
    executable(
      "ssh",
      `
cd "$(dirname "$0")"
(
  trap '' TERM
  echo ready > started
  sleep 1
  echo survived > late
) ${action === "delete" ? ">/dev/null 2>&1" : ""} &
echo "$$ $!" > pids
wait
`,
    );
    const probe = request(base + "probe", "POST", { id: hostId });
    await until(() => existsSync(join(dir, "started")));
    if (action === "delete") await api(base + "hosts?id=" + hostId, "DELETE");
    else await app.kernel.unmountPlugin("remote-hosts");
    const response = await probe;
    expect(response.status).toBe(action === "delete" ? 404 : 200);
    await Bun.sleep(1100);
    expect(existsSync(join(dir, "late"))).toBeFalse();
    await dead();
  });
}

test("deleting a host restores the registered default and clears only SSH model overrides", async () => {
  await api("settings/general", "PUT", { defaultBackendId: "api:openai" });
  const path = "sessions/" + sessionId;
  await api(path, "PATCH", { backendId: backend(), model: "remote-only" });
  const { session: local } = await api(
    "sessions",
    "POST",
    { remoteHostId: hostId, backendId: "local:harness", model: "local-only" },
    201,
  );
  await api(base + "hosts?id=" + hostId, "DELETE");
  const saved = app.store.getSession(sessionId)!;
  expect(saved.backendId).toBe("api:openai");
  expect(saved.model).toBeUndefined();
  expect(saved.remoteHostId).toBeUndefined();
  expect(saved.remoteCwd).toBeUndefined();
  expect(app.store.getSession(local.id)).toMatchObject({ backendId: "local:harness", model: "local-only" });
  expect((await api(path, "PATCH", { title: "Recovered" })).session.title).toBe("Recovered");
  expect((await api(path, "PATCH", { favorite: true })).session.favorite).toBeTrue();
  const response = await chat({ backendId: "local:harness" });
  expect(events(await response.text())).toContainEqual({ type: "done", finishReason: "stop" });
});

test("keepWorking with fallback sends exactly one aborted event before any agent output", async () => {
  await api("sessions/" + sessionId, "PATCH", { keepWorking: true });
  await api("settings/chat", "PUT", { fallbackModels: ["local:harness"] });
  executable("codex", "cat >/dev/null; exec hold >/dev/null");
  const output = (await chat()).text();
  await until(() => existsSync(join(dir, "pids")));
  await api("sessions/" + sessionId + "/cancel", "POST", {});
  const trace = events(await output);
  expect(trace.filter((e) => e.type === "text_delta")).toEqual([]);
  expect(trace.filter((e) => e.type === "done")).toEqual([{ type: "done", finishReason: "aborted" }]);
  await dead();
});

test("Claude deduplicates deltas and snapshots per message and content block", async () => {
  const records = ["First.", "Last."].flatMap((text, i) => {
    const id = "msg-" + i;
    return [
      { type: "stream_event", event: { type: "message_start", message: { id } } },
      {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "idea" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
      },
      {
        type: "assistant",
        message: {
          id,
          content: [
            { type: "thinking", thinking: "idea" },
            { type: "text", text },
          ],
        },
      },
    ];
  });
  executable(
    "claude",
    `cat >/dev/null
printf '%s' '${records.map((r) => JSON.stringify(r)).join("\n")}'`,
  );
  const trace = events(await (await chat({ backendId: backend("claude") })).text());
  expect(
    trace
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("First.Last.");
  expect(
    trace
      .filter((e) => e.type === "thinking_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("ideaidea");
  expect(app.store.listMessages(sessionId).at(-1)).toMatchObject({
    content: "First.Last.",
    meta: { thinking: "ideaidea" },
  });
});

test("Claude message IDs separate snapshots even without message_start", async () => {
  executable(
    "claude",
    `cat >/dev/null
echo '{"type":"stream_event","event":{"index":0,"delta":{"type":"text_delta","text":"First."}}}'
echo '{"type":"assistant","message":{"id":"first","content":[{"type":"text","text":"First."}]}}'
echo '{"type":"stream_event","event":{"type":"message_stop"}}'
echo '{"type":"stream_event","event":{"index":0,"delta":{"type":"text_delta","text":"Last."}}}'
echo '{"type":"assistant","message":{"id":"last","content":[{"type":"text","text":"Last."}]}}'`,
  );
  const trace = events(await (await chat({ backendId: backend("claude") })).text());
  expect(
    trace
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("First.Last.");
  expect(app.store.listMessages(sessionId).at(-1)?.content).toBe("First.Last.");
});

test("Agy progress is status and does not affect the cumulative result", async () => {
  executable(
    "agy",
    `cat >/dev/null
echo '{"type":"progress","text":"waiting"}'
echo '{"type":"text","text":"answer"}'
echo '{"type":"result","result":"answer"}'`,
  );
  const trace = events(await (await chat({ backendId: backend("agy") })).text());
  expect(
    trace
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("answer");
  expect(trace).toContainEqual({ type: "status", message: "agy: progress" });
  expect(app.store.listMessages(sessionId).at(-1)?.content).toBe("answer");
});

test("clearing the remote model override restores the CLI default", async () => {
  install("codex");
  const path = "sessions/" + sessionId;
  await api(path, "PATCH", { backendId: backend(), model: "model-1" });
  expect(events(await (await chat()).text())).toContainEqual({ type: "done", finishReason: "stop" });
  expect(read("cliargs").split("\0")).toContain("-m");
  await api(path, "PATCH", { model: "" });
  expect(events(await (await chat()).text())).toContainEqual({ type: "done", finishReason: "stop" });
  expect(read("cliargs").split("\0")).not.toContain("-m");
  expect(app.store.getSession(sessionId)?.model).toBeUndefined();
});

test("running terminals never evict newer completed history", async () => {
  await app.kernel.unmountPlugin("remote-hosts");
  await app.kernel.mountPlugin(
    createRemoteHostsPlugin({ sshBin: join(dir, "ssh"), terminalMaxHistory: 1, terminalMaxConcurrent: 2 }),
  );
  const slow = await run('while [ ! -f "$HOME/go" ]; do sleep .01; done');
  const fast = await run("echo fast");
  expect(events(await (await stream(fast.runId)).text()).at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
  const replay = await stream(fast.runId);
  expect(replay.status).toBe(200);
  expect(await replay.text()).toContain("fast");
  expect(await history()).toMatchObject([
    { runId: fast.runId, status: "exited" },
    { runId: slow.runId, status: "running" },
  ]);
  const slowResponse = await stream(slow.runId);
  writeFileSync(join(dir, "go"), "");
  expect(events(await slowResponse.text()).at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
  expect(await history()).toMatchObject([{ runId: fast.runId }]);
  expect((await stream(slow.runId)).status).toBe(404);
});

async function checkAgentTranscript(agent: "claude" | "agy", frames: object[], chunks: string[]) {
  executable(
    agent,
    `cat >/dev/null
cat <<'NDJSON'
${frames.map((frame) => JSON.stringify(frame)).join("\n")}
NDJSON`,
  );
  const trace = events(await (await chat({ backendId: backend(agent) })).text());
  const streamed = trace.filter((e) => e.type === "text_delta").map((e) => e.text);
  expect(trace.filter((e) => e.type === "done")).toEqual([{ type: "done", finishReason: "stop" }]);
  await app.close();
  await openApp();
  const saved = app.store.listMessages(sessionId).at(-1);
  expect({ streamed, saved: saved?.content }).toEqual({ streamed: chunks, saved: chunks.join("") });
  expect(saved?.role).toBe("assistant");
  return { trace, saved };
}

for (const [mode, indices] of [
  ["indexed", [0, 1]],
  ["unindexed", [undefined, undefined]],
  ["indexed then unindexed", [0, undefined]],
  ["unindexed then indexed", [undefined, 1]],
] as const) {
  for (const interleaved of [false, true]) {
    const snapshots = interleaved ? "interleaved snapshots" : "one snapshot";
    test(`Claude two ${mode} text blocks with ${snapshots}`, async () => {
      const chunks = ["First.", "Last."];
      const frames: object[] = [];
      for (const [index, text] of chunks.entries()) {
        frames.push({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: indices[index],
            delta: { type: "text_delta", text },
          },
        });
        if (interleaved || index === chunks.length - 1) {
          const content = chunks.slice(0, index + 1).map((text) => ({ type: "text", text }));
          frames.push({ type: "assistant", message: { id: "same-message", content } });
        }
      }
      await checkAgentTranscript("claude", frames, chunks);
    });
  }
}

for (const id of ["m1", "m2"]) {
  test(`Claude initial snapshot then anonymous delta before snapshot for ${id}`, async () => {
    const first = { type: "text", text: "First." };
    const last = { type: "text", text: "Last." };
    await checkAgentTranscript(
      "claude",
      [
        { type: "assistant", message: { id: "m1", content: [first] } },
        {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: last.text } },
        },
        { type: "assistant", message: { id, content: id === "m1" ? [first, last] : [last] } },
      ],
      ["First.", "Last."],
    );
  });
}

for (const [id, text, expected] of [
  ["m2", "Yes", ["Yes", "Yes"]],
  ["m2", "Yes!", ["Yes", "Yes!"]],
  ["m1", "Yes", ["Yes"]],
] as const) {
  test(`Claude anonymous message_stop then ${id} snapshot with ${text}`, async () => {
    await checkAgentTranscript(
      "claude",
      [
        { type: "stream_event", event: { type: "message_start", message: { id: "m1" } } },
        {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Yes" } },
        },
        { type: "stream_event", event: { type: "message_stop" } },
        { type: "assistant", message: { id, content: [{ type: "text", text }] } },
      ],
      [...expected],
    );
  });
}

test("Claude anonymous message_stop preserves identical thinking in the next message", async () => {
  const { trace, saved } = await checkAgentTranscript(
    "claude",
    [
      { type: "stream_event", event: { type: "message_start", message: { id: "m1" } } },
      {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "idea" } },
      },
      { type: "stream_event", event: { type: "message_stop" } },
      {
        type: "assistant",
        message: {
          id: "m2",
          content: [
            { type: "thinking", thinking: "idea" },
            { type: "text", text: "Yes" },
          ],
        },
      },
    ],
    ["Yes"],
  );
  const streamed = trace.filter((e) => e.type === "thinking_delta").map((e) => e.text);
  expect({ streamed, saved: saved?.meta?.thinking }).toEqual({
    streamed: ["idea", "idea"],
    saved: "ideaidea",
  });
});

test("Claude mixed indices keep thinking and text prefixes independent", async () => {
  const id = "m1";
  const { trace, saved } = await checkAgentTranscript(
    "claude",
    [
      {
        type: "stream_event",
        event: { message_id: id, index: 0, delta: { type: "thinking_delta", thinking: "idea" } },
      },
      { type: "stream_event", event: { delta: { type: "thinking_delta", thinking: "idea" } } },
      { type: "stream_event", event: { message_id: id, delta: { type: "text_delta", text: "First." } } },
      {
        type: "assistant",
        message: {
          id,
          content: [
            { type: "thinking", thinking: "idea" },
            { type: "thinking", thinking: "idea" },
            { type: "text", text: "First." },
            { type: "text", text: "Last." },
          ],
        },
      },
    ],
    ["First.", "Last."],
  );
  expect(trace.filter((e) => e.type === "thinking_delta").map((e) => e.text)).toEqual(["idea", "idea"]);
  expect(saved?.meta?.thinking).toBe("ideaidea");
});

for (const type of ["text_delta", "delta"]) {
  test(`Agy preserves repeated ${type} before cumulative snapshots and result`, async () => {
    const chunks = ["ha", "ha", "!"];
    await checkAgentTranscript(
      "agy",
      [
        ...chunks.map((text) => (type === "text_delta" ? { type, text } : { type, delta: text })),
        { type: "message", message: { content: [{ type: "text", text: "haha!" }] } },
        { type: "result", result: "haha!" },
      ],
      chunks,
    );
  });
}

test("Claude anonymous deltas belong to the next snapshot when only snapshot IDs mark boundaries", async () => {
  const chunks = ["First.", "Last."];
  const frames = chunks.flatMap((text, i) => [
    { type: "stream_event", event: { index: 0, delta: { type: "text_delta", text } } },
    { type: "assistant", message: { id: "message-" + i, content: [{ type: "text", text }] } },
  ]);
  await checkAgentTranscript("claude", frames, chunks);
});

for (const interleaved of [true, false]) {
  test("SSH redacts " + (interleaved ? "stdout across stderr noise" : "a split across stdout and stderr"), async () => {
    await api("settings/secrets/SSH_TEST", "PUT", { value: "hidden-value" });
    executable("emit", "printf hidden-; sleep .05; " +
      (interleaved ? "echo noise >&2; sleep .05; echo value" : "echo value >&2"));
    const { runId } = await run("emit");
    const live = await (await stream(runId)).text();
    const replay = await (await stream(runId)).text();
    expect(replay).toBe(live);
    for (const raw of [live, replay]) {
      expect(raw).not.toContain("hidden-value");
      expect(raw).toContain("[REDACTED]");
      const chunks = events(raw);
      expect(chunks.at(-1)).toMatchObject({type:"exit", exitCode:0});
      const output = (channel?: string) =>
        chunks.filter(e => !channel || e.type === channel).map(e => e.text).join("");
      expect(output()).not.toContain("hidden-value");
      expect(output()).toContain("[REDACTED]");
      if (interleaved) {
        expect(output("stderr")).toBe("noise\n");
        expect(output("stdout")).toBe("[REDACTED]\n");
      }
    }
  });
}
