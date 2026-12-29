import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workspaceRunnerPlugin, {
  extractPreviewUrls,
  parseToolCommandArgv,
  type RunnerStreamEvent,
} from "../plugins/workspace-runner";
import { validatePreviewUrl } from "../src/web/ArtifactPanel";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

const tempDirs: string[] = [];
const apps: VidecyApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createTestApp(
  workspaceDir: string,
  config?: Record<string, unknown>,
): Promise<VidecyApp> {
  const pluginsDir = await makeTempDir("videcy-runner-plugins-");
  const app = await createVidecyApp({
    cwd: workspaceDir,
    pluginsDir,
    dbPath: ":memory:",
    watchPlugins: false,
  });
  apps.push(app);
  await app.kernel.mountPlugin(workspaceRunnerPlugin, undefined, config ? { config } : undefined);
  return app;
}

async function readSseEvents(res: Response): Promise<RunnerStreamEvent[]> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const events: RunnerStreamEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of frame.split("\n")) {
        if (line.startsWith("data:")) {
          events.push(JSON.parse(line.slice(5).trim()) as RunnerStreamEvent);
        }
      }
    }
  }
  return events;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("extractPreviewUrls", () => {
  test("extracts and normalizes localhost, 127.0.0.1, 0.0.0.0 and [::1] URLs", () => {
    const text = [
      "Local: http://localhost:5173/app",
      "Network: http://0.0.0.0:3000/hello,",
      "IPv6: http://[::1]:8080",
      "Invalid port: http://localhost:99999",
      "External ignored: http://example.com:3000 https://localhost:5173",
    ].join("\n");
    expect(extractPreviewUrls(text)).toEqual([
      "http://localhost:5173/app",
      "http://127.0.0.1:3000/hello",
      "http://127.0.0.1:8080",
    ]);
  });
});

describe("workspace-runner plugin", () => {
  test("validates sessionId, cwd and command inputs strictly", async () => {
    const ws = await makeTempDir("videcy-runner-ws-");
    const other = await makeTempDir("videcy-runner-other-");
    const app = await createTestApp(ws);
    const session = app.store.createSession({ title: "s1", backendId: "local:harness", cwd: ws });

    const missingSession = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo hi", sessionId: "nonexistent" }),
      }),
    );
    expect(missingSession.status).toBe(404);

    const mismatchedCwd = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo hi", sessionId: session.id, cwd: other }),
      }),
    );
    expect(mismatchedCwd.status).toBe(403);

    const badDir = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo hi", cwd: join(ws, "does-not-exist") }),
      }),
    );
    expect(badDir.status).toBe(400);

    const emptyCmd = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "   ", sessionId: session.id }),
      }),
    );
    expect(emptyCmd.status).toBe(400);

    const nullByteCmd = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo a\0b", sessionId: session.id }),
      }),
    );
    expect(nullByteCmd.status).toBe(400);

    // P1 regression: omitting sessionId with cwd outside ctx.cwd (e.g. /etc or sibling dir) must be rejected with 403
    const escapeRun = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "echo pwn", cwd: other }),
      }),
    );
    expect(escapeRun.status).toBe(403);

    const escapeList = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-runner/list?cwd=${encodeURIComponent(other)}`),
    );
    expect(escapeList.status).toBe(403);
  });

  test("streams stdout/stderr/preview_url/exit over SSE and replays completed runs", async () => {
    const ws = await makeTempDir("videcy-runner-ws-");
    const app = await createTestApp(ws);
    const s1 = app.store.createSession({ title: "s1", backendId: "local:harness", cwd: ws });
    const s2 = app.store.createSession({ title: "s2", backendId: "local:harness", cwd: ws });

    const runRes = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: s1.id,
          command: `${JSON.stringify(process.execPath)} -e 'const {writeSync} = require("node:fs"); writeSync(1, "Ready on http://0.0.0.0:43"); setTimeout(() => { writeSync(1, "21/demo\\n"); writeSync(2, "warn-line\\n"); }, 30);'`,
        }),
      }),
    );
    expect(runRes.status).toBe(201);
    const created = (await runRes.json()) as { runId: string; status: string };
    expect(created.status).toBe("running");

    // Cross-session and missing-sessionId access must both be rejected with 403
    const forbiddenStream = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-runner/stream?runId=${created.runId}&sessionId=${s2.id}`,
      ),
    );
    expect(forbiddenStream.status).toBe(403);

    const omittedSessionStream = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-runner/stream?runId=${created.runId}`),
    );
    expect(omittedSessionStream.status).toBe(403);

    const omittedSessionStop = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: created.runId }),
      }),
    );
    expect(omittedSessionStop.status).toBe(403);

    // Omitting sessionId on /list must NOT expose session-scoped runs
    const omittedSessionList = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-runner/list?cwd=${encodeURIComponent(ws)}`),
    );
    expect(omittedSessionList.status).toBe(200);
    const omittedListData = (await omittedSessionList.json()) as { runs: Array<{ runId: string }> };
    expect(omittedListData.runs.some((r) => r.runId === created.runId)).toBe(false);

    const streamRes = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-runner/stream?runId=${created.runId}&sessionId=${s1.id}`,
      ),
    );
    const events = await readSseEvents(streamRes);
    expect(events[0]?.type).toBe("start");
    const stdoutText = events
      .filter((e): e is Extract<RunnerStreamEvent, { type: "stdout" }> => e.type === "stdout")
      .map((e) => e.text)
      .join("");
    const stderrText = events
      .filter((e): e is Extract<RunnerStreamEvent, { type: "stderr" }> => e.type === "stderr")
      .map((e) => e.text)
      .join("");
    expect(stdoutText).toContain("http://0.0.0.0:4321/demo");
    expect(stderrText).toContain("warn-line");
    const previewEvents = events.filter(
      (e): e is Extract<RunnerStreamEvent, { type: "preview_url" }> => e.type === "preview_url",
    );
    // P2 regression: chunk-split URL must only emit complete URL, never partial http://127.0.0.1:43
    expect(previewEvents.map((e) => e.url)).toEqual(["http://127.0.0.1:4321/demo"]);
    const exitEvent = events.at(-1);
    expect(exitEvent?.type).toBe("exit");
    if (exitEvent?.type === "exit") {
      expect(exitEvent.status).toBe("exited");
      expect(exitEvent.exitCode).toBe(0);
      expect(exitEvent.previewUrls).toContain("http://127.0.0.1:4321/demo");
    }

    // Replaying completed run returns buffered frames + exit immediately
    const replayRes = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-runner/stream?runId=${created.runId}&sessionId=${s1.id}`,
      ),
    );
    const replay = await readSseEvents(replayRes);
    expect(replay.some((e) => e.type === "preview_url" && e.url === "http://127.0.0.1:4321/demo")).toBe(true);
    expect(replay.at(-1)?.type).toBe("exit");

    // List endpoint includes completed run
    const listRes = await app.fetch(
      new Request(`http://localhost/api/ext/workspace-runner/list?sessionId=${s1.id}`),
    );
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { runs: Array<{ runId: string; status: string }> };
    expect(listData.runs.some((r) => r.runId === created.runId && r.status === "exited")).toBe(true);
  });

  test("enforces maxConcurrent (429) and timeoutMs (timed_out)", async () => {
    const ws = await makeTempDir("videcy-runner-ws-");
    const app = await createTestApp(ws, { maxConcurrent: 1, defaultTimeoutMs: 1000 });
    const session = app.store.createSession({ title: "s1", backendId: "local:harness", cwd: ws });

    const r1 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          command: `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 10000)'`,
          timeoutMs: 1000,
        }),
      }),
    );
    expect(r1.status).toBe(201);
    const { runId } = (await r1.json()) as { runId: string };

    const r2 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          command: "echo blocked",
        }),
      }),
    );
    expect(r2.status).toBe(429);

    const events = await readSseEvents(
      await app.fetch(
        new Request(
          `http://localhost/api/ext/workspace-runner/stream?runId=${runId}&sessionId=${session.id}`,
        ),
      ),
    );
    const exitEvent = events.at(-1);
    expect(exitEvent?.type).toBe("exit");
    if (exitEvent?.type === "exit") {
      expect(exitEvent.status).toBe("timed_out");
    }
  });

  test("terminates process tree on /stop and leaves zero zombie processes on plugin unmount", async () => {
    const ws = await makeTempDir("videcy-runner-ws-");
    const app = await createTestApp(ws);
    const session = app.store.createSession({ title: "s1", backendId: "local:harness", cwd: ws });

    // Spawn a child process that spawns a grandchild and prints grandchild PID
    const spawnGrandchildCmd = `${JSON.stringify(process.execPath)} -e 'const c = Bun.spawn([process.execPath, "-e", "setTimeout(()=>{}, 60000)"], { stdout: "ignore", stderr: "ignore" }); console.log("CHILD_PID=" + c.pid); setTimeout(()=>{}, 60000);'`;

    const r1 = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: session.id, command: spawnGrandchildCmd }),
      }),
    );
    expect(r1.status).toBe(201);
    const { runId } = (await r1.json()) as { runId: string };

    // Wait until CHILD_PID is emitted over SSE
    const streamAbort = new AbortController();
    const streamRes = await app.fetch(
      new Request(
        `http://localhost/api/ext/workspace-runner/stream?runId=${runId}&sessionId=${session.id}`,
        {
          signal: streamAbort.signal,
        },
      ),
    );
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let childPid = 0;
    let buf = "";
    const deadline = Date.now() + 5000;
    while (!childPid && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const m = buf.match(/CHILD_PID=(\d+)/);
      if (m) childPid = Number.parseInt(m[1]!, 10);
    }
    streamAbort.abort();
    await reader.cancel().catch(() => {});
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid)).toBe(true);

    // Explicitly stop a running job via /stop
    const stopTargetRes = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          command: `${JSON.stringify(process.execPath)} -e 'setTimeout(()=>{}, 60000)'`,
        }),
      }),
    );
    expect(stopTargetRes.status).toBe(201);
    const { runId: stopRunId } = (await stopTargetRes.json()) as { runId: string };
    const stopRes = await app.fetch(
      new Request("http://localhost/api/ext/workspace-runner/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: stopRunId, sessionId: session.id }),
      }),
    );
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { ok: boolean; stopped: boolean };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.stopped).toBe(true);
    const stopEvents = await readSseEvents(
      await app.fetch(
        new Request(
          `http://localhost/api/ext/workspace-runner/stream?runId=${stopRunId}&sessionId=${session.id}`,
        ),
      ),
    );
    const stopExit = stopEvents.at(-1);
    expect(stopExit?.type).toBe("exit");
    if (stopExit?.type === "exit") {
      expect(stopExit.status).toBe("stopped");
    }

    // Unmount plugin -> must kill entire process tree cleanly
    await app.kernel.unmountPlugin("workspace-runner");
    // Give OS a brief moment to reap the killed grandchild
    for (let i = 0; i < 20 && isPidAlive(childPid); i++) {
      await Bun.sleep(50);
    }
    expect(isPidAlive(childPid)).toBe(false);
  });

  test("gates optional workspace_run_command tool behind enableTool and whitelist", async () => {
    const ws = await makeTempDir("videcy-runner-ws-");
    const appDefault = await createTestApp(ws);
    expect(appDefault.kernel.listTools().some((t) => t.name === "workspace_run_command")).toBe(false);

    const appTool = await createTestApp(ws, {
      enableTool: true,
      toolAllowedPrefixes: ["echo"],
    });
    expect(appTool.kernel.listTools().some((t) => t.name === "workspace_run_command")).toBe(true);

    const okRes = await appTool.kernel.callTool(
      "workspace_run_command",
      { command: "echo hello-runner" },
      { sessionId: "s1", cwd: ws, signal: new AbortController().signal },
    );
    expect(okRes.isError).toBeFalsy();
    expect(okRes.output).toContain("hello-runner");

    const blockedPrefix = await appTool.kernel.callTool(
      "workspace_run_command",
      { command: "rm -rf /tmp/never" },
      { sessionId: "s1", cwd: ws, signal: new AbortController().signal },
    );
    expect(blockedPrefix.isError).toBe(true);

    const blockedMeta = await appTool.kernel.callTool(
      "workspace_run_command",
      { command: "echo hi && uname" },
      { sessionId: "s1", cwd: ws, signal: new AbortController().signal },
    );
    expect(blockedMeta.isError).toBe(true);

    // P1 regression: reject argument/flag injection and shell variable/wildcard chars in tool mode
    expect(parseToolCommandArgv("bun test --preload ./evil.ts", ["bun test"]).ok).toBe(false);
    expect(parseToolCommandArgv("git diff --output=/tmp/pwn", ["git diff"]).ok).toBe(false);
    expect(parseToolCommandArgv("echo %PATH%", ["echo"]).ok).toBe(false);
    expect(parseToolCommandArgv("git diff --stat", ["git diff"]).ok).toBe(true);
  });

  test("validatePreviewUrl rejects same-origin URLs and unsafe protocols", () => {
    expect(validatePreviewUrl("http://127.0.0.1:5173/app", "http://localhost:3000").ok).toBe(true);
    expect(validatePreviewUrl("http://localhost:3000/self", "http://localhost:3000").ok).toBe(false);
    expect(validatePreviewUrl("http://localhost.evil.com:3000", "http://localhost:3000").ok).toBe(false);
    expect(validatePreviewUrl("http://user:pass@localhost:3000", "http://localhost:5173").ok).toBe(false);
    expect(validatePreviewUrl("javascript:alert(1)", "http://localhost:3000").ok).toBe(false);
  });
});

test("only explicit runner requests receive selected secrets, never tool calls or replay buffers", async () => {
  const cwd = await makeTempDir("videcy-runner-secrets-");
  const command = "bun check.ts";
  const app = await createTestApp(cwd, { enableTool: true, toolAllowedPrefixes: [command] });
  const value = crypto.randomUUID();
  const digest = new Bun.CryptoHasher("sha256").update(value).digest("hex");
  await Bun.write(
    join(cwd, "check.ts"),
    `
    const value = process.env.R19_DEPLOY;
    if (process.env.R19_OTHER) throw Error("extra secret");
    console.log(value ? new Bun.CryptoHasher("sha256").update(value).digest("hex") : "absent");
    if (value) {
      require("node:fs").writeSync(2, value.slice(0, 5));
      await Bun.sleep(30);
      require("node:fs").writeSync(2, value.slice(5) + "\\n");
    }
  `,
  );
  for (const name of ["R19_DEPLOY", "R19_OTHER"]) {
    const res = await app.fetch(
      new Request("http://localhost/api/settings/secrets/" + name, {
        method: "PUT",
        body: JSON.stringify({ value }),
      }),
    );
    expect(res.status).toBe(200);
  }
  const base = "http://localhost/api/ext/workspace-runner/";
  const run = (secretKeys?: unknown) =>
    app.fetch(
      new Request(base + "run", {
        method: "POST",
        body: JSON.stringify({ command, secretKeys }),
      }),
    );
  for (const keys of [undefined, [], Array(40).fill("R19_DEPLOY")]) {
    const res = await run(keys);
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text.includes(value)).toBe(false);
    const stream = () => app.fetch(new Request(base + "stream?runId=" + JSON.parse(text).runId));
    for (let i = 0; i < 2; i++) {
      const events = await readSseEvents(await stream());
      const output = events.map((e) => ("text" in e ? e.text : "")).join("");
      expect(output.includes(value)).toBe(false);
      expect(output).toContain(keys?.length ? digest : "absent");
      expect(events.at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
    }
  }
  expect((await (await app.fetch(new Request(base + "list"))).text()).includes(value)).toBe(false);
  for (const keys of [["UNKNOWN"], ["PATH"], ["bad"], [null], null, "R19_DEPLOY"]) {
    expect((await run(keys)).status).toBe(400);
  }
  const keys = Array.from({ length: 33 }, (_, i) => "R19_KEY_" + i);
  for (const name of keys) {
    const res = await app.fetch(
      new Request("http://localhost/api/settings/secrets/" + name, {
        method: "PUT",
        body: JSON.stringify({ value }),
      }),
    );
    expect(res.status).toBe(200);
  }
  expect((await run(keys)).status).toBe(400);
  const ctx = { sessionId: "s", cwd, signal: new AbortController().signal };
  const tool = (args: Record<string, unknown>) => app.kernel.callTool("workspace_run_command", args, ctx);
  expect((await tool({ command })).output).toContain("absent");
  expect((await tool({ command, secretKeys: ["R19_DEPLOY"] })).isError).toBe(true);
  await app.kernel.unmountPlugin("core:settings");
  expect((await run(["R19_DEPLOY"])).status).toBe(503);
});

test("runner strips startup credentials from terminal and tool child environments", async () => {
  const cwd = await makeTempDir("videcy-runner-env-");
  const pluginsDir = await makeTempDir("videcy-runner-env-plugins-");
  const names = [
    "DEEPSEEK_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "VIDECY_INSTANCE_TOKEN",
  ];
  await Bun.write(
    join(cwd, "env-check.ts"),
    `
    const names = ${JSON.stringify(names)};
    console.log(names.some(name => name in process.env) ? "inherited" : "clean");
  `,
  );
  // Bun.spawn without env inherits the startup environment, not later process.env assignments.
  const fixture = `
    import { createVidecyApp } from "./src/server/app";
    import runner from "./plugins/workspace-runner";
    const cwd = ${JSON.stringify(cwd)};
    const command = "bun env-check.ts";
    const app = await createVidecyApp({cwd, pluginsDir:${JSON.stringify(pluginsDir)}, dbPath:":memory:", watchPlugins:false});
    try {
      await app.kernel.mountPlugin(runner, undefined, {config:{enableTool:true, toolAllowedPrefixes:[command]}});
      const base = "http://localhost/api/ext/workspace-runner/";
      const response = await app.fetch(new Request(base+"run", {method:"POST", body:JSON.stringify({command})}));
      const stream = await app.fetch(new Request(base+"stream?runId="+(await response.json()).runId));
      const tool = await app.kernel.callTool("workspace_run_command", {command}, {
        sessionId:"s", cwd, signal:new AbortController().signal,
      });
      console.log(JSON.stringify([await stream.text(),JSON.parse(tool.output).output]));
    } finally { await app.close(); }
  `;
  const proc = Bun.spawn([process.execPath, "-e", fixture], {
    env: { ...process.env, ...Object.fromEntries(names.map((name) => [name, crypto.randomUUID()])) },
    stdout: "pipe",
  });
  const output = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  const [terminal, tool] = JSON.parse(output);
  expect(terminal).toContain("clean");
  expect(tool.trim()).toBe("clean");
});

test("runner redacts across stdout and stderr in live and replay order", async () => {
  const cwd = await makeTempDir("videcy-runner-streams-");
  const app = await createTestApp(cwd);
  const value = crypto.randomUUID();
  await Bun.write(
    join(cwd, "mixed.ts"),
    `
    const {writeSync} = require("node:fs");
    const value = process.env.R19_MIXED;
    writeSync(1, "before " + value.slice(0, 12));
    await Bun.sleep(50);
    writeSync(2, value.slice(12) + " after");
  `,
  );
  const put = await app.fetch(
    new Request("http://localhost/api/settings/secrets/R19_MIXED", {
      method: "PUT",
      body: JSON.stringify({ value }),
    }),
  );
  expect(put.status).toBe(200);
  const base = "http://localhost/api/ext/workspace-runner/";
  const res = await app.fetch(
    new Request(base + "run", {
      method: "POST",
      body: JSON.stringify({ command: "bun mixed.ts", secretKeys: ["R19_MIXED"] }),
    }),
  );
  expect(res.status).toBe(201);
  const { runId } = await res.json();
  for (let i = 0; i < 2; i++) {
    const events = await readSseEvents(await app.fetch(new Request(base + "stream?runId=" + runId)));
    const text = events.map((e) => ("text" in e ? e.text : "")).join("");
    expect(text.includes(value.slice(0, 12))).toBe(false);
    expect(text.includes(value.slice(12))).toBe(false);
    expect(text).toBe("before [REDACTED] after");
    expect(events.some((e) => e.type === "stderr" && e.text.includes(" after"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
  }
});

test("runner never reconstructs a secret from an interleaved preview URL or replay", async () => {
  const cwd = await makeTempDir("videcy-runner-preview-");
  const app = await createTestApp(cwd);
  const value = crypto.randomUUID();
  await Bun.write(
    join(cwd, "interleaved.ts"),
    `
    const {writeSync} = require("node:fs");
    const key = process.env.R19_PREVIEW;
    writeSync(1, "http://localhost:4501/token/" + key.slice(0, 12));
    await Bun.sleep(45);
    writeSync(2, "warning\\n");
    await Bun.sleep(45);
    writeSync(1, key.slice(12) + "\\nhttp://localhost:4502/ok\\n");
    await Bun.sleep(45);
    writeSync(2, "diagnostic " + key.slice(0, 17));
    await Bun.sleep(45);
    writeSync(1, "notice\\n");
    await Bun.sleep(45);
    writeSync(2, key.slice(17) + "\\n");
  `,
  );
  const base = "http://localhost/api/ext/workspace-runner/";
  for (const [name, secret] of [
    ["R19_PREVIEW", value],
    ["R19_NORMALIZED", "127.0.0.1:4503"],
  ]) {
    const put = await app.fetch(
      new Request("http://localhost/api/settings/secrets/" + name, {
        method: "PUT",
        body: JSON.stringify({ value: secret }),
      }),
    );
    expect(put.status).toBe(200);
  }
  const res = await app.fetch(
    new Request(base + "run", {
      method: "POST",
      body: JSON.stringify({
        command: "bun interleaved.ts && echo http://0.0.0.0:4503/demo",
        secretKeys: ["R19_PREVIEW", "R19_NORMALIZED"],
      }),
    }),
  );
  expect(res.status).toBe(201);
  const { runId } = await res.json();
  for (let i = 0; i < 2; i++) {
    const events = await readSseEvents(await app.fetch(new Request(base + "stream?runId=" + runId)));
    const list = await (await app.fetch(new Request(base + "list"))).text();
    for (const serialized of [JSON.stringify(events), list]) {
      expect(serialized.includes(value)).toBe(false);
      expect(serialized.includes("127.0.0.1:4503")).toBe(false);
    }
    for (const stream of ["stdout", "stderr"]) {
      const text = events.map((e) => (e.type === stream && "text" in e ? e.text : "")).join("");
      expect(text.includes(value)).toBe(false);
      expect(text).toContain("[REDACTED]");
    }
    expect(events.some((e) => e.type === "preview_url" && e.url === "http://localhost:4502/ok")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
  }
});

test("runner filters registered names from the parent env unless the stored value is explicitly requested", async () => {
  const cwd = await makeTempDir("videcy-runner-shadow-");
  const command = "bun shadow.ts";
  const app = await createTestApp(cwd, { enableTool: true, toolAllowedPrefixes: [command] });
  const stored = crypto.randomUUID();
  const digest = new Bun.CryptoHasher("sha256").update(stored).digest("hex");
  await Bun.write(
    join(cwd, "shadow.ts"),
    `
    const value = process.env.R19_SHADOW;
    console.log(!value ? "absent" : new Bun.CryptoHasher("sha256").update(value).digest("hex"));
  `,
  );
  const put = await app.fetch(
    new Request("http://localhost/api/settings/secrets/R19_SHADOW", {
      method: "PUT",
      body: JSON.stringify({ value: stored }),
    }),
  );
  expect(put.status).toBe(200);
  const prior = process.env.R19_SHADOW;
  process.env.R19_SHADOW = crypto.randomUUID();
  try {
    const base = "http://localhost/api/ext/workspace-runner/";
    for (const secretKeys of [undefined, [], ["R19_SHADOW"]]) {
      const response = await app.fetch(
        new Request(base + "run", { method: "POST", body: JSON.stringify({ command, secretKeys }) }),
      );
      expect(response.status).toBe(201);
      const events = await readSseEvents(
        await app.fetch(new Request(base + "stream?runId=" + (await response.json()).runId)),
      );
      const text = events
        .map((e) => ("text" in e ? e.text : ""))
        .join("")
        .trim();
      expect(text).toBe(secretKeys?.length ? digest : "absent");
    }
    const result = await app.kernel.callTool(
      "workspace_run_command",
      { command },
      {
        sessionId: "s",
        cwd,
        signal: new AbortController().signal,
      },
    );
    expect(JSON.parse(result.output).output.trim()).toBe("absent");
  } finally {
    if (prior === undefined) delete process.env.R19_SHADOW;
    else process.env.R19_SHADOW = prior;
  }
});

test("runner redacts unrequested stored secrets from commands, output, preview URLs and tool results", async () => {
  const cwd = await makeTempDir("videcy-runner-unrequested-");
  const command = "bun report.ts";
  const app = await createTestApp(cwd, { enableTool: true, toolAllowedPrefixes: [command] });
  const value = crypto.randomUUID();
  const base = "http://localhost/api/ext/workspace-runner/";
  for (const [name, stored] of [
    ["R19_HIDDEN", value],
    ["R19_HOST", "127.0.0.1:4505"],
    ["R19_SELECTED", crypto.randomUUID()],
  ]) {
    const put = await app.fetch(
      new Request("http://localhost/api/settings/secrets/" + name, {
        method: "PUT",
        body: JSON.stringify({ value: stored }),
      }),
    );
    expect(put.status).toBe(200);
    expect((await put.text()).includes(stored)).toBe(false);
  }
  await Bun.write(
    join(cwd, "report.ts"),
    `
    const { writeSync } = require("node:fs");
    if (process.env.R19_HIDDEN || process.env.R19_HOST) throw Error("unexpected injection");
    console.log(process.env.R19_SELECTED ? "selected" : "none");
    const value = ${JSON.stringify(value)};
    writeSync(1, "http://localhost:4504/" + value.slice(0, 8));
    await Bun.sleep(35);
    writeSync(1, value.slice(8) + "\\nhttp://0.0.0.0:4505/demo\\n");
    writeSync(2, "err " + value + "\\n");
  `,
  );
  function check(text: string) {
    expect(text.includes(value)).toBe(false);
    expect(text.includes("127.0.0.1:4505")).toBe(false);
  }
  for (const secretKeys of [undefined, ["R19_SELECTED"]]) {
    const result = await app.fetch(
      new Request(base + "run", {
        method: "POST",
        body: JSON.stringify({ command: command + " " + value, secretKeys }),
      }),
    );
    expect(result.status).toBe(201);
    const summary = await result.text();
    check(summary);
    for (let i = 0; i < 2; i++) {
      const events = await readSseEvents(
        await app.fetch(new Request(base + "stream?runId=" + JSON.parse(summary).runId)),
      );
      check(JSON.stringify(events));
      const text = events.map((e) => ("text" in e ? e.text : "")).join("");
      check(text);
      expect(text).toContain(secretKeys ? "selected" : "none");
      expect(text).toContain("[REDACTED]");
      expect(events.at(-1)).toMatchObject({ type: "exit", exitCode: 0 });
    }
    check(await (await app.fetch(new Request(base + "list"))).text());
  }
  const tool = await app.kernel.callTool(
    "workspace_run_command",
    { command },
    {
      sessionId: "s",
      cwd,
      signal: new AbortController().signal,
    },
  );
  check(tool.output);
  expect(JSON.parse(tool.output).output).toContain("none");
  expect(JSON.parse(tool.output).output).toContain("[REDACTED]");
});
