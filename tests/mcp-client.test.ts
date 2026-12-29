import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpService } from "../plugins/mcp-client";
import { mcpBridgeToolName } from "../plugins/mcp-client";
import { VidecyKernel } from "../src/core/kernel";
import { PluginHost } from "../src/core/plugin-host";
import { createVidecyApp } from "../src/server/app";

const name = "user:mcp-client";
const filename = "fixture-mcp-client.ts";
let dir: string, pluginsDir: string, log: string;
let kernel: VidecyKernel, host: PluginHost;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "videcy-mcp-"));
  pluginsDir = join(dir, "plugins");
  log = join(dir, "frames");
  kernel = new VidecyKernel();
  host = new PluginHost(kernel, pluginsDir);
  writeFileSync(join(dir, "server.ts"), String.raw`
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const { LOG } = process.env;
    appendFileSync(LOG+".pids", process.pid+"\n");
    appendFileSync(LOG+".markers", process.env.VIDECY_MCP_CONN_ID+"\n");
    const mode = readFileSync("mode","utf8");
    const send = frame => console.log(JSON.stringify({jsonrpc:"2.0",...frame})+"\r");
    let delayed;
    for await (const line of createInterface({input:process.stdin})) {
      appendFileSync(LOG, line+"\n");
      const {method,id,params} = JSON.parse(line);
      if (method === "initialize") {
        if (mode === "slow-init") continue;
        if (mode === "duplicate-init") {
          const reply = JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:"2024-11-05"}})+"\n";
          await Bun.stdout.write(reply+reply);
          continue;
        }
        if (["stubborn-child", "clean-env", "respawn"].includes(mode)) {
          process.on("SIGTERM", () => {});
          setInterval(() => {}, 1000);
          const child = Bun.spawn([process.execPath,"-e",
            'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000); console.log("ready")'],
            {detached:true,stdin:"ignore",stdout:"pipe",stderr:"inherit",
              env:mode === "clean-env" ? {ONLY:"independent"} : process.env});
          await child.stdout.getReader().read();
          writeFileSync(LOG+".child",String(child.pid));
          if (mode === "respawn") child.exited.then(() => {
            const replacement = Bun.spawn(["/bin/sleep","30"], {
              detached:true,stdin:"ignore",stdout:"ignore",stderr:"ignore",
            });
            writeFileSync(LOG+".replacement",String(replacement.pid));
          });
        }
        send({id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"fake",version:"1"}}});
      } else if (method === "tools/list") {
        if (mode.startsWith("cursor-")) {
          send({id,result:{tools:[{name:"partial"}],nextCursor:JSON.parse(mode.slice(7))}});
        } else if (mode === "pages") {
          send({id,result:{tools:[],nextCursor:"again"}});
        } else if (mode === "reverse-ping") {
          send({method:"notifications/tools/list_changed"});
          send({method:"ping",id});
          send({method:"other",id:"other"});
        } else if (params.cursor === "next") {
          send({id,result:{tools:[{name:"second",description:42,inputSchema:[]},null,{name:" "},{}]}});
        } else {
          send({id,result:{tools:[{name:"echo",description:"Echo text",inputSchema:{type:"object"}}],
            nextCursor:mode === "paginate" ? "next" : undefined}});
        }
      } else if (!method && id === "other") {
        send({id:2,result:{tools:[{name:"pong"}]}});
      } else if (method === "tools/call") {
        if (mode === "slow-call") continue;
        if (mode === "orphan" || mode === "orphan-clean") {
          const child = Bun.spawn([process.execPath, "-e",
            'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000); console.error("ready")'], {
            detached:true, stdin:"ignore", stdout:"inherit", stderr:"pipe",
            env:mode === "orphan-clean" ? {ONLY:"independent"} : process.env,
          });
          await child.stderr.getReader().read();
          child.unref();
          writeFileSync(LOG+".child",String(child.pid));
          if (mode === "orphan-clean") await Bun.sleep(150);
          process.exit(18);
        }
        if (mode === "crash") {
          await Bun.stderr.write("discard-me"+"x".repeat(300000)+"crash diagnostic\n");
          process.exit(17);
        }
        if (mode === "eof") process.exit(0);
        if (mode === "bad-json") { console.log("{broken"); continue; }
        if (params.name === "rpc-error") { send({id,error:{code:-32001,message:"denied"}}); continue; }
        if (params.name === "empty") { send({id,result:{content:[]}}); continue; }
        if (params.name === "blocks") {
          send({id,result:{isError:true,content:[
            {type:"text",text:"oops"},{type:"resource",resource:{text:"body"}},
            {type:"resource",resource:{uri:"file:///demo"}},{type:"image",mimeType:"image/png",data:"abc"},
            {type:"audio",mimeType:"audio/wav"},{type:"extra",value:1}
          ]}});
          continue;
        }
        const text = params.arguments.text ?? JSON.stringify(params.arguments);
        const response = {id,result:{content:[{type:"text",text}]}};
        if (mode === "blank") console.log("  \r");
        if (mode === "empty-frame") console.log("{}");
        if (mode === "mixed-error") { send({...response,error:"invalid"}); continue; }
        if (mode === "mixed-object") { send({...response,error:{code:-32001,message:"denied"}}); continue; }
        if (mode === "invalid-error") { send({id,error:[]}); continue; }
        if (mode === "bad-code") { send({id,error:{code:"bad",message:"denied"}}); continue; }
        if (mode === "bad-message") { send({id,error:{code:-32001,message:{toString:null}}}); continue; }
        if (mode === "bad-utf8") {
          const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0",...response})+"\n");
          bytes[bytes.indexOf("{}")] = 0xff;
          await Bun.stdout.write(bytes);
          continue;
        }
        if (params.name === "split") {
          const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0",...response})+"\r\n");
          const at = bytes.indexOf("汉")+1;
          await Bun.stdout.write(bytes.subarray(0,at));
          await Bun.sleep(10);
          await Bun.stdout.write(bytes.subarray(at));
          send(delayed);
        } else if (params.name === "delay") delayed = response;
        else send(response);
      }
    }
  `);
});

afterEach(async () => {
  await host.stopWatch();
  await kernel.disposeAll();
  rmSync(dir, { recursive: true, force: true });
});

function source() {
  return readFileSync(resolve("plugins", "mcp-client.ts"), "utf8");
}

function config(mode = "ok", timeoutMs = 2000) {
  writeFileSync(join(dir, "mode"), mode);
  return { servers: { local: {
    command: process.execPath, args: ["server.ts"], cwd: dir, timeoutMs,
    env: { LOG: log, VIDECY_MCP_CONN_ID: "must-be-overridden" },
  } } };
}

async function mount(settings: Record<string, unknown>) {
  await host.init(false);
  expect((await host.saveAndReloadPlugin(filename, source())).status.status).toBe("loaded");
  expect((await host.setPluginConfig(name, settings)).status).toBe("loaded");
  return kernel.getService<McpService>("mcp")!;
}

function command(args = "", cmd = "mcp") {
  return kernel.listCommands().find(c => c.name === cmd)!.run(args, { kernel, sessionId: "test", cwd: dir });
}

function frames() {
  return readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function pids() {
  return readFileSync(log + ".pids", "utf8").trim().split("\n").map(Number);
}

function expectGone(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i);
}

test("empty or invalid configuration mounts without a widget or a process", async () => {
  const service = await mount({});
  expect(service.listServers()).toEqual([]);
  expect(await command()).toContain("未配置");
  expect(kernel.listWidgets()).toEqual([]);
  for (const servers of [{}, null, [], "invalid", { broken: { command: " " } }]) {
    expect((await host.setPluginConfig(name, { servers })).status).toBe("loaded");
    expect(kernel.listWidgets()).toEqual([]);
    const result = await command();
    expect(result).toContain("未配置");
    if (servers === null || Object.keys(servers).length || Array.isArray(servers)) expect(result).toContain("Invalid");
  }
  expect(existsSync(log + ".pids")).toBe(false);
});

test("bad entries are diagnosed individually, valid servers and read-only commands stay lazy", async () => {
  const valid = config().servers.local;
  const service = await mount({ servers: {
    local: valid, default: { command: "bun" }, "bad name": valid, "": valid,
    missing: {}, nul: { command: "x\0" }, badArgs: { ...valid, args: [1] },
    emptyDir: { ...valid, cwd: "" }, badDir: { ...valid, cwd: "x\0" },
    badEnv: { ...valid, env: { foo: 1 } }, badTimeout: { ...valid, timeoutMs: 0 },
  } });
  expect(service.listServers().map(s => [s.name, s.timeoutMs, s.connected])).toEqual([
    ["local", 2000, false], ["default", 10000, false],
  ]);
  expect(service.listServers()[0]).not.toHaveProperty("env");
  const summary = await command();
  for (const key of ["bad name", "missing", "nul", "badArgs", "emptyDir", "badDir", "badEnv", "badTimeout"]) {
    expect(summary).toContain(key);
  }
  expect(await command("a b")).toContain("用法");
  await expect(service.callTool("local", "echo", new Date() as never)).rejects.toThrow(/object|对象/);
  expect(existsSync(log + ".pids")).toBe(false);
});

test("verifyPluginSource reports commands and conditional sidebar without starting configured servers", async () => {
  await host.init(false);
  for (const settings of [{}, config()]) {
    const result = await host.verifyPluginSource(filename, source(), { config: settings });
    expect(result).toMatchObject({
      ok: true, pluginName: name,
      capabilities: { commands: ["mcp", "mcp-call"], widgets: "servers" in settings ? ["mcp-servers"] : [],
        backends: [], presets: [] },
    });
  }
  expect(existsSync(log + ".pids")).toBe(false);
});

test("a dependent plugin lists and calls tools over one initialized connection, then loses access on unload", async () => {
  await mount(config());
  const consumer = await host.saveAndReloadPlugin("consumer.ts", `
    import type { McpService } from "../plugins/mcp-client";
    export default {
      name:"consumer", dependencies:["user:mcp-client"],
      setup(ctx) {
        const service = ctx.getService<McpService>("mcp");
        ctx.provideService("consumer", {
          servers: () => service.listServers(),
          tools: () => service.listTools("local"),
          echo: () => service.callTool("local","echo",{text:"hello"}),
        });
      }
    };
  `);
  expect(consumer.status.status).toBe("loaded");
  const client = kernel.getService<{
    servers: McpService["listServers"]; tools: () => ReturnType<McpService["listTools"]>;
    echo: () => ReturnType<McpService["callTool"]>;
  }>("consumer")!;
  expect(client.servers()[0].connected).toBe(false);
  expect(await client.tools()).toEqual([{ name: "echo", description: "Echo text", inputSchema: { type: "object" } }]);
  expect(await client.echo()).toEqual({ text: "hello", isError: false, content: [{ type: "text", text: "hello" }] });
  expect(client.servers()[0].connected).toBe(true);
  expect(frames()).toEqual([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "videcy", version: "0.1.0" },
    } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } },
  ]);
  expect(await kernel.unmountPlugin(name)).toEqual([]);
  expectGone(pids()[0]);
  await expect(client.tools()).rejects.toThrow(/disposed/);
  await expect(client.echo()).rejects.toThrow(/disposed/);
  expect(pids()).toHaveLength(1);
});

test("concurrent callers share one handshake, match out-of-order replies and preserve split UTF-8 frames", async () => {
  const service = await mount(config());
  const text = "汉🎧".repeat(100000);
  const [slow, fast, split] = await Promise.all([
    service.callTool("local", "delay", { text: "first" }),
    service.callTool("local", "echo", { text: "second" }),
    service.callTool("local", "split", { text }),
  ]);
  expect(slow.text).toBe("first");
  expect(fast.text).toBe("second");
  expect(split.text).toBe(text);
  expect(frames().map(f => f.id)).toEqual([1, undefined, 2, 3, 4]);
  expect(pids()).toHaveLength(1);
});

test("tools/list follows cursors and filters malformed tool metadata", async () => {
  const service = await mount(config("paginate"));
  expect(await service.listTools("local")).toEqual([
    { name: "echo", description: "Echo text", inputSchema: { type: "object" } }, { name: "second" },
  ]);
  expect(frames().slice(2).map(f => f.params)).toEqual([{}, { cursor: "next" }]);
});

test("tools/list stops after 20 pages instead of looping on a repeated cursor", async () => {
  const service = await mount(config("pages"));
  await expect(service.listTools("local")).rejects.toThrow(/20/);
  expect(frames().filter(f => f.method === "tools/list")).toHaveLength(20);
});

test("server ping IDs have a separate namespace, unknown requests receive -32601 and notices get no reply", async () => {
  const service = await mount(config("reverse-ping"));
  expect(await service.listTools("local")).toEqual([{ name: "pong" }]);
  expect(frames().slice(3)).toEqual([
    { jsonrpc: "2.0", id: 2, result: {} },
    { jsonrpc: "2.0", id: "other", error: { code: -32601, message: "Method not found" } },
  ]);
});

for (const cursor of ["0", "false", "null"]) {
  test("tools/list rejects a non-string nextCursor of " + cursor, async () => {
    const service = await mount(config("cursor-" + cursor));
    await expect(service.listTools("local")).rejects.toThrow(/nextCursor/);
  });
}

test("RPC errors reject only their own call, tool errors preserve content and format all blocks", async () => {
  const service = await mount(config());
  await expect(service.callTool("local", "rpc-error")).rejects.toThrow(/-32001.*denied/);
  const result = await service.callTool("local", "blocks");
  expect(result.isError).toBe(true);
  expect(result.content[3]).toEqual({ type: "image", mimeType: "image/png", data: "abc" });
  expect(result.text).toBe('oops\nbody\n[resource: file:///demo]\n[image: image/png]\n[audio: audio/wav]\n{"type":"extra","value":1}');
  expect(pids()).toHaveLength(1);
});

test("real slash commands short-circuit the backend on success and error, widget reads connection state lazily", async () => {
  const app = await createVidecyApp({
    cwd: dir, pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  try {
    let calls = 0;
    await app.kernel.mountPlugin({
      name: "test:backend",
      setup(ctx) {
        ctx.registerBackend({
          id: "counter", name: "counter", kind: "local", description: "count runs", available: () => true,
          async run() { calls++; },
        });
      },
    });
    const { id } = app.store.createSession({ cwd: dir, backendId: "counter" });
    async function run(prompt: string, expected: string) {
      const response = await app.fetch(new Request("http://localhost/api/sessions/" + id + "/run", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }),
      }));
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain("plugin:user:slash-commands");
      expect(body).toContain("plugin_short_circuit");
      expect(body).toContain(expected);
      expect(calls).toBe(0);
    }
    const widget = async () => {
      const res = await app.fetch(new Request("http://localhost/api/widgets"));
      return (await res.json()).widgets.find((w: { id: string }) => w.id === "mcp-servers");
    };
    await run("/mcp", "未配置");
    expect(await widget()).toBeUndefined();
    await app.pluginHost.setPluginConfig(name, config());
    await run("/help", "/mcp-call");
    await run("/mcp", "local");
    await run("/mcp unknown", "unknown");
    await run("/mcp-call unknown tool", "unknown");
    await run("/mcp-call local echo {bad", "JSON");
    for (const input of ["[]", "null", "123"]) await run("/mcp-call local echo " + input, "对象");
    expect(await widget()).toMatchObject({ slot: "sidebar", payload: {
      badge: "0/1", kv: [{ label: "local", value: "idle" }], actions: [{ label: "MCP 列表", command: "mcp" }],
    } });
    expect(existsSync(log + ".pids")).toBe(false);
    await run("/mcp local", "Echo text");
    await run("/mcp-call local echo", "{}");
    await run('/mcp-call local echo {"text": "hello world"}', "hello world");
    await run("/mcp-call local blocks", "[MCP Error] oops");
    await run("/mcp-call local rpc-error", "denied");
    expect(frames()[3].params.arguments).toEqual({});
    expect((await widget()).payload).toMatchObject({ badge: "1/1", kv: [{ label: "local", value: "connected" }] });
  } finally {
    await app.close();
  }
});

test("mcp-call preserves JSON whitespace via /run and /commands and rejects raw newlines before spawn", async () => {
  const app = await createVidecyApp({
    cwd: dir, pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  try {
    await app.pluginHost.setPluginConfig(name, config());
    const { id } = app.store.createSession({ cwd: dir, backendId: "local:harness" });
    const post = (path: string, body: object) => app.fetch(new Request("http://localhost/api/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    const run = async (prompt: string) => {
      const response = await post("sessions/" + id + "/run", { prompt });
      expect(response.status).toBe(200);
      const stream = await response.text();
      expect(stream).toContain("plugin_short_circuit");
      return app.store.listMessages(id).at(-1)!;
    };
    const bad = await run('/mcp-call local echo {"text":"a\nb"}');
    expect(bad.content).toContain("Invalid JSON");
    expect(existsSync(log + ".pids")).toBe(false);
    const args = 'local echo {"text":"a   b"}';
    expect(await run("/MCP-CALL\t" + args)).toMatchObject({ backendId: "plugin:user:slash-commands", content: "a   b" });
    const direct = await post("commands/mcp-call", { args });
    expect(await direct.json()).toEqual({ command: "mcp-call", output: "a   b" });
    expect(frames().slice(2).map(f => f.params.arguments)).toEqual([{ text: "a   b" }, { text: "a   b" }]);

    // A different command during the run must not consume the cached prompt.
    // An earlier responder also leaves no cached arguments after the run.
    let during: unknown;
    await app.kernel.mountPlugin({
      name: "test:intercept",
      setup(ctx) {
        ctx.onBeforeRun(async runCtx => {
          const res = await post("commands/mcp-call", { sessionId: id, args: 'local echo {"text":"other"}' });
          during = await res.json();
          runCtx.shortCircuitResponse = "intercepted";
        }, 7);
      },
    });
    expect((await run("/mcp-call " + args)).content).toBe("intercepted");
    expect(during).toEqual({ command: "mcp-call", output: "other" });
    const after = await post("commands/mcp-call", { sessionId: id, args: 'local echo {"text":"a b"}' });
    expect(await after.json()).toEqual({ command: "mcp-call", output: "a b" });
  } finally {
    await app.close();
  }
});

test("empty tool content stays empty in the service and yields a visible session reply", async () => {
  const app = await createVidecyApp({
    cwd: dir, pluginsDir: resolve("plugins"), dbPath: ":memory:", watchPlugins: false,
  });
  try {
    await app.pluginHost.setPluginConfig(name, config());
    const service = app.kernel.getService<McpService>("mcp")!;
    expect(await service.callTool("local", "empty")).toEqual({ content: [], text: "", isError: false });
    const { id } = app.store.createSession({ cwd: dir, backendId: "local:harness" });
    const response = await app.fetch(new Request("http://localhost/api/sessions/" + id + "/run", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "/mcp-call local empty" }),
    }));
    expect(await response.text()).toContain("(empty result)");
    expect(app.store.listMessages(id).at(-1)).toMatchObject({
      role: "assistant", backendId: "plugin:user:slash-commands", content: "(empty result)",
    });
  } finally {
    await app.close();
  }
});

test("timeouts above the signed 32-bit limit still allow handshake and calls", async () => {
  const service = await mount(config("ok", 2_147_483_648));
  expect(service.listServers()[0].timeoutMs).toBe(2_147_483_648);
  expect((await service.callTool("local", "echo", { text: "ok" })).text).toBe("ok");
  expect(await kernel.unmountPlugin(name)).toEqual([]);
  expectGone(pids()[0]);
});

for (const [mode, message] of [
  ["slow-init", /initialize.*timeout/i], ["slow-call", /tools\/call.*timeout/i],
  ["crash", /code 17[\s\S]*crash diagnostic/], ["bad-json", /JSON/i], ["eof", /EOF|code 0/],
  ["blank", /JSON/i], ["empty-frame", /JSON-RPC/], ["mixed-error", /JSON-RPC/],
  ["mixed-object", /JSON-RPC/], ["invalid-error", /JSON-RPC/], ["duplicate-init", /response ID 1/],
  ["bad-code", /JSON-RPC/], ["bad-message", /JSON-RPC/], ["bad-utf8", /utf-8/i],
] as const) {
  test(mode + " rejects all pending requests, reaps the process and allows reconnection", async () => {
    const service = await mount(config(mode, mode.startsWith("slow") ? 120 : 2000));
    const start = performance.now();
    const results = await Promise.allSettled([service.callTool("local", "echo"), service.callTool("local", "echo")]);
    expect(performance.now() - start).toBeLessThan(1000);
    for (const result of results) {
      if (result.status !== "rejected") throw new Error("expected both calls to reject");
      expect(result.reason.message).toMatch(message);
      expect(result.reason.message).not.toContain("discard-me");
      expect(result.reason.message.length).toBeLessThan(8400);
    }
    expect(service.listServers()[0].connected).toBe(false);
    if (mode === "duplicate-init") {
      expect(frames().filter(f => f.method === "notifications/initialized").length).toBeLessThanOrEqual(1);
      expect(frames().some(f => f.method === "tools/call")).toBe(false);
    }
    expect(pids()).toHaveLength(1);
    expectGone(pids()[0]);
    writeFileSync(join(dir, "mode"), "ok");
    expect((await service.callTool("local", "echo")).text).toBe("{}");
    expect(pids()).toHaveLength(2);
  });
}

for (const action of ["unmount", "reload", "dispose"]) {
  test(action + " terminates a stubborn server and detached SIGTERM-resistant child", async () => {
    const service = await mount(config("stubborn-child"));
    await service.listTools("local");
    const child = Number(readFileSync(log + ".child", "utf8"));
    const parent = pids()[0];
    expect(process.kill(parent, 0)).toBe(true);
    expect(process.kill(child, 0)).toBe(true);
    const start = performance.now();
    if (action === "reload") {
      expect((await host.saveAndReloadPlugin(filename, source() + "\n")).status.status).toBe("loaded");
      expect(kernel.getService<McpService>("mcp")!.listServers()[0].connected).toBe(false);
    } else if (action === "unmount") expect(await kernel.unmountPlugin(name)).toEqual([]);
    else await kernel.disposeAll();
    expect(performance.now() - start).toBeLessThan(1000);
    expectGone(parent);
    expectGone(child);
    await expect(service.listTools("local")).rejects.toThrow(/disposed/);
    expect(pids()).toHaveLength(1);
  });
}

for (const mode of ["respawn", "clean-env"]) {
  test(mode + " detached descendants are gone when unmount returns", async () => {
    const service = await mount(config(mode));
    await service.listTools("local");
    const child = Number(readFileSync(log + ".child", "utf8"));
    const tracked = [child];
    try {
      if (mode === "clean-env" && process.platform === "linux") {
        expect(readFileSync(`/proc/${child}/environ`, "utf8")).not.toContain("VIDECY_MCP_CONN_ID=");
      }
      const start = performance.now();
      const errors = await kernel.unmountPlugin(name);
      if (mode === "respawn") tracked.push(Number(readFileSync(log + ".replacement", "utf8")));
      expect(errors).toEqual([]);
      expect(performance.now() - start).toBeLessThan(1000);
      expectGone(pids()[0]);
      for (const pid of tracked) expectGone(pid);
    } catch (failure) {
      // A failed regression must not leave the fixture's detached processes running.
      for (const pid of tracked) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new AggregateError([failure, error]);
        }
      }
      throw failure;
    }
  });
}

test("a server crash during a silent call reaps previously observed detached children with a fresh env", async () => {
  const service = await mount(config("orphan-clean"));
  await expect(service.callTool("local", "echo")).rejects.toThrow(/code 18/);
  const child = Number(readFileSync(log + ".child", "utf8"));
  try {
    expectGone(child);
  } catch (failure) {
    process.kill(child, "SIGKILL");
    throw failure;
  }
  expectGone(pids()[0]);
});

test("a crash reaps detached descendants holding pipes without affecting another server", async () => {
  const local = config().servers.local;
  const service = await mount({ servers: { local, other: local } });
  await service.listTools("local");
  writeFileSync(join(dir, "mode"), "orphan");
  await expect(service.callTool("other", "echo")).rejects.toThrow(/code 18/);
  const markers = readFileSync(log + ".markers", "utf8").trim().split("\n");
  expect(new Set(markers).size).toBe(2);
  expect(markers).not.toContain("must-be-overridden");
  expectGone(pids()[1]);
  expectGone(Number(readFileSync(log + ".child", "utf8")));
  expect(service.listServers().map(s => s.connected)).toEqual([true, false]);
  expect((await service.callTool("local", "echo")).text).toBe("{}");
  expect(pids()).toHaveLength(2);
});

test("unloading during initialize interrupts callers without waiting for the request deadline", async () => {
  const service = await mount(config("slow-init", 10000));
  const pending = Promise.allSettled([service.listTools("local"), service.callTool("local", "echo")]);
  for (let i = 0; i < 100 && !existsSync(log); i++) await Bun.sleep(5);
  expect(frames()[0].method).toBe("initialize");
  expect(await kernel.unmountPlugin(name)).toEqual([]);
  for (const result of await pending) expect(result.status).toBe("rejected");
  expectGone(pids()[0]);
});

test("MCP tools are dynamically bridged to kernel tool bus and unregistered on disconnect or unload", async () => {
  const service = await mount(config());
  expect(kernel.listTools()).toEqual([]);

  await service.listTools("local");
  const bridged = kernel.listTools();
  expect(bridged.map((t) => t.name)).toEqual(["mcp__local__echo"]);
  expect(bridged[0]?.description).toContain("Echo text");

  const res = await kernel.callTool(
    "mcp__local__echo",
    { text: "via-kernel" },
    { sessionId: "s1", cwd: dir, signal: new AbortController().signal },
  );
  expect(res).toEqual({ output: "via-kernel", isError: false });

  // Unmount removes bridged tools
  expect(await kernel.unmountPlugin(name)).toEqual([]);
  expect(kernel.listTools()).toEqual([]);

  // Disconnect / crash also unregisters bridged tools
  const service2 = await mount(config("eof"));
  await service2.listTools("local");
  expect(kernel.listTools().map((t) => t.name)).toEqual(["mcp__local__echo"]);
  const afterCrash = await kernel.callTool(
    "mcp__local__echo",
    { text: "crash" },
    { sessionId: "s1", cwd: dir, signal: new AbortController().signal },
  );
  expect(afterCrash.isError).toBe(true);
  expect(kernel.listTools()).toEqual([]);
});

test("mcpBridgeToolName sanitizes special characters, caps length at 64, and avoids collisions", () => {
  const used = new Set<string>();
  const a = mcpBridgeToolName("my.srv", "read/file", used);
  used.add(a);
  const b = mcpBridgeToolName("my.srv", "read:file", used);
  used.add(b);
  const longName = mcpBridgeToolName("very-long-server-name", "x".repeat(80), used);

  expect(a).toBe("mcp__my_srv__read_file");
  expect(b).not.toBe(a);
  expect(a).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(b).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(longName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
});

test("cross-server sanitized MCP tool name collision uses hash disambiguation instead of dropping tools", async () => {
  const srv = config().servers.local;
  const service = await mount({ servers: { "my.srv": srv, my_srv: srv } });

  await service.listTools("my.srv");
  await service.listTools("my_srv");

  const tools = kernel.listTools();
  expect(tools).toHaveLength(2);
  const names = tools.map((t) => t.name);
  expect(names).toContain("mcp__my_srv__echo");
  const hashed = names.find((n) => n !== "mcp__my_srv__echo")!;
  expect(hashed).toMatch(/^mcp__my_srv__echo_[0-9a-f]{8}$/);

  const res1 = await kernel.callTool(
    "mcp__my_srv__echo",
    { text: "from-first" },
    { sessionId: "s1", cwd: dir, signal: new AbortController().signal },
  );
  const res2 = await kernel.callTool(
    hashed,
    { text: "from-second" },
    { sessionId: "s1", cwd: dir, signal: new AbortController().signal },
  );
  expect(res1).toEqual({ output: "from-first", isError: false });
  expect(res2).toEqual({ output: "from-second", isError: false });
});

test("MCP listTools does not leave zombie tools when connection closes right after response", async () => {
  writeFileSync(
    join(dir, "exit-after-list.ts"),
    String.raw`
      import { createInterface } from "node:readline";
      const send = (frame: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, id } = JSON.parse(line);
        if (method === "initialize") {
          send({ id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } } });
        } else if (method === "tools/list") {
          send({ id, result: { tools: [{ name: "ephemeral", description: "Gone on exit" }] } });
          process.exit(0);
        }
      }
    `,
  );
  const service = await mount({
    servers: {
      flaky: { command: process.execPath, args: ["exit-after-list.ts"], cwd: dir, timeoutMs: 2000 },
    },
  });
  await service.listTools("flaky").catch(() => {});
  // Give process exit cleanup a moment to settle
  await Bun.sleep(50);
  expect(kernel.listTools()).toEqual([]);
});
