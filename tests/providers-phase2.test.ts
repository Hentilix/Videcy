import { test, expect, spyOn } from "bun:test";
import { fixture, completion } from "./phase2-fixture";
const path = "settings/providers/api:sample";
test("provider lifecycle, write-only secrets, transport and catalog", async () => {
  await using f = await fixture();
  const { call, create, secret, run, session } = f;
  const key = crypto.randomUUID();
  const { provider } = await create(undefined, {
    customHeaders: { "X-Token": "Bearer " + secret },
    modelApiKeys: { m: key },
    models: [
      {
        id: "m",
        enabled: true,
        maxOutputTokens: 101,
        capabilities: { tools: false, reasoning: false },
        extraBody: { model: "evil", seed: 42 },
      },
    ],
  });
  expect(JSON.stringify(provider)).not.toContain(key);
  expect(provider.sensitiveHeaderNames).toEqual(["X-Token"]);
  await call("settings/providers", "POST", { id: "api:sample" }, 409);
  await call("settings/providers", "POST", { id: "api:invalid", kind: ["api"] }, 400);
  await call("settings/providers/api:openai", "DELETE", undefined, 400);
  for (const patch of [
    { cloudflare: { accountId: "." } },
    { customHeaders: { Host: "evil" } },
    { models: [{ id: "x", enabled: true, extraBody: { constructor: 1 } }] },
  ])
    await call(path, "PUT", patch, 400);
  const backend = async () => (await call("backends")).backends.find((b: { id: string }) => b.id === "api:sample");
  expect(await backend()).toMatchObject({ available: true, models: ["m"] });
  await call(path, "PUT", { enabled: false });
  expect((await backend()).available).toBe(false);
  await call(path, "PUT", {
    enabled: true,
    useMaxCompletionTokens: true,
    azure: { deployment: "dep", apiVersion: "2024-10-21" },
  });
  await call("settings/chat", "PUT", { streamResponse: false });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(completion("reply"))
    .mockResolvedValueOnce(Response.json({ data: [{ id: "m" }] }))
    .mockResolvedValueOnce(new Response(secret, { status: 401 }));
  try {
    expect(await run(await session())).toContain("reply");
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toEndWith("/openai/deployments/dep/chat/completions?api-version=2024-10-21");
    expect(new Headers(init?.headers).get("api-key") === key).toBe(true);
    expect(new Headers(init?.headers).get("x-token") === "Bearer " + secret).toBe(true);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: "m", max_completion_tokens: 101, seed: 42 });
    expect(body.tools).toBeUndefined();
    expect((await call(path + "/models/fetch", "POST", {})).models).toEqual(["m"]);
    expect((await call(path + "/test", "POST", {})).ok).toBe(false);
    expect(transport.mock.calls.every(([, i]) => i?.redirect === "error")).toBe(true);
  } finally {
    transport.mockRestore();
  }
  await call(path, "DELETE");
  expect(await backend()).toBeUndefined();
});
test("trimmed model keys, header tokens and ACP secrets stay private in upstream 401 errors", async () => {
  await using f = await fixture();
  const bearer = crypto.randomUUID(),
    env = crypto.randomUUID();
  await f.create(undefined, {
    modelApiKeys: { m: "  " + f.secret + "  " },
    customHeaders: { "X-Token": "  Bearer " + bearer + "  " },
  });
  await f.call(
    "settings/providers",
    "POST",
    {
      id: "acp:private",
      kind: "acp",
      command: process.execPath,
      env: { APP_SECRET: "  " + env + "  " },
    },
    201,
  );
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response([f.secret, bearer, env].join("|"), { status: 401 }),
  );
  try {
    const result = await f.call(path + "/test", "POST", {});
    expect(result.ok).toBe(false);
    expect(result.error).toBe("HTTP 401: [REDACTED]|[REDACTED]|[REDACTED]");
    expect(new Headers(transport.mock.calls[0][1]?.headers).get("Authorization") === "Bearer " + f.secret).toBe(true);
  } finally {
    transport.mockRestore();
  }
});
test("native Messages SSE and JSON redact split credentials and report cache writes", async () => {
  await using f = await fixture();
  await f.create(undefined, { format: "anthropic", apiKey: f.secret });
  const chunks = [
    { type: "message_start", message: { usage: { input_tokens: 7, cache_creation_input_tokens: 9 } } },
    ...["hi " + f.secret.slice(0, 12), f.secret.slice(12)].map((text) => ({
      type: "content_block_delta",
      delta: { type: "text_delta", text },
    })),
    { type: "message_delta", usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      new Response(
        chunks
          .map((c) => "data: " + JSON.stringify(c) + "\n\n")
          .join('data:\n\ndata: ping\n\ndata: {"type":"ping"}\n\n'),
      ),
    )
    .mockResolvedValueOnce(Response.json({ content: [{ type: "text", text: "second" }] }));
  try {
    const id = await f.session();
    const sse = await f.run(id);
    expect(sse).not.toContain('"type":"error"');
    expect(sse).toContain('"type":"done"');
    expect(sse).toContain("[REDACTED]");
    expect(sse).toContain('"cacheWriteTokens":9');
    expect(transport.mock.calls[0][0]).toBe("https://example.invalid/v1/messages");
    await f.call("settings/chat", "PUT", { streamResponse: false });
    expect(await f.run(id)).toContain("second");
  } finally {
    transport.mockRestore();
  }
});
test("managed ACP handshake, environment, reuse and provider disposal", async () => {
  await using f = await fixture();
  const { call, run, session, secret } = f;
  const script = f.options.cwd + "/agent.ts";
  await Bun.write(
    script,
    `
 import {createInterface} from "node:readline";
 const send=x=>console.log(JSON.stringify(x));
 for await(const line of createInterface({input:process.stdin})){
 const {method,id,params}=JSON.parse(line);
 if(method==="session/prompt")send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:process.pid+"-"+Boolean(process.env.MY_SECRET)}}}});
 send({id,result:{protocolVersion:1,sessionId:"s",stopReason:"end_turn"}});
 }`,
  );
  await call("settings/secrets/MY_SECRET", "PUT", { value: secret });
  const acp = "settings/providers/acp:test";
  await call(
    "settings/providers",
    "POST",
    { kind: "acp", command: process.execPath, args: [script], id: "acp:test" },
    201,
  );
  expect(await call(acp + "/test", "POST", {})).toMatchObject({ ok: true, protocolVersion: 1 });
  const id = await session("acp:test");
  await run(id);
  const last = () => f.app.store.listMessages(id).at(-1)!.content;
  const first = last();
  expect(first).toMatch(/^\d+-false$/);
  await run(id);
  expect(last()).toBe(first);
  await call(acp, "PUT", { secretKeys: ["MY_SECRET"] });
  await run(id);
  expect(last()).toEndWith("-true");
  expect(() => process.kill(Number(first.split("-")[0]), 0)).toThrow();
  await call(acp, "DELETE");
});
test("native SSE tool JSON deltas and refresh before second Messages POST", async () => {
  await using f = await fixture();
  await f.create(undefined, { format: "anthropic", customHeaders: { "X-Auth": "Bearer " + f.secret } });
  const seen: unknown[] = [];
  await f.app.kernel.mountPlugin({
    name: "echo",
    setup(ctx) {
      ctx.registerTool({
        name: "echo",
        description: "echo",
        parameters: { type: "object" },
        execute(input) {
          seen.push(input);
          return "echo " + f.secret;
        },
      });
    },
  });
  const sse = (frames: object[]) =>
    new Response([...frames, { type: "message_stop" }].map((o) => "data: " + JSON.stringify(o) + "\n\n").join(""));
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      sse([
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", name: "echo", id: "call", input: {} },
        },
        ...['{"a":', "42}"].map((partial_json) => ({
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json },
        })),
      ]),
    )
    .mockResolvedValueOnce(
      sse([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "finished" } }]),
    );
  try {
    expect(await f.run(await f.session())).toContain("finished");
    expect(seen).toEqual([{ a: 42 }]);
    const wire = String(transport.mock.calls[1][1]?.body);
    expect(wire.includes(f.secret)).toBe(false);
    expect(JSON.parse(wire).messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "call",
      content: "echo [REDACTED]",
    });
  } finally {
    transport.mockRestore();
  }
});
test("anonymous Ollama tags, Cloudflare route and shutdown abort", async () => {
  await using f = await fixture();
  await f.create();
  const { call } = f;
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("", { status: 404 }))
    .mockResolvedValueOnce(Response.json({ models: [{ name: "llama" }] }))
    .mockResolvedValueOnce(Response.json({ data: [] }));
  try {
    expect((await call(path + "/models/fetch", "POST", {})).models).toEqual(["llama"]);
    expect(transport.mock.calls[1][0]).toBe("https://example.invalid/api/tags");
    expect(new Headers(transport.mock.calls[1][1]?.headers).has("Authorization")).toBe(false);
    await call(path, "PUT", { cloudflare: { accountId: "account", gatewayId: "test", providerSlug: "openai" } });
    expect((await call(path + "/test", "POST", {})).ok).toBe(true);
    expect(transport.mock.calls[2][0]).toBe("https://gateway.ai.cloudflare.com/v1/account/test/openai/models");
    const signals: AbortSignal[] = [];
    transport.mockImplementation(
      (async (_, init) =>
        new Promise((_, reject) => {
          const signal = init!.signal!;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason));
        })) as typeof fetch,
    );
    const pending = ["test", "models/fetch"].map((p) => call(path + "/" + p, "POST", {}, 503));
    await Bun.sleep(15);
    await f.app.close();
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
    await Promise.all(pending);
    await call(path + "/test", "POST", {}, 503);
  } finally {
    transport.mockRestore();
  }
});
test("short settings secrets do not rewrite provider structural field names or leak into backend metadata", async () => {
  await using f = await fixture();
  await f.create(undefined, {
    apiKey: f.secret,
    description: "text " + f.secret,
    models: [{ id: "x", enabled: true }],
  });
  await f.call("settings/secrets/SHORT", "PUT", { value: "m" });
  const p = (await f.call("settings")).providers.at(-1);
  expect(p.models).toEqual([{ id: "x", enabled: true }]);
  expect(p.name).toBeDefined();
  await f.call("backends");
});
test("idle ACP TTL, LRU limit and ephemeral Codex operate on real processes", async () => {
  const { createAcpBackend } = await import("../src/backends/acp-backend");
  await using f = await fixture();
  const script = f.options.cwd + "/pool.ts";
  await Bun.write(
    script,
    `
 import {createInterface} from "node:readline";
 for await(const line of createInterface({input:process.stdin})){
 const {id,method,params}=JSON.parse(line);
 if(method==="session/new")await Bun.write("state.json",JSON.stringify({pid:process.pid,meta:params._meta,flag:process.argv.includes("--ephemeral")}));
 console.log(JSON.stringify({id,result:{protocolVersion:1,sessionId:"s",stopReason:"end_turn"}}));
 }`,
  );
  const policy = {
    acpIdleSleepEnabled: false,
    acpIdleTimeoutMinutes: 0.002,
    acpMaxIdleSessions: 2,
    codexEphemeralChats: false,
    codexEphemeralScheduled: false,
  };
  const b = createAcpBackend({
    id: "acp:codex",
    name: "test",
    description: "",
    command: process.execPath,
    args: [script],
    resolvePoolPolicy: () => policy,
  });
  const run = async (sessionId: string, scheduled = false) => {
    await b.run(
      {
        sessionId,
        scheduled,
        backendId: b.id,
        cwd: f.options.cwd,
        history: [],
        systemPrompt: "",
        prompt: "test",
        signal: new AbortController().signal,
      },
      () => {},
    );
    return await Bun.file(f.options.cwd + "/state.json").json();
  };
  const dead = async (pid: number) => {
    for (let n = 0; n < 60; n++) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        return;
      }
      await Bun.sleep(10);
    }
    throw Error("idle agent still alive");
  };
  try {
    const a = await run("a"),
      second = await run("b");
    expect(a.meta).toBeUndefined();
    expect(a.flag).toBe(false);
    await Bun.sleep(180);
    expect((await run("a")).pid).toBe(a.pid);
    expect((await run("b")).pid).toBe(second.pid);
    policy.acpMaxIdleSessions = 1;
    await run("b");
    await dead(a.pid);
    policy.acpIdleSleepEnabled = true;
    await run("b");
    await dead(second.pid);
    policy.codexEphemeralChats = true;
    const ephemeral = await run("c");
    expect(ephemeral).toMatchObject({ meta: { ephemeral: true }, flag: true });
    await dead(ephemeral.pid);
    expect((await run("scheduled", true)).flag).toBe(false);
    policy.codexEphemeralScheduled = true;
    policy.codexEphemeralChats = false;
    expect(await run("scheduled-new", true)).toMatchObject({ meta: { ephemeral: true }, flag: true });
    expect((await run("normal")).flag).toBe(false);
    for (const v of [0, 1441]) await f.call("settings/chat", "PUT", { acpIdleTimeoutMinutes: v }, 400);
  } finally {
    b.dispose();
  }
});

for (const endpoint of [path + "/test", path + "/models/fetch", "settings/tool-model/test"]) {
  test("close waits for aborted transport cleanup on " + endpoint, async () => {
    await using f = await fixture();
    await f.create();
    await f.call("settings/models", "PUT", { toolModel: "api:sample::m" });
    const started = Promise.withResolvers<void>();
    let cleaned = false;
    const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init): Promise<Response> => {
      const signal = init!.signal!;
      started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await Bun.sleep(80);
      cleaned = true;
      throw signal.reason;
    }) as typeof fetch);
    try {
      const pending = f.call(endpoint, "POST", {}, 503);
      await started.promise;
      await f.app.close();
      const drained = cleaned;
      await pending;
      expect(drained).toBe(true);
      await f.call(endpoint, "POST", {}, 503);
      expect(transport.mock.calls).toHaveLength(1);
    } finally {
      transport.mockRestore();
    }
  });
}

test("close waits for a stalled ACP handshake to be reaped", async () => {
  await using f = await fixture();
  const script = f.options.cwd + "/hang.ts";
  const pid = Bun.file(f.options.cwd + "/pid");
  await Bun.write(
    script,
    'import {renameSync} from "node:fs";process.on("SIGTERM",()=>{});await Bun.write("pid.tmp",String(process.pid));renameSync("pid.tmp","pid");setInterval(()=>{},1000);',
  );
  await f.call(
    "settings/providers",
    "POST",
    { id: "acp:hang", kind: "acp", command: process.execPath, args: [script] },
    201,
  );
  const pending = f.call("settings/providers/acp:hang/test", "POST", {}, 503);
  for (let i = 0; i < 100 && !(await pid.exists()); i++) await Bun.sleep(10);
  const child = Number(await pid.text());
  expect(child).toBeGreaterThan(0);
  expect(process.kill(child, 0)).toBe(true);
  await f.app.close();
  expect(() => process.kill(child, 0)).toThrow();
  await pending;
});

test("close reaps a warm ACP process before resolving", async () => {
  await using f = await fixture();
  const script = f.options.cwd + "/warm.ts";
  await Bun.write(
    script,
    `
    import {createInterface} from "node:readline";
    for await(const line of createInterface({input:process.stdin})){
      const {id,method}=JSON.parse(line);
      if(method==="session/prompt")await Bun.write("pid",String(process.pid));
      console.log(JSON.stringify({id,result:{protocolVersion:1,sessionId:"warm",stopReason:"end_turn"}}));
    }`,
  );
  await f.call(
    "settings/providers",
    "POST",
    { kind: "acp", id: "acp:warm", command: process.execPath, args: [script] },
    201,
  );
  await f.run(await f.session("acp:warm"));
  const pid = Number(await Bun.file(f.options.cwd + "/pid").text());
  expect(process.kill(pid, 0)).toBe(true);
  await f.app.close();
  expect(() => process.kill(pid, 0)).toThrow();
});
test("Anthropic error cancels an open upstream body without losing its error", async () => {
  await using f = await fixture();
  await f.create(undefined, { format: "anthropic" });
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"error","error":{"message":"upstream failed"}}\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(stream));
  try {
    expect(await f.run(await f.session())).toContain("upstream failed");
    expect(cancelled).toBe(true);
  } finally {
    transport.mockRestore();
  }
});
