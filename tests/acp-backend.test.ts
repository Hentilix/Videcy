import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAcpBackend } from "../src/backends/acp-backend";
import { builtinBackendsPlugin } from "../src/backends/builtin-plugin";
import { buildSessionContext } from "../src/core/context";
import { VidecyKernel } from "../src/core/kernel";
import { buildSpawnCommand, resolveExecutable } from "../src/core/process";
import { createVidecyApp } from "../src/server/app";
import { SessionStore } from "../src/core/store";
import type { RunRequest, UnifiedEvent } from "../src/core/types";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "videcy-acp-"));
  writeFileSync(
    join(dir, "agent.ts"),
    String.raw`
    import { appendFileSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const { MODE, LOG } = process.env;
    writeFileSync(LOG, "");
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    const sessionId = "remote";
    const update = update => send({method:"session/update", params:{sessionId, update}});
    const finish = () => send({id:3,result:{stopReason:"end_turn", usage:{inputTokens:20,outputTokens:7,cachedReadTokens:5}}});
    for await (const line of createInterface({input:process.stdin})) {
      appendFileSync(LOG, line+"\n");
      const {method,id} = JSON.parse(line);
      if (MODE === "exit") { console.error("bad config"); process.exit(9); }
      if (MODE === "eof") process.exit(0);
      if (MODE === "rpc") { send({id,error:{code:-32000,message:"denied"}}); continue; }
      if (MODE === "hang") continue;
      if (MODE === "pending") { writeFileSync(LOG+".pending", String(process.pid)); continue; }
      if (method === "initialize") {
        if (MODE === "ok") await Bun.stderr.write("x".repeat(300000));
        send({id,result:{protocolVersion:1}});
      } else if (method === "session/new") {
        if (MODE === "pressure") {
          process.stdin.pause();
          send({id,result:{sessionId}});
          await Bun.stdout.write(JSON.stringify({jsonrpc:"2.0",method:"notice",params:{data:"x".repeat(2000000)}})+"\n");
          process.stdin.resume();
          continue;
        }
        send({id,result:{sessionId: MODE === "invalid" ? " " : sessionId,
          configOptions:[{id:"model-id",type:"select",category:"model"}]}});
      } else if (method === "session/set_config_option") {
        send({id,error:{code:-32601,message:"unsupported"}});
      } else if (method === "session/prompt") {
        if (MODE === "pressure") { finish(); continue; }
        if (MODE === "orphan") {
          const child = Bun.spawn(["/bin/sleep","3"],{detached:true,stdin:"ignore",stdout:"ignore",stderr:"inherit"});
          child.unref();
          writeFileSync(LOG+".child",String(child.pid));
          console.error("orphan exit");
          process.exit(9);
        }
        if (MODE === "no-ps") {
          writeFileSync(LOG+".parent",String(process.pid));
          process.on("SIGTERM",()=>{});
          setTimeout(()=>process.exit(11),2000);
          finish();
          continue;
        }
        if (MODE === "split" || MODE === "unfinished") {
          const result = JSON.stringify({jsonrpc:"2.0",id:3,result:{stopReason:"end_turn"}});
          const tail = JSON.stringify({jsonrpc:"2.0",id:8,method:"session/request_permission",params:{options:[]}});
          await Bun.stdout.write(result+"\n"+tail.slice(0,30));
          if (MODE === "split") {
            await Bun.sleep(70);
            await Bun.stdout.write(tail.slice(30)+"\n");
          }
          continue;
        }
        if (MODE === "detached" || MODE === "detachedCancel") {
          const child = Bun.spawn(["sleep","2"], {detached:true,stdin:"ignore",stdout:"ignore",stderr:"inherit"});
          child.unref();
          writeFileSync(LOG+".child", String(child.pid));
          update({sessionUpdate:"agent_message_chunk", content:{type:"text",text:"ready"}});
          if (MODE === "detached") finish();
          continue;
        }
        if (MODE === "foreign") {
          send({method:"session/update",params:{sessionId:"wrong",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"foreign"}}}});
          update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"right"}});
          finish();
          continue;
        }
        if (MODE === "signalExit") {
          process.on("SIGTERM",()=>{ console.error("shutdown error"); process.exit(9); });
          setInterval(()=>{},1000);
          finish();
          continue;
        }
        if (MODE === "trailing") {
          const tail = {jsonrpc:"2.0",id:7,method:"session/request_permission",params:{options:[{kind:"reject_once",optionId:"no"}]}};
          console.log(JSON.stringify({jsonrpc:"2.0",id:3,result:{stopReason:"end_turn"}})+"\n"+JSON.stringify(tail));
          continue;
        }
        if (MODE === "mixed") {
          [ {content:[null,{type:"text",text:"kept"}]}, {content:[null],stdout:"out",stderr:"err"}, {content:[null]} ]
            .forEach((rawOutput,i) => update({sessionUpdate:"tool_call",toolCallId:i,status:"completed",rawOutput}));
          finish();
          continue;
        }
        if (MODE === "outputs") {
          const outputs = ["literal", {content:[{type:"text",text:"result"}]}, {done:1}, undefined];
          outputs.forEach((rawOutput,i) => update({sessionUpdate:"tool_call",toolCallId:i,title:"probe",rawOutput,
            status:i===3?"failed":"completed"}));
          update({sessionUpdate:"usage_update", inputTokens:2,outputTokens:1,cachedInputTokens:0,cachedReadTokens:1});
          finish();
          continue;
        }
        if (MODE === "stubborn") {
          process.on("SIGTERM",()=>{});
          const child = Bun.spawn(["sleep","30"]);
          writeFileSync(LOG+".pids", JSON.stringify([process.pid, child.pid]));
          setInterval(()=>{}, 1000);
        }
        update({sessionUpdate:"agent_message_chunk", content:{type:"text", text:"你好"}});
        if (MODE === "stubborn" || MODE === "cancel") continue;
        if (MODE === "lateExit") { finish(); console.error("late failure"); process.exit(8); }
        update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"plan"}});
        update({sessionUpdate:"tool_call",toolCallId:1,title:"shell",rawInput:{cmd:"ls"}});
        update({sessionUpdate:"tool_call_update",toolCallId:1,status:"in_progress"});
        update({sessionUpdate:"tool_call_update",toolCallId:1,status:"completed",rawOutput:{stdout:"a",stderr:"b"}});
        update({sessionUpdate:"tool_call",toolCallId:"2",name:"edit",locations:[{path:"x"}]});
        update({sessionUpdate:"tool_call_update",toolCallId:"2",status:"failed",content:[{type:"content",content:{type:"text",text:"readonly"}}]});
        update({sessionUpdate:"tool_call",toolCallId:"3",name:"diff",status:"completed",content:[{type:"diff",path:"main.ts",newText:"new"}]});
        update({sessionUpdate:"usage_update",used:-1,size:"bad"});
        update({sessionUpdate:"usage_update",used:120,size:8000,cost:{amount:0.1}});
        const options = ["allow_once","reject_always","reject_once"].map(kind=>({kind,optionId:"opt-"+kind}));
        for (const n of [3,2,1]) send({id:n,method:"session/request_permission",params:{options:options.slice(0,n)}});
        send({id:"unknown",method:"fs/read_text_file",params:{}});
      } else if (method === "session/cancel" && (MODE === "cancel" || MODE === "detachedCancel")) {
        send({id:3,result:{stopReason:"cancelled"}});
      } else if (id === "unknown") finish();
    }
  `,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = { id: "acp:test", name: "Test", description: "Local agent", command: process.execPath };
function agent(mode = "ok", log = "log") {
  return createAcpBackend({
    ...base,
    args: [join(dir, "agent.ts")],
    env: { MODE: mode, LOG: join(dir, log) },
    graceMs: mode === "split" ? 350 : 60,
    handshakeTimeoutMs: mode === "hang" ? 100 : 2000,
  });
}
function request(signal = new AbortController().signal): RunRequest {
  return { signal, sessionId: "local", backendId: base.id, cwd: ".", prompt: "go", systemPrompt: "", history: [] };
}
function frames() {
  return readFileSync(join(dir, "log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("ACP registers alongside existing backends and checks PATH and absolute commands", async () => {
  const kernel = new VidecyKernel();
  await kernel.mountPlugin(builtinBackendsPlugin);
  const backends = await kernel.listBackends();
  expect(backends.map((b) => b.id)).toEqual([
    "local:harness",
    "cli:codex",
    "cli:agy",
    "api:deepseek",
    "api:openai",
    "acp:agy",
    "acp:dsh",
    "acp:codex",
    "acp:claude",
    "acp:gemini",
  ]);
  expect(backends.filter((b) => b.kind === "acp")).toHaveLength(5);
  expect(await agent().available()).toBe(true);
  expect(await createAcpBackend({ ...base, command: join(dir, "missing") }).available()).toBe(false);
  expect(await createAcpBackend({ ...base, command: "bun" }).available()).toBe(true);
});

test("ACP stdio preserves full history, services reverse requests and persists Inspector trace", async () => {
  const store = new SessionStore(join(dir, "store.db"));
  try {
    const kernel = new VidecyKernel();
    await kernel.mountPlugin({
      name: "test",
      setup(ctx) {
        ctx.registerBackend(agent());
      },
    });
    const { id: sessionId, backendId } = store.createSession({ backendId: base.id, cwd: "." });
    const history = Array.from({ length: 12 }, (_, i) =>
      store.appendMessage({ sessionId, role: "user", content: "turn-" + i + "!" }),
    );
    const events: UnifiedEvent[] = [];
    const turn = await kernel.runTurn({ ...request(), sessionId, history, systemPrompt: "rules", model: " m " }, (ev) =>
      events.push(ev),
    );
    expect(turn.error).toBeUndefined();
    expect(turn.assistantText).toBe("你好");
    const [init, start, model, prompt, once, always, cancel, unknown] = frames();
    expect(init).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "videcy", version: "0.1.0" },
      },
    });
    expect(start).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: resolve("."), mcpServers: [] },
    });
    expect(model.method).toBe("session/set_config_option");
    expect(model.params).toEqual({ sessionId: "remote", configId: "model-id", value: "m" });
    expect(prompt).toMatchObject({ id: 3, method: "session/prompt", params: { sessionId: "remote" } });
    expect(prompt.params.prompt[0].text).toMatch(
      /\[System Instructions\]\nrules.*\[Previous Thread Context\].*turn-0!.*turn-11!.*\[Current User Request\]\ngo/s,
    );
    expect(once).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { outcome: { outcome: "selected", optionId: "opt-reject_once" } },
    });
    expect(always.result.outcome.optionId).toBe("opt-reject_always");
    expect(cancel.result.outcome).toEqual({ outcome: "cancelled" });
    expect(unknown).toMatchObject({ id: "unknown", error: { code: -32601 } });
    expect(events).toContainEqual({ type: "status", message: "shell: in_progress" });
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
    expect(events.filter((e) => e.type === "status" && e.message.includes("拒绝"))).toHaveLength(3);
    store.appendMessage({ sessionId, role: "assistant", backendId, content: turn.assistantText, meta: { ...turn } });
    const messages = store.listMessages(sessionId);
    const meta = messages.at(-1)!.meta!;
    expect(meta.thinking).toBe("plan");
    expect(meta.toolCalls?.[0]).toEqual({
      id: "1",
      name: "shell",
      input: { cmd: "ls" },
      status: "ok",
      output: "a\nb",
      isError: false,
    });
    expect(meta.toolCalls?.[1]).toEqual({
      id: "2",
      name: "edit",
      input: { locations: [{ path: "x" }] },
      status: "error",
      output: "readonly",
      isError: true,
    });
    expect(meta.toolCalls?.[2]?.output).toContain("main.ts");
    expect(meta.usage).toEqual({
      inputTokens: 20,
      outputTokens: 7,
      cachedInputTokens: 5,
      costUsd: 0.1,
      contextTokens: 120,
      contextWindow: 8000,
    });
    const snapshot = buildSessionContext({
      sessionId,
      backendId,
      messages,
      systemPrompt: "rules",
      hasBeforeRunHooks: false,
    });
    expect(snapshot.messages.every((m) => m.included)).toBe(true);
    expect(snapshot.lastContextAnchor).toMatchObject({ contextTokens: 120, contextWindow: 8000 });
  } finally {
    store.close();
  }
});

test("ACP pre-abort prevents spawn even during startup status", async () => {
  for (const early of [true, false]) {
    const controller = new AbortController();
    if (early) controller.abort();
    const events: UnifiedEvent[] = [];
    await agent().run(request(controller.signal), (ev) => {
      if (ev.type === "status") controller.abort();
      events.push(ev);
    });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "aborted" });
    expect(existsSync(join(dir, "log"))).toBe(false);
  }
});

for (const mode of ["cancel", "stubborn"])
  test("ACP sends cancel and reaps processes: " + mode, async () => {
    const controller = new AbortController();
    const events: UnifiedEvent[] = [];
    await agent(mode).run(request(controller.signal), (ev) => {
      events.push(ev);
      if (ev.type === "text_delta") controller.abort();
    });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "aborted" });
    expect(frames()[2].params.prompt).toEqual([{ type: "text", text: "go" }]);
    expect(frames().at(-1)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "remote" } });
    if (mode === "stubborn") {
      const pids: number[] = JSON.parse(readFileSync(join(dir, "log.pids"), "utf8"));
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
    }
  });

for (const [mode, pattern] of [
  ["exit", /bad config/],
  ["lateExit", /late failure/],
  ["rpc", /denied/],
  ["eof", /EOF/],
  ["invalid", /sessionId/],
  ["hang", /timeout/i],
] as const)
  test("ACP rejects " + mode, async () => {
    await expect(agent(mode).run(request(), () => {})).rejects.toThrow(pattern);
  });

test("ACP preserves a multi-byte prompt larger than pipe capacity", async () => {
  const prompt = "长对话".repeat(100000);
  await agent().run({ ...request(), prompt }, () => {});
  expect(frames()[2].params.prompt[0].text === prompt).toBe(true);
});

test("ACP abort while initialize is pending releases the process immediately", async () => {
  const controller = new AbortController();
  const events: UnifiedEvent[] = [];
  const running = agent("pending").run(request(controller.signal), (ev) => events.push(ev));
  const path = join(dir, "log.pending");
  for (let i = 0; i < 100 && !existsSync(path); i++) await Bun.sleep(10);
  controller.abort();
  await running;
  const pid = Number(readFileSync(path, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
  expect(events.at(-1)).toEqual({ type: "done", finishReason: "aborted" });
});

test("ACP through RunManager persists tool outputs, zero cache updates and prompt usage", async () => {
  const app = await createVidecyApp({
    cwd: dir,
    pluginsDir: dir + "/plugins",
    dbPath: ":memory:",
    watchPlugins: false,
  });
  try {
    await app.kernel.mountPlugin({
      name: "offline",
      setup(ctx) {
        ctx.registerBackend(agent("outputs"));
      },
    });
    const { id } = app.store.createSession({ backendId: base.id, cwd: dir });
    const res = await app.fetch(
      new Request("http://localhost/api/sessions/" + id + "/run", {
        method: "POST",
        body: JSON.stringify({ prompt: "go" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"cachedInputTokens":0');
    const reply = app.store.listMessages(id).at(-1)!;
    expect(reply.meta?.toolCalls?.map((t) => t.output)).toEqual(["literal", "result", '{"done":1}', "Tool failed"]);
    expect(reply.meta?.usage).toEqual({ inputTokens: 22, outputTokens: 8, cachedInputTokens: 5 });
  } finally {
    await app.close();
  }
});

for (const mode of ["detached", "detachedCancel"]) {
  test("ACP reaps detached descendants holding stderr on " + mode, async () => {
    const controller = new AbortController();
    const start = Date.now();
    const events: UnifiedEvent[] = [];
    await agent(mode).run(request(controller.signal), (ev) => {
      events.push(ev);
      if (mode === "detachedCancel" && ev.type === "text_delta") controller.abort();
    });
    expect(Date.now() - start).toBeLessThan(1500);
    const child = Number(readFileSync(join(dir, "log.child"), "utf8"));
    expect(() => process.kill(child, 0)).toThrow(/ESRCH|No such process/i);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: mode === "detached" ? "end_turn" : "aborted" });
  });
}

test("ACP drains stdout while a large prompt is still being written", async () => {
  const prompt = "p".repeat(2000000);
  const events: UnifiedEvent[] = [];
  await agent("pressure").run({ ...request(AbortSignal.timeout(1500)), prompt }, (ev) => events.push(ev));
  expect(events.at(-1)).toEqual({ type: "done", finishReason: "end_turn" });
  expect(frames()[2].params.prompt[0].text === prompt).toBe(true);
});

test("ACP excludes updates for a different remote session", async () => {
  const events: UnifiedEvent[] = [];
  await agent("foreign").run(request(), (ev) => events.push(ev));
  expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "right" }]);
});

test("ACP preserves voluntary nonzero exit and diagnostic in SIGTERM handler", async () => {
  await expect(agent("signalExit").run(request(), () => {})).rejects.toThrow(/code 9[\s\S]*shutdown error/);
});

test("ACP answers permission request buffered after prompt result", async () => {
  await agent("trailing").run(request(), () => {});
  expect(frames().at(-1)).toEqual({
    jsonrpc: "2.0",
    id: 7,
    result: { outcome: { outcome: "selected", optionId: "no" } },
  });
});

test("ACP mixed tool blocks preserve text and fall through to streams or JSON", async () => {
  const outputs: string[] = [];
  await agent("mixed").run(request(), (ev) => {
    if (ev.type === "tool_result") outputs.push(ev.output);
  });
  expect(outputs).toEqual(["kept", "out\nerr", '{"content":[null]}']);
});

test("ACP reaps a detached orphan after abrupt agent exit without affecting a parallel run", async () => {
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const other = agent("cancel", "parallel").run(request(controller.signal), (ev) => {
    if (ev.type === "text_delta") ready.resolve();
  });
  try {
    await ready.promise;
    await expect(agent("orphan").run(request(), () => {})).rejects.toThrow(/code 9[\s\S]*orphan exit/);
    const pid = Number(readFileSync(join(dir, "log.child"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
  } finally {
    controller.abort();
    await other;
  }
  expect(readFileSync(join(dir, "parallel"), "utf8")).toContain('"method":"session/cancel"');
});

test("ACP still kills a stubborn agent when PATH contains no ps", async () => {
  // Bun resolves executables from the PATH it received on startup.
  const source = `
    import {createAcpBackend} from "./src/backends/acp-backend";
    if (Bun.which("ps") !== null) throw new Error("ps unexpectedly available");
    const backend = createAcpBackend(${JSON.stringify({
      ...base,
      args: [join(dir, "agent.ts")],
      env: { MODE: "no-ps", LOG: join(dir, "log") },
    })});
    await backend.run({... ${JSON.stringify(request())},signal:new AbortController().signal},ev=>console.log(JSON.stringify(ev)));
  `;
  const result = Bun.spawnSync([process.execPath, "-e", source], { env: { ...process.env, PATH: dir }, timeout: 4000 });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('"finishReason":"end_turn"');
  const pid = Number(readFileSync(join(dir, "log.parent"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
});

test("ACP completes a split trailing permission request before closing stdin", async () => {
  await agent("split").run(request(), () => {});
  expect(frames().at(-1)).toEqual({ jsonrpc: "2.0", id: 8, result: { outcome: { outcome: "cancelled" } } });
});

test("ACP reports an unfinished trailing frame at the drain deadline", async () => {
  await expect(agent("unfinished").run(request(), () => {})).rejects.toThrow(/incomplete.*frame/i);
});

for (const cancelFirst of [false, true]) {
  test("side-chat close reaps stubborn ACP with default grace" + (cancelFirst ? " after reader cancellation" : ""), async () => {
    const app = await createVidecyApp({cwd:dir, pluginsDir:join(dir,"plugins"), dbPath:":memory:", watchPlugins:false});
    let closed = false;
    try {
      await app.kernel.mountPlugin({name:"test:side-acp",setup(ctx) {
        ctx.registerBackend(createAcpBackend({
          ...base, args:[join(dir,"agent.ts")], env:{MODE:"stubborn",LOG:join(dir,"log")},
        }));
      }});
      const {id} = app.store.createSession({backendId:base.id,cwd:dir});
      const response = await app.fetch(new Request("http://localhost/api/sessions/"+id+"/side-chat", {
        method:"POST",body:JSON.stringify({prompt:"wait"}),
      }));
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      while (true) {
        const {done,value} = await reader.read();
        if (done) throw Error("ACP exited before prompt");
        if (new TextDecoder().decode(value).includes("text_delta")) break;
      }
      const pids: number[] = JSON.parse(readFileSync(join(dir,"log.pids"),"utf8"));
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(process.kill(pid,0)).toBe(true);
      if (cancelFirst) {
        const start = performance.now();
        await reader.cancel();
        expect(performance.now()-start).toBeLessThan(1400);
      }
      await app.close();
      closed = true;
      expect(frames().at(-1)?.method).toBe("session/cancel");
      for (const pid of pids) expect(() => process.kill(pid,0)).toThrow(/ESRCH|No such process/i);
    } finally {
      if (!closed) await app.close();
    }
  }, 6000);
}

test("resolveExecutable and buildSpawnCommand handle Windows npm .cmd shims, PATHEXT priority, and common install dirs", () => {
  const winFiles = new Set([
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp",
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp.cmd",
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\dist\\index.js",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.exe",
    "C:\\Tools\\custom.cmd",
  ]);
  const winEnv = {
    PATH: "C:\\Program Files\\nodejs",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    USERPROFILE: "C:\\Users\\dev",
    APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
  };
  const isFile = (p: string) => winFiles.has(p);

  // Must pick codex-acp.cmd over extensionless POSIX shell shim in %APPDATA%\npm even when not in PATH
  const codexAcp = resolveExecutable("codex-acp", { platform: "win32", env: winEnv, isFile });
  expect(codexAcp).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp.cmd");

  // Must discover agy.exe in %LOCALAPPDATA%\Programs\Antigravity\bin even when not in PATH
  const agyWin = resolveExecutable("agy", { platform: "win32", env: winEnv, isFile });
  expect(agyWin).toBe("C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.exe");

  // Must unwrap npm .cmd shim directly to node.exe + entry JS without cmd.exe
  const unwrapped = buildSpawnCommand(codexAcp!, ["--ephemeral"], {
    platform: "win32",
    env: winEnv,
    isFile,
    readFile: () => '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@agentclientprotocol\\codex-acp\\dist\\index.js" %*\r\n',
  });
  expect(unwrapped).toEqual([
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\dist\\index.js",
    "--ephemeral",
  ]);

  // Non-Node .cmd falls back cleanly to cmd.exe /d /c
  const wrapped = buildSpawnCommand("C:\\Tools\\custom.cmd", ["acp"], {
    platform: "win32",
    env: winEnv,
    isFile,
    readFile: () => "@ECHO off\r\nsome-tool.exe %*\r\n",
  });
  expect(wrapped).toEqual(["C:\\Windows\\System32\\cmd.exe", "/d", "/c", "C:\\Tools\\custom.cmd", "acp"]);

  // POSIX discovers ~/.local/bin even when omitted from PATH
  const posixFiles = new Set(["/home/dev/.local/bin/agy"]);
  const agyPosix = resolveExecutable("agy", {
    platform: "linux",
    env: { PATH: "/usr/bin", HOME: "/home/dev" },
    isExecutable: (p) => posixFiles.has(p),
  });
  expect(agyPosix).toBe("/home/dev/.local/bin/agy");
});

test("ACP probe distinguishes missing CLI, unauthenticated CLI, and authenticated CLI with models", async () => {
  const probeAgent = join(dir, "probe-agent.ts");
  writeFileSync(
    probeAgent,
    String.raw`
    import { createInterface } from "node:readline";
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentInfo: { title: "Mock ACP", version: "2.0.0" } } });
      } else if (method === "session/new") {
        if (process.env.MOCK_AUTH === "none") {
          send({ id, error: { code: -32000, message: "Authentication required" } });
        } else {
          send({ method: "auth/status_update", params: { state: "authenticated", accounts: [{ label: "Pro Plan", active: true, email: "u@example.com" }] } });
          send({
            id,
            result: {
              sessionId: "s1",
              configOptions: [
                { id: "model", category: "model", type: "select", currentValue: "m-fast", options: [{ value: "m-fast" }, { value: "m-smart" }] },
                { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low" }, { value: "high" }] },
              ],
            },
          });
        }
      } else if (method === "session/set_config_option") {
        send({ id, result: {} });
      } else if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ id, result: { stopReason: "end_turn" } });
      }
    }
    `,
  );

  const app = await createVidecyApp({ cwd: dir, pluginsDir: join(dir, "plugins"), dbPath: ":memory:", watchPlugins: false });
  try {
    // Missing CLI returns installed:false with clear error
    await app.fetch(new Request("http://localhost/api/settings/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "acp:missing", kind: "acp", command: join(dir, "does-not-exist") }),
    }));
    const missingRes = await (await app.fetch(new Request("http://localhost/api/settings/providers/acp:missing/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }))).json();
    expect(missingRes).toMatchObject({ ok: false, installed: false, authenticated: false });

    // Unauthenticated CLI returns installed:true, authenticated:false (never false-positive ok:true)
    await app.fetch(new Request("http://localhost/api/settings/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "acp:unauth", kind: "acp", command: process.execPath, args: [probeAgent], env: { MOCK_AUTH: "none" } }),
    }));
    const unauthRes = await (await app.fetch(new Request("http://localhost/api/settings/providers/acp:unauth/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }))).json();
    expect(unauthRes).toMatchObject({ ok: false, installed: true, authenticated: false, agentName: "Mock ACP", agentVersion: "2.0.0" });

    // Authenticated CLI returns ok:true, accountLabel, models, and updates /api/backends models
    await app.fetch(new Request("http://localhost/api/settings/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "acp:ready", kind: "acp", command: process.execPath, args: [probeAgent], env: { MOCK_AUTH: "ok" } }),
    }));
    const readyRes = await (await app.fetch(new Request("http://localhost/api/settings/providers/acp:ready/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }))).json();
    expect(readyRes).toMatchObject({
      ok: true,
      installed: true,
      authenticated: true,
      protocolVersion: 1,
      agentName: "Mock ACP",
      agentVersion: "2.0.0",
      accountLabel: "Pro Plan · u@example.com",
      currentModel: "m-fast",
      models: ["m-fast", "m-smart"],
    });
    const backends = await (await app.fetch(new Request("http://localhost/api/backends"))).json();
    expect(backends.backends.find((b: { id: string }) => b.id === "acp:ready")?.models).toEqual(["m-fast", "m-smart"]);
  } finally {
    await app.close();
  }
});

test("ACP normalizes bracketed model effort and applies reasoningEffort config option", async () => {
  const seen: unknown[] = [];
  const effortAgent = join(dir, "effort-agent.ts");
  writeFileSync(
    effortAgent,
    String.raw`
    import { appendFileSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    writeFileSync(process.env.LOG!, "");
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    for await (const line of createInterface({ input: process.stdin })) {
      appendFileSync(process.env.LOG!, line + "\n");
      const { method, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      else if (method === "session/new") {
        send({
          id,
          result: {
            sessionId: "s",
            configOptions: [
              { id: "model", category: "model", type: "select", options: [{ value: "gpt-6.3-astra" }] },
              { id: "reasoning_effort", category: "thought_level", type: "select", options: [{ value: "low" }, { value: "high" }] },
            ],
          },
        });
      } else if (method === "session/set_config_option") send({ id, result: {} });
      else if (method === "session/prompt") send({ id, result: { stopReason: "end_turn" } });
    }
    `,
  );
  const backend = createAcpBackend({
    ...base,
    args: [effortAgent],
    env: { LOG: join(dir, "effort.log") },
  });
  await backend.run({ ...request(), model: "gpt-6.3-astra[low]" }, (ev) => seen.push(ev));
  const sent = readFileSync(join(dir, "effort.log"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(sent.filter((f) => f.method === "session/set_config_option").map((f) => f.params)).toEqual([
    { sessionId: "s", configId: "model", value: "gpt-6.3-astra" },
    { sessionId: "s", configId: "reasoning_effort", value: "low" },
  ]);
  expect(seen.at(-1)).toEqual({ type: "done", finishReason: "end_turn" });
});
