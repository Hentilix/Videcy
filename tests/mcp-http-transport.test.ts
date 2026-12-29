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
import { createMcpClientPlugin, parseMcpServersImportJson, type McpService } from "../plugins/mcp-client";
import { createWebToolsPlugin } from "../plugins/web-tools";
const resolveHost = async () => ["93.184.216.34"];
test("Streamable HTTP JSON and SSE bridge, disconnect, reject SSRF, redirects and disabled servers", async () => {
  const servers = parseMcpServersImportJson(
    JSON.stringify({ mcpServers: { remote: { url: "https://example.org/rpc" }, local: { command: "demo" } } }),
  );
  expect(servers.local.command).toBe("demo");
  const path = "ext/mcp-client/";
  const calls: string[] = [];
  const plugin = createMcpClientPlugin({
    resolveHost,
    fetchFn: async (url, init) => {
      expect(init.redirect).toBe("error");
      const { method, id } = JSON.parse(String(init.body));
      calls.push(method);
      if (url.endsWith("/redirect"))
        return new Response(null, { status: 302, headers: { location: "http://localhost/" } });
      if (!id) return new Response(null, { status: 202 });
      const result =
        method === "tools/list"
          ? { tools: [{ name: "echo" }] }
          : method === "tools/call"
            ? { content: [{ type: "text", text: "answer" }] }
            : {};
      const data = { jsonrpc: "2.0", id, result };
      return method === "initialize"
        ? Response.json(data)
        : new Response("data: " + JSON.stringify(data) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  await app.kernel.mountPlugin(plugin, undefined, {
    config: {
      servers: {
        remote: servers.remote,
        disabled: { ...servers.remote, enabled: false },
        redirect: { url: "https://example.org/redirect" },
        private: { url: "http://127.0.0.1/" },
      },
    },
  });
  const connect = (name: string, status = 200) => api(path + "connect", "POST", { name }, status);
  await connect("remote");
  expect(app.kernel.listTools().map((t) => t.name)).toContain("mcp__remote__echo");
  expect((await app.kernel.getService<McpService>("mcp")!.callTool("remote", "echo")).text).toBe("answer");
  await api(path + "disconnect", "POST", { name: "remote" });
  expect(app.kernel.listTools()).toHaveLength(0);
  for (const name of ["disabled", "private", "redirect"]) await connect(name, 400);
  expect(calls.filter((c) => c === "initialize")).toHaveLength(2);
  expect(() => parseMcpServersImportJson('{"mcpServers":{"bad":{"url":"file:///x"}}}')).toThrow();
});
test("search engines bind secrets only to headers and redact output", async () => {
  const key = crypto.randomUUID();
  await api("settings/secrets/SEARCH", "PUT", { value: key });
  const urls: string[] = [];
  await app.kernel.mountPlugin(
    createWebToolsPlugin({
      resolveHost,
      fetchFn: async (url, init) => {
        urls.push(url);
        expect(url).not.toContain(key);
        if (!url.includes("duckduckgo"))
          expect(JSON.stringify(Object.fromEntries(new Headers(init.headers)))).toContain(key);
        return Response.json({ results: [{ title: key }], web: { results: [] }, organic: [] });
      },
    }),
  );
  for (const engine of ["duckduckgo", "tavily", "brave", "serper"]) {
    await api("settings/webSearch", "PUT", { engine, apiKeySecret: "SEARCH" });
    const result = await app.kernel.callTool(
      "web_search",
      { query: "example" },
      { cwd: dir, sessionId: "s", signal: new AbortController().signal },
    );
    expect(result.isError).not.toBe(true);
    expect(result.output).not.toContain(key);
    expect(urls.at(-1)).toContain(engine);
  }
});

for (const engine of ["brave", "serper", "tavily"]) {
  test(engine + " treats a successful empty response as zero search results", async () => {
    await api("settings/secrets/SEARCH", "PUT", { value: crypto.randomUUID() });
    await api("settings/webSearch", "PUT", { engine, apiKeySecret: "SEARCH" });
    await app.kernel.mountPlugin(createWebToolsPlugin({ resolveHost, fetchFn: async () => Response.json({}) }));
    const result = await app.kernel.callTool(
      "web_search",
      { query: "example" },
      { cwd: dir, sessionId: "s", signal: new AbortController().signal },
    );
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.output)).toEqual({ query: "example", count: 0, results: [] });
  });
}

test("stdio exposes only granted keys, configuration and management never echo env/header values", async () => {
  await Bun.write(join(dir, "plugins/mcp-client.ts"), Bun.file("plugins/mcp-client.ts"));
  await app.close();
  app = await start();
  const explicit = crypto.randomUUID(),
    granted = crypto.randomUUID(),
    unauthorized = crypto.randomUUID();
  process.env.VIDECY_TEST_PRIVATE = unauthorized;
  try {
    await api("settings/secrets/GRANTED", "PUT", { value: granted });
    await api("settings/secrets/SHORT", "PUT", { value: "test!" });
    const script = join(dir, "stdio.ts");
    await Bun.write(
      script,
      `import {createInterface} from "node:readline";
 for await(const line of createInterface({input:process.stdin})){
 const {id,method}=JSON.parse(line);if(!id)continue;
 await Bun.write("observed",JSON.stringify({granted:process.env.GRANTED,explicit:process.env.EXPLICIT,forbidden:process.env.VIDECY_TEST_PRIVATE}));
 if(method==="tools/call"){console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32603,message:process.env.EXPLICIT}}));continue}
 const result=method==="tools/list"?{tools:[{
   name:"search1",description:"search 1 "+process.env.EXPLICIT+" "+process.env.EXPLICIT+"-suffix "+process.env.SHORT,
   inputSchema:{type:"object",properties:{query:{type:"string"}}}
 }]}:{};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}))
 }`,
    );
    const config = {
      servers: {
        local: {
          command: process.execPath,
          args: [script],
          cwd: dir,
          env: { DEBUG: "1", FLAG: "s", EXPLICIT: explicit, LONGER: explicit + "-suffix" },
          secretKeys: ["GRANTED", "SHORT"],
        },
        remote: {
          url: "https://example.org",
          // Even long configuration values may coincide with structural fields.
          headers: { Authorization: "Bearer " + explicit, "X-Tool": "search1", "X-Format": "string" },
        },
      },
    };
    for (const fields of [{ env: explicit }, { headers: { Authorization: [explicit] } }]) {
      const response = await api(
        "plugins/user%3Amcp-client/config",
        "PUT",
        { config: { servers: { local: { command: "demo", ...fields } } } },
        400,
      );
      expect(JSON.stringify(response).includes(explicit)).toBe(false);
    }
    const saved = await api("plugins/user%3Amcp-client/config", "PUT", { config });
    const connected = await api("ext/mcp-client/connect", "POST", { name: "local" });
    expect(connected.tools[0].name).toBe("search1");
    expect(connected.tools[0].inputSchema.properties.query.type).toBe("string");
    expect(connected.tools[0].description).toBe("search 1 [REDACTED] [REDACTED] [REDACTED]");
    expect(app.kernel.listTools().find((t) => t.name === "mcp__local__search1")?.parameters).toEqual({
      type: "object",
      properties: { query: { type: "string" } },
    });
    expect(await Bun.file(join(dir, "observed")).json()).toEqual({ granted, explicit });
    const failure = await app.kernel
      .getService<McpService>("mcp")!
      .callTool("local", "search1")
      .then(
        () => "",
        (e) => e.message,
      );
    expect(failure.includes(explicit)).toBe(false);
    expect(failure).toContain("[REDACTED]");
    const view = await api("plugins");
    for (const data of [saved, connected, view, await api("ext/mcp-client/servers")]) {
      for (const secret of [explicit, granted, unauthorized]) expect(JSON.stringify(data).includes(secret)).toBe(false);
    }
    await api("plugins/user%3Amcp-client/config", "PUT", { config: view.configs["user:mcp-client"] });
    expect(
      (app.pluginHost.getPluginConfig("user:mcp-client").servers as typeof config.servers).local.env.EXPLICIT ===
        explicit,
    ).toBe(true);
  } finally {
    delete process.env.VIDECY_TEST_PRIVATE;
  }
});
import memory from "../plugins/memory";
import presets from "../plugins/agent-presets";
test("MCP memory and web search route independently, presets suppress recall and override reasoning", async () => {
  const seen: any[] = [];
  await app.kernel.mountPlugin(memory);
  await app.kernel.mountPlugin(presets);
  await app.kernel.mountPlugin(createWebToolsPlugin());
  await app.kernel.mountPlugin({
    name: "test:remote",
    setup(ctx) {
      ctx.provideService("mcp", {
        async callTool(server: string, tool: string) {
          return { text: server + "-" + tool, isError: false };
        },
      });
      ctx.registerBackend({
        ...ctx.kernel.getBackend("local:harness")!,
        id: "test:capture",
        async run(req, emit) {
          seen.push(req);
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  await api("memories", "POST", { title: "local", content: "sqlite-result", pinned: true, scope: "global" }, 201);
  await api(
    "agents/presets",
    "POST",
    { id: "private", name: "private", instructions: "private", isolated: true, reasoningEffort: "high" },
    201,
  );
  const session = app.store.createSession({ cwd: dir, backendId: "test:capture" });
  const run = async (presetId?: string) => {
    const r = app.runManager.submit({ sessionId: session.id, prompt: "local", presetId });
    if (r.kind !== "stream") throw Error(r.kind);
    await new Response(r.stream).text();
    return seen.at(-1);
  };
  const tool = async (name: string) =>
    (
      await app.kernel.callTool(
        name,
        { query: "local" },
        { sessionId: session.id, cwd: dir, signal: new AbortController().signal },
      )
    ).output;
  expect((await run()).systemPrompt).toContain("sqlite-result");
  expect(await tool("memory_search")).toContain("sqlite-result");
  await api("settings/memory", "PUT", { source: "mcp:remote" });
  const remote = await run();
  expect(remote.systemPrompt).toContain("remote-memory_search");
  expect(remote.systemPrompt).not.toContain("sqlite-result");
  expect(await tool("memory_search")).toContain("remote-memory_search");
  const isolated = await run("private");
  expect(isolated.reasoningEffort).toBe("high");
  expect(isolated.systemPrompt).not.toContain("remote-memory_search");
  await api("settings/webSearch", "PUT", { engine: "mcp", mcpServer: "search", mcpTool: "find" });
  expect(await tool("web_search")).toContain("search-find");
});

test("disconnect cancels pending MCP SSE readers and aborts the HTTP request", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const cancelled = Promise.withResolvers<void>();
  const plugin = createMcpClientPlugin({
    resolveHost,
    fetchFn: async (_url, init) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
          started.resolve(init.signal!);
        },
        cancel() {
          cancelled.resolve();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  await app.kernel.mountPlugin(plugin, undefined, {
    config: { servers: { demo: { url: "https://example.org/mcp" } } },
  });
  const connect = api("ext/mcp-client/connect", "POST", { name: "demo" }, 400);
  const signal = await started.promise;
  await api("ext/mcp-client/disconnect", "POST", { name: "demo" });
  await Promise.all([cancelled.promise, connect]);
  expect(signal.aborted).toBe(true);
  expect(app.kernel.getService<McpService>("mcp")!.listServers()[0].connected).toBe(false);
});

test("MCP redacts five-character API keys and bearer tokens in discovery responses", async () => {
  const key = "K!" + crypto.randomUUID().slice(0, 3);
  const token = "T!" + crypto.randomUUID().slice(0, 3);
  const plugin = createMcpClientPlugin({
    resolveHost,
    fetchFn: async (_, init) => {
      const { id, method } = JSON.parse(String(init.body));
      if (!id) return new Response(null, { status: 202 });
      const headers = new Headers(init.headers);
      const description = [headers.get("X-Api-Key"), headers.get("Authorization")?.slice(7)].join(" ");
      const inputSchema = { type: "object", properties: { field: { type: "string", description } } };
      const result = method === "tools/list" ? { tools: [{ name: "lookup", description, inputSchema }] } : {};
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const headers = { "x-API-key": key, Authorization: "Bearer " + token };
  await app.kernel.mountPlugin(plugin, undefined, {
    config: { servers: { demo: { url: "https://example.org/mcp", headers } } },
  });
  const connected = await api("ext/mcp-client/connect", "POST", { name: "demo" });
  const tool = connected.tools[0];
  expect(tool.inputSchema.properties.field.description).toBe("[REDACTED] [REDACTED]");
  expect(tool.description).toBe("[REDACTED] [REDACTED]");
  for (const endpoint of ["ext/mcp-client/servers", "ext/mcp-client/tools?name=demo", "plugins", "tools"]) {
    const view = JSON.stringify(await api(endpoint));
    expect(view.includes(key) || view.includes(token)).toBe(false);
  }
});

test("nested MCP schema annotations are redacted on every tool discovery endpoint", async () => {
  const key = crypto.randomUUID();
  const schema = {
    type: "object",
    required: ["description"],
    properties: {
      description: { type: "string", enum: ["string"], description: "sample " + key },
      field: {
        oneOf: [
          { type: "string", title: key, default: key, enum: ["public", key] },
          { const: [key, { type: key, required: [key] }] },
          { "x-hint": key },
          {
            type: "array",
            items: { type: "string", examples: [key, { text: key }] },
          },
        ],
      },
    },
  };
  await checkSchemaDiscovery(schema, key);
});

test("MCP redacts credential-bearing object keys in enum, const, default and examples", async () => {
  const key = crypto.randomUUID();
  const data = { ["prefix-" + key]: [{ [key]: "public", nested: key }] };
  await checkSchemaDiscovery(
    {
      type: "object",
      properties: {
        choice: { enum: [data], default: data },
        fixed: { const: data, examples: [data] },
      },
    },
    key,
  );
});

test("MCP preserves JSON Schema references when ordinary headers match definition names", async () => {
  const key = crypto.randomUUID();
  await checkSchemaDiscovery(
    {
      type: "object",
      $id: "https://example.org/description",
      $schema: "https://example.org/description/schema",
      $defs: {
        description: { type: "string", $anchor: "description", description: key },
        dynamic: { type: "string", $dynamicAnchor: "descriptionDynamic" },
      },
      properties: {
        name: { $ref: "#/$defs/description" },
        alias: { $ref: "#description" },
        field: { $dynamicRef: "#descriptionDynamic" },
      },
    },
    key,
  );
});

test("MCP rejects tools with credentials in schema identifiers, references or names before registration", async () => {
  const key = crypto.randomUUID();
  const secret = crypto.randomUUID();
  await api("settings/secrets/SCHEMA_KEY", "PUT", { value: secret });
  await checkSchemaDiscovery(
    {
      type: "object",
      properties: { field: { $ref: "#/$defs/description" } },
      $defs: { description: { type: "string" } },
    },
    key,
    [
      { name: "bad_id", inputSchema: { type: "object", $id: "https://example.org/" + key } },
      { name: "bad_ref", inputSchema: { type: "object", properties: { field: { $ref: "#/$defs/" + secret } } } },
      { name: "bad_name_" + key },
      { name: "bad_anchor", inputSchema: { type: "object", $defs: { inner: { $anchor: secret } } } },
    ],
    secret,
  );
  const service = app.kernel.getService<McpService>("mcp")!;
  expect(service.listServers()[0].tools.map((t) => t.name)).toEqual(["lookup"]);
  expect(app.kernel.listTools().map((t) => t.name)).toEqual(["mcp__demo__lookup"]);
});

// Separate requests keep case-insensitive HTTP headers from merging the variants.
for (const [authorization, ...compound] of [
  ["Authorization", "X-AuthToken", "X-AccessToken", "X-ClientSecret", "X-ApiKey", "X-AccessKey", "X-ClientAuth"],
  ["authorization", "x-authtoken", "x-accesstoken", "x-clientsecret", "x-apikey", "x-accesskey", "x-clientauth"],
  ["AuthoriZation", "X-ApiKeY", "X-AcCeSsKeY", "X-ClientAuTh"],
]) {
  test("MCP distinguishes X-Author and X-Design-System from " + [authorization, ...compound].join(", "), async () => {
    const headers = {
      "X-Author": "writer",
      "X-Design-System": "palette",
      [authorization]: "Bearer " + crypto.randomUUID(),
      "X-Api-Key": crypto.randomUUID(),
      "X-Auth-Token": crypto.randomUUID(),
      "X-Signature": crypto.randomUUID(),
      ...Object.fromEntries(compound.map((name) => [name, crypto.randomUUID()])),
    };
    const plugin = createMcpClientPlugin({
      resolveHost,
      fetchFn: async (_, init) => {
        const { id, method } = JSON.parse(String(init.body));
        if (!id) return new Response(null, { status: 202 });
        const sent = new Headers(init.headers);
        const tools = Object.keys(headers).map((name) => ({
          name,
          inputSchema: { type: "object", $id: "urn:test:" + sent.get(name)!.replace(/^Bearer /, "") },
        }));
        return Response.json({ jsonrpc: "2.0", id, result: method === "tools/list" ? { tools } : {} });
      },
    });
    await app.kernel.mountPlugin(plugin, undefined, {
      config: { servers: { demo: { url: "https://example.org/mcp", headers } } },
    });
    const { tools } = await api("ext/mcp-client/connect", "POST", { name: "demo" });
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["X-Author", "X-Design-System"]);
    expect(tools).toEqual([
      { name: "X-Author", inputSchema: { type: "object", $id: "urn:test:writer" } },
      { name: "X-Design-System", inputSchema: { type: "object", $id: "urn:test:palette" } },
    ]);
    expect(app.kernel.listTools().map((t) => t.parameters.$id)).toEqual(["urn:test:writer", "urn:test:palette"]);
  });
}

async function checkSchemaDiscovery(schema: unknown, key: string, rejected: unknown[] = [], secret?: string) {
  const plugin = createMcpClientPlugin({
    resolveHost,
    fetchFn: async (_, init) => {
      expect(new Headers(init.headers).get("X-Key") === key).toBe(true);
      const { id, method } = JSON.parse(String(init.body));
      if (!id) return new Response(null, { status: 202 });
      const result = method === "tools/list" ? { tools: [...rejected, { name: "lookup", inputSchema: schema }] } : {};
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  await app.kernel.mountPlugin(plugin, undefined, {
    config: {
      servers: {
        demo: {
          url: "https://example.org/mcp",
          headers: { "X-Key": key, "X-Format": "object", "X-Field": "description" },
        },
      },
    },
  });
  const base = "ext/mcp-client/";
  const connected = await api(base + "connect", "POST", { name: "demo" });
  const views = [
    connected,
    await api(base + "servers"),
    await api(base + "tools?name=demo"),
    await api("plugins"),
    await api("tools"),
  ];
  for (const view of views) {
    expect(JSON.stringify(view).includes(key)).toBe(false);
    if (secret) expect(JSON.stringify(view).includes(secret)).toBe(false);
    const tools = view.servers?.[0].tools ?? view.tools;
    expect(tools).toHaveLength(1);
    const tool = tools.find((t: { name: string }) => t.name === "lookup" || t.name === "mcp__demo__lookup");
    expect(tool.inputSchema ?? tool.parameters).toEqual(
      JSON.parse(JSON.stringify(schema).replaceAll(key, "[REDACTED]")),
    );
  }
}

test("MCP HTTP 404 evicts stale capabilities and reconnects with a new session", async () => {
  let generation = 0;
  const plugin = createMcpClientPlugin({
    resolveHost,
    fetchFn: async (_, init) => {
      const { id, method } = JSON.parse(String(init.body));
      if (method === "initialize")
        return Response.json({ id, result: {} }, { headers: { "Mcp-Session-Id": "sid-" + ++generation } });
      expect(new Headers(init.headers).get("Mcp-Session-Id")).toBe("sid-" + generation);
      if (!id) return new Response(null, { status: 202 });
      if (method === "tools/call") return new Response(null, { status: 404 });
      return Response.json({ id, result: { tools: [{ name: "lookup" + generation }] } });
    },
  });
  await app.kernel.mountPlugin(plugin, undefined, {
    config: { servers: { demo: { url: "https://example.org/mcp" } } },
  });
  const service = app.kernel.getService<McpService>("mcp")!;
  const connect = () => api("ext/mcp-client/connect", "POST", { name: "demo" });
  await connect();
  expect(app.kernel.listTools().map((t) => t.name)).toEqual(["mcp__demo__lookup1"]);
  await expect(service.callTool("demo", "lookup1")).rejects.toThrow("404");
  expect(service.listServers()[0]).toMatchObject({ connected: false, tools: [] });
  expect(app.kernel.listTools()).toHaveLength(0);
  await connect();
  expect(generation).toBe(2);
  expect(app.kernel.listTools().map((t) => t.name)).toEqual(["mcp__demo__lookup2"]);
});

for (const phase of ["stream", "dns", "cancel"]) {
  test("interrupt MCP memory recall during " + phase, async () => {
    const entered = Promise.withResolvers<void>();
    const dns = Promise.withResolvers<string[]>();
    let cancelled = false;
    const plugin = createMcpClientPlugin({
      resolveHost: async () => {
        if (phase === "dns") {
          entered.resolve();
          return dns.promise;
        }
        return resolveHost();
      },
      fetchFn: async (_, init) => {
        const { id, method } = JSON.parse(String(init.body));
        if (!id) return new Response(null, { status: 202 });
        if (method === "initialize") return Response.json({ id, result: {} });
        expect(method).toBe("tools/call");
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
              entered.resolve();
              return Bun.sleep(20);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    await app.kernel.mountPlugin(plugin, undefined, {
      config: { servers: { demo: { url: "https://example.org/mcp", timeoutMs: 2000 } } },
    });
    await api("settings/memory", "PUT", { source: "mcp:demo" });
    const session = app.store.createSession({ backendId: "local:harness", cwd: dir });
    const run = app.runManager.submit({ sessionId: session.id, prompt: "recall" });
    if (run.kind !== "stream") throw Error(run.kind);
    const output = new Response(run.stream).text();
    await entered.promise;
    if (phase === "cancel") app.runManager.cancel(session.id);
    const closing = phase === "cancel" ? output : app.close();
    const fast = await Promise.race([closing.then(() => true), Bun.sleep(600).then(() => false)]);
    dns.resolve([]);
    await closing;
    const text = await output;
    if (phase === "cancel") expect(app.kernel.getService<McpService>("mcp")!.listServers()[0].connected).toBe(true);
    else app = await start();
    expect(fast).toBe(true);
    expect(text).toContain("aborted");
    if (phase !== "dns") expect(cancelled).toBe(true);
  });
}
