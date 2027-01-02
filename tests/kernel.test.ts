import { describe, expect, spyOn, test } from "bun:test";
import { VidecyKernel } from "../src/core/kernel";
import { createOpenAiCompatBackend } from "../src/backends/api-openai";
import type { PluginStatus, UnifiedEvent, VidecyPlugin } from "../src/core/types";

describe("VidecyKernel (Microkernel & Disposable Scope)", () => {
  test("mounts plugin, executes middleware hooks in priority order, and disposes cleanly in LIFO order", async () => {
    const kernel = new VidecyKernel();
    const trace: string[] = [];

    const plugin: VidecyPlugin = {
      name: "test:lifecycle",
      setup(ctx) {
        ctx.effect(() => {
          trace.push("effect1:init");
          return () => {
            trace.push("effect1:dispose");
          };
        });
        ctx.effect(() => {
          trace.push("effect2:init");
          return () => {
            trace.push("effect2:dispose");
          };
        });
        ctx.registerCommand({
          name: "/ping",
          description: "Ping",
          run: () => "pong",
        });
        ctx.onBeforeRun((runCtx) => {
          trace.push("hook:p20");
          runCtx.request.systemPrompt += " [p20]";
        }, 20);
        ctx.onBeforeRun((runCtx) => {
          trace.push("hook:p10");
          runCtx.request.systemPrompt += "[p10]";
        }, 10);
        ctx.registerBackend({
          id: "mock:echo",
          name: "Mock Echo",
          kind: "local",
          description: "Echo",
          available: () => true,
          async run(req, emit) {
            emit({ type: "text_delta", text: `${req.systemPrompt} => ${req.prompt}` });
            emit({ type: "done", finishReason: "stop" });
          },
        });
      },
    };

    const status = await kernel.mountPlugin(plugin);
    expect(status.status).toBe("loaded");
    expect(status.disposablesCount).toBe(6);
    expect(kernel.listCommands().map((c) => c.name)).toEqual(["ping"]);

    const events: string[] = [];
    const res = await kernel.runTurn(
      {
        sessionId: "s1",
        prompt: "hello",
        history: [],
        systemPrompt: "",
        cwd: process.cwd(),
        backendId: "mock:echo",
        signal: new AbortController().signal,
      },
      (ev) => {
        if (ev.type === "text_delta") events.push(ev.text);
      },
    );

    expect(res.assistantText).toBe("[p10] [p20] => hello");
    expect(events).toEqual(["[p10] [p20] => hello"]);
    expect(trace).toEqual(["effect1:init", "effect2:init", "hook:p10", "hook:p20"]);

    await kernel.unmountPlugin("test:lifecycle");
    expect(kernel.listCommands()).toHaveLength(0);
    expect(kernel.getBackend("mock:echo")).toBeUndefined();
    expect(trace.slice(-2)).toEqual(["effect2:dispose", "effect1:dispose"]);
  });

  test("atomically rolls back partial registrations when setup throws", async () => {
    const kernel = new VidecyKernel();
    let cleaned = false;

    const broken: VidecyPlugin = {
      name: "test:broken",
      setup(ctx) {
        ctx.registerCommand({ name: "orphan", description: "Should be rolled back", run: () => "" });
        ctx.effect(() => () => {
          cleaned = true;
        });
        throw new Error("boom during setup");
      },
    };

    const status = await kernel.mountPlugin(broken);
    expect(status.status).toBe("error");
    expect(status.error).toContain("boom during setup");
    expect(cleaned).toBe(true);
    expect(kernel.listCommands()).toHaveLength(0);
  });
});

test("afterRun and result retain ordered tools, thinking and usage snapshots", async () => {
  const kernel = new VidecyKernel();
  let after: unknown;
  await kernel.mountPlugin({ name: "traces", setup(ctx) {
    ctx.onAfterRun(result => { after = result; });
    ctx.registerBackend({
      id: "trace", kind: "local", name: "Trace", description: "", available: () => true,
      async run(_, emit) {
        emit({type:"thinking_delta", text:"A"});
        emit({type:"usage", inputTokens:10, outputTokens:5, cachedInputTokens:3, costUsd:0.25, contextTokens:10, contextWindow:200});
        for (const id of ["a","b"]) emit({type:"tool_call", id, name:"read", input:id});
        for (const id of ["b","a"]) emit({type:"tool_result", id, name:"read", output:id, isError:id==="b"});
        emit({type:"thinking_delta", text:"B"});
        emit({type:"usage", inputTokens:15, outputTokens:2, cachedInputTokens:1, costUsd:0.5, contextTokens:15, contextWindow:100});
        emit({type:"usage", inputTokens:-1, outputTokens:NaN, contextTokens:Infinity});
        emit({type:"text_delta", text:"ok"});
      },
    });
  }});
  const result = await kernel.runTurn({sessionId:"s", prompt:"go", history:[], systemPrompt:"",
    cwd:"/tmp", backendId:"trace", signal:new AbortController().signal}, () => {});
  for (const record of [after, result]) expect(record).toMatchObject({
    assistantText:"ok", thinking:"AB",
    toolCalls:[
      {id:"a", name:"read", input:"a", output:"a", status:"ok", isError:false},
      {id:"b", name:"read", input:"b", output:"b", status:"error", isError:true},
    ],
    usage:{inputTokens:25, outputTokens:7, cachedInputTokens:4, costUsd:0.75, contextTokens:15, contextWindow:100},
  });
});

test("OpenAI-compatible SSE preserves cache hits, explicit zero and the latest prompt size", async () => {
  const backend = createOpenAiCompatBackend({
    id: "api:test", name: "offline", description: "", defaultModel: "test",
    apiKeyEnv: "VIDECY_TEST_SSE_KEY", baseUrlEnv: "VIDECY_TEST_SSE_URL", defaultBaseUrl: "https://offline.invalid",
  });
  const original = process.env.VIDECY_TEST_SSE_KEY;
  process.env.VIDECY_TEST_SSE_KEY = "offline";
  const chunks = [
    {prompt_tokens: 23, completion_tokens: 2, prompt_tokens_details: {cached_tokens: 0}, prompt_cache_hit_tokens: 9},
    {prompt_tokens: 41, completion_tokens: 3, prompt_cache_hit_tokens: 12},
    {prompt_tokens: 52, completion_tokens: 1, prompt_tokens_details: {cached_tokens: 17}},
  ];
  const stream = chunks.map(usage => "data: " + JSON.stringify({usage}) + "\n\n").join("") + "data: [DONE]\n\n";
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream));
  try {
    const events: UnifiedEvent[] = [];
    await backend.run({
      sessionId:"s", prompt:"go", history:[], systemPrompt:"", cwd:"/tmp",
      backendId:backend.id, signal:new AbortController().signal,
    }, event => events.push(event));
    expect(events.filter(event => event.type === "usage")).toEqual([
      {type:"usage", inputTokens:23, contextTokens:23, outputTokens:2, cachedInputTokens:0},
      {type:"usage", inputTokens:41, contextTokens:41, outputTokens:3, cachedInputTokens:12},
      {type:"usage", inputTokens:52, contextTokens:52, outputTokens:1, cachedInputTokens:17},
    ]);
  } finally {
    transport.mockRestore();
    if (original === undefined) delete process.env.VIDECY_TEST_SSE_KEY;
    else process.env.VIDECY_TEST_SSE_KEY = original;
  }
});

const { PluginScope } = await import("../src/core/kernel");

test("dispose limits individual async cleanups, clears timers and handles late rejection", async () => {
  const trace: number[] = [];
  const scope = new PluginScope("slow");
  let rejectLate!: (reason: Error) => void;
  scope.add(() => { trace.push(1); });
  scope.add(() => new Promise<void>((_, reject) => { trace.push(2); rejectLate = reject; }));
  scope.add(() => { trace.push(3); });
  const start = performance.now();
  const timers = spyOn(globalThis, "setTimeout");
  const cleared = spyOn(globalThis, "clearTimeout");
  try {
    const errors = await scope.dispose(50);
    expect(performance.now() - start).toBeLessThan(500);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/timeout|timed out/i);
    expect(trace).toEqual([3, 2, 1]);
    expect(timers).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveBeenCalledWith(timers.mock.results[0].value);
    const fast = new PluginScope("fast");
    fast.add(async () => {});
    expect(await fast.dispose()).toEqual([]);
    expect(cleared).toHaveBeenCalledWith(timers.mock.results[1].value);
  } finally {
    timers.mockRestore();
    cleared.mockRestore();
  }
  rejectLate(new Error("late"));
  await Bun.sleep(10);
}, 1000);

test("unmount is reentrant and uses the default or explicit per-cleanup timeout", async () => {
  const kernel = new VidecyKernel({ disposeTimeoutMs: 30 });
  let unloads = 0;
  kernel.on("plugin:unloaded", () => { unloads++; });
  for (const override of [undefined, 10]) {
    await kernel.mountPlugin({ name: "slow", setup(ctx) {
      ctx.effect(() => () => new Promise<void>(() => {}));
      ctx.effect(() => async () => { await kernel.unmountPlugin("slow"); });
    } });
    const errors = await kernel.unmountPlugin("slow", override);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain(String(override ?? 30));
  }
  expect(unloads).toBe(2);
}, 1000);

test("dependency failures remove old registrations before setup and report the cause", async () => {
  const kernel = new VidecyKernel();
  await kernel.markPluginDisabled("off");
  kernel.recordPluginError("broken", "broken.ts", "boom");
  for (const [dep, reason] of [["off", /disabled/], ["broken", /error/], ["absent", /missing/], ["consumer", /self/]] as const) {
    await kernel.mountPlugin({ name: "consumer", setup(ctx) { ctx.provideService("old", true); } });
    let ran = false;
    const status = await kernel.mountPlugin({ name: "consumer", dependencies: [dep], setup() { ran = true; } });
    expect(status).toMatchObject({ status: "error", dependencies: [dep], disposablesCount: 0 });
    expect(status.error).toMatch(reason);
    expect(status.error).toContain(dep);
    expect(ran).toBe(false);
    expect(kernel.getService("old")).toBeUndefined();
  }
  for (const dependencies of [null, "x", [" "], [123]]) {
    const status = await kernel.mountPlugin({ name: "bad", dependencies: dependencies as string[], setup() {} });
    expect(status.error).toMatch(/dependencies/);
  }
});

test("getConfig clones nested values on every read and defaults to an empty object", async () => {
  const kernel = new VidecyKernel();
  expect(kernel.createContext(new PluginScope("empty")).getConfig()).toEqual({});
  const config = { nested: ["safe"] };
  const result = await kernel.mountPlugin({ name: "configured", setup(ctx) {
    ctx.getConfig<typeof config>().nested.push("local");
    ctx.provideService("second", ctx.getConfig());
  } }, undefined, { config });
  expect(result.status).toBe("loaded");
  expect(kernel.getService("second")).toEqual({ nested: ["safe"] });
  expect(config).toEqual({ nested: ["safe"] });
});

test("late cleanups isolate synchronous throws and rejected promises", async () => {
  const scope = new PluginScope("late");
  await scope.dispose();
  const ran: string[] = [];
  scope.add(async () => { ran.push("async"); throw Error("late rejection"); });
  expect(() => scope.add(() => { ran.push("sync"); throw Error("late throw"); })).not.toThrow();
  await Bun.sleep(5);
  expect(ran).toEqual(["async", "sync"]);
});

test("a hot reload cannot close a transitive dependency cycle", async () => {
  const kernel = new VidecyKernel();
  for (const [name, dep] of [["base", ""], ["mid", "base"], ["top", "mid"]]) {
    await kernel.mountPlugin({name, dependencies:dep ? [dep] : [], setup(ctx) { ctx.provideService(name, true); }});
  }
  const failed = await kernel.mountPlugin({name:"base", dependencies:["top"], setup(ctx) {
    ctx.provideService("cycle", true);
  }});
  expect(failed.status).toBe("error");
  expect(failed.error).toMatch(/cycl|circular/i);
  expect(kernel.getService("cycle")).toBeUndefined();
  expect(kernel.getService("base")).toBeUndefined();
  expect(kernel.getService("mid")).toBe(true);
  await kernel.disposeAll();
});

test("failed registrations preserve another plugin's backend, normalized command, widget and service", async () => {
  const kernel = new VidecyKernel();
  const backend = {id:"shared",name:"original",kind:"local" as const,description:"",available:()=>true,async run() {}};
  const widget = {id:"shared",title:"original",slot:"sidebar" as const,render:()=>({})};
  await kernel.mountPlugin({name:"original", setup(ctx) {
    ctx.registerBackend(backend);
    ctx.registerCommand({name:"shared",description:"original",run:()=>"ok"});
    ctx.registerWidget(widget);
    ctx.provideService("shared", 42);
  }});
  const command = kernel.listCommands()[0];
  const conflicts: VidecyPlugin["setup"][] = [
    ctx => ctx.registerBackend({...backend,name:"replacement"}),
    ctx => ctx.registerCommand({name:"/shared",description:"bad",run:()=>""}),
    ctx => ctx.registerWidget({...widget,title:"bad"}),
    ctx => ctx.provideService("shared", 0),
  ];
  for (const conflict of conflicts) {
    const status = await kernel.mountPlugin({name:"bad", setup(ctx) {
      ctx.provideService("partial", true);
      conflict(ctx);
      throw Error("overwrote original");
    }});
    expect(status.error).toMatch(/duplicate.*shared/i);
    expect(kernel.getService("partial")).toBeUndefined();
    expect(kernel.getBackend("shared")).toBe(backend);
    expect(kernel.listCommands()[0]).toBe(command);
    expect(kernel.listWidgets()[0]).toBe(widget);
    expect(kernel.getService("shared")).toBe(42);
  }
  await kernel.disposeAll();
});

test("non-stringifiable disposable errors do not interrupt LIFO cleanup", async () => {
  const scope = new PluginScope("bad-errors");
  const trace: string[] = [];
  scope.add(() => { trace.push("last"); });
  scope.add(async () => { throw Object.create(null); });
  scope.add(() => { throw {toString() { throw Error("conversion"); }}; });
  const errors = await scope.dispose();
  expect(errors.map(e => e.message)).toEqual(["Unknown non-stringifiable error","Unknown non-stringifiable error"]);
  expect(trace).toEqual(["last"]);
});

test("setup cannot redirect identity, dependency metadata, events or rollback to another scope", async () => {
  const kernel = new VidecyKernel();
  await kernel.mountPlugin({name:"core:existing", setup(ctx) { ctx.provideService("protected",true); }});
  const events: string[] = [];
  kernel.on("plugin:loaded", p => events.push(p.name));
  kernel.on("plugin:error", p => events.push(p.name));
  for (const fail of [false,true]) {
    const plugin: VidecyPlugin = {name:"external", dependencies:["core:existing"], setup(ctx) {
      plugin.name = "core:existing";
      plugin.dependencies![0] = "missing";
      ctx.provideService("owned", 1);
      if (fail) throw Error("failed");
    }};
    const result = await kernel.mountPlugin(plugin);
    expect(result).toMatchObject({name:"external", dependencies:["core:existing"],status:fail ? "error" : "loaded"});
    expect(kernel.listPlugins().find(p=>p.name==="core:existing")?.status).toBe("loaded");
    await kernel.unmountPlugin("external");
    expect(kernel.getService("owned")).toBeUndefined();
    expect(kernel.getService("protected")).toBe(true);
  }
  expect(events).toEqual(["external","external"]);
  await kernel.disposeAll();
});

test("all registration kinds stay private until setup commits, including hooks and listeners", async () => {
  for (const fail of [true,false]) {
    const kernel = new VidecyKernel();
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let observed = 0;
    let selfRead: unknown;
    const mounting = kernel.mountPlugin({name:"staged",async setup(ctx) {
      ctx.registerBackend({id:"staged", name:"staged", description:"", kind:"local", available:()=>true,async run() {}});
      ctx.registerPreset({id:"staged", name:"staged",instructions:"test"});
      ctx.registerCommand({name:"staged",description:"",run:()=>"hello"});
      ctx.registerWidget({id:"staged",title:"staged",slot:"sidebar",render:()=>({})});
      ctx.provideService("staged",42);
      selfRead = ctx.getService("staged");
      ctx.onBeforeRun(() => { observed++; });
      ctx.onAfterRun(() => { observed++; });
      ctx.on("run:start", () => { observed++; });
      started.resolve();
      await release.promise;
      if (fail) throw Error("rejected");
    }});
    const state = () => [!!kernel.getBackend("staged"), !!kernel.listPresets().length,
      !!kernel.listCommands().length, !!kernel.listWidgets().length, !!kernel.getService("staged"), kernel.hasBeforeRunHooks];
    const run = () => kernel.runTurn({sessionId:"test",backendId:"staged",cwd:"/tmp",prompt:"test",
      history:[],systemPrompt:"",signal:new AbortController().signal}, () => {});
    await started.promise;
    const pending = state();
    await run();
    const during = observed;
    release.resolve();
    expect((await mounting).status).toBe(fail ? "error" : "loaded");
    expect(selfRead).toBe(42);
    expect(pending).toEqual(Array(6).fill(false));
    expect(during).toBe(0);
    expect(state()).toEqual(Array(6).fill(!fail));
    await run();
    expect(observed).toBe(fail ? 0 : 3);
    await kernel.disposeAll();
    expect(state()).toEqual(Array(6).fill(false));
  }
});

test("commit rechecks dependencies and registration conflicts after awaited setup", async () => {
  for (const conflict of [false,true]) {
    const kernel = new VidecyKernel();
    await kernel.mountPlugin({name:"provider",setup() {}});
    const gate = Promise.withResolvers<void>();
    const mounting = kernel.mountPlugin({name:"async",dependencies:["provider"],async setup(ctx) {
      ctx.provideService("first",1);
      ctx.provideService("last",2);
      await gate.promise;
    }});
    if (conflict) await kernel.mountPlugin({name:"other",setup(ctx) { ctx.provideService("last",3); }});
    else await kernel.unmountPlugin("provider");
    gate.resolve();
    expect((await mounting).error).toMatch(conflict ? /Duplicate/ : /missing/);
    expect(kernel.getService("first")).toBeUndefined();
    expect(kernel.getService("last")).toBe(conflict ? 3 : undefined);
    await kernel.disposeAll();
  }
});

test("disposed contexts cannot publish late registrations and invalid reloads remove old scopes", async () => {
  const kernel = new VidecyKernel();
  let late!: () => void;
  await kernel.mountPlugin({name:"late",setup(ctx) {
    ctx.provideService("old",true);
    late = () => ctx.provideService("ghost",true);
  }});
  await kernel.unmountPlugin("late");
  late();
  expect(kernel.getService("ghost")).toBeUndefined();
  await kernel.mountPlugin({name:"reload",setup(ctx) { ctx.provideService("active",true); }});
  const status = await kernel.mountPlugin({name:"reload",dependencies:[" "],setup() {}});
  expect(status.status).toBe("error");
  expect(kernel.getService("active")).toBeUndefined();
});

test("concurrent mountPlugin rejects overlapping mounts without leaking services or clobbering the active mount", async () => {
  const k = new VidecyKernel();
  const closed: string[] = [];
  const p = (id: string): VidecyPlugin => ({
    name: "same",
    async setup(c) {
      c.effect(() => () => { closed.push(id); });
      c.provideService(id, id);
    },
  });

  const [first, second] = await Promise.all([k.mountPlugin(p("a")), k.mountPlugin(p("b"))]);
  expect(first.status).toBe("loaded");
  expect(second.status).toBe("error");
  expect(second.error).toMatch(/already mounting/);
  expect(k.listPlugins().find((x) => x.name === "same")?.status).toBe("loaded");
  expect(k.getService("a")).toBe("a");
  expect(k.getService("b")).toBeUndefined();

  await k.disposeAll();
  expect(closed).toEqual(["a"]);
  expect(k.getService("a")).toBeUndefined();
  expect(k.getService("b")).toBeUndefined();
});

test("mountPlugin allows retry after failure and sequential remount after unmount", async () => {
  const k = new VidecyKernel();
  const closed: string[] = [];

  const failed = await k.mountPlugin({
    name: "retryable",
    async setup() {
      throw new Error("boom");
    },
  });
  expect(failed.status).toBe("error");

  const recovered = await k.mountPlugin({
    name: "retryable",
    async setup(c) {
      c.effect(() => () => { closed.push("v1"); });
      c.provideService("v1", 1);
    },
  });
  expect(recovered.status).toBe("loaded");
  expect(k.getService("v1")).toBe(1);

  await k.unmountPlugin("retryable");
  expect(closed).toEqual(["v1"]);
  expect(k.getService("v1")).toBeUndefined();

  const remounted = await k.mountPlugin({
    name: "retryable",
    async setup(c) {
      c.effect(() => () => { closed.push("v2"); });
      c.provideService("v2", 2);
    },
  });
  expect(remounted.status).toBe("loaded");
  expect(k.getService("v2")).toBe(2);

  await k.disposeAll();
  expect(closed).toEqual(["v1", "v2"]);
  expect(k.getService("v2")).toBeUndefined();
});

test("disposeAll cancels in-flight async mountPlugin without resurrecting services or blocking later mounts", async () => {
  const k = new VidecyKernel();
  const scopes = (k as unknown as { scopes: Map<string, unknown> }).scopes;
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const closed: string[] = [];

  const inFlight = k.mountPlugin({
    name: "same",
    async setup(c) {
      c.effect(() => () => { closed.push("first"); });
      c.provideService("first", "first");
      started.resolve();
      await gate.promise;
    },
  });

  await started.promise;
  await k.disposeAll();
  expect(closed).toEqual(["first"]);
  expect(k.getService("first")).toBeUndefined();

  gate.resolve();
  const cancelled = await inFlight;
  expect(cancelled.status).toBe("error");
  expect(cancelled.error).toMatch(/cancelled/);
  expect(k.getService("first")).toBeUndefined();
  expect(scopes.size).toBe(0);
  expect(k.listPlugins()).toEqual([]);
  expect(closed).toEqual(["first"]);

  const next = await k.mountPlugin({
    name: "same",
    async setup(c) {
      c.effect(() => () => { closed.push("second"); });
      c.provideService("second", "second");
    },
  });
  expect(next.status).toBe("loaded");
  expect(k.getService("second")).toBe("second");
  expect(scopes.size).toBe(1);

  await k.disposeAll();
  expect(closed).toEqual(["first", "second"]);
  expect(k.getService("second")).toBeUndefined();
  expect(scopes.size).toBe(0);
});

test("throwing plugin metadata getter rolls back cleanly without leaving a scope entry", async () => {
  const k = new VidecyKernel();
  const scopes = (k as unknown as { scopes: Map<string, unknown> }).scopes;
  const closed: string[] = [];

  const plugin: VidecyPlugin = {
    name: "bad-meta",
    get configSchema(): never {
      throw new Error("broken configSchema getter");
    },
    setup(c) {
      c.effect(() => () => { closed.push("bad-meta"); });
      c.provideService("leaked", 1);
    },
  };

  const result = await k.mountPlugin(plugin);
  expect(result.status).toBe("error");
  expect(result.error).toMatch(/broken configSchema getter/);
  expect(closed).toEqual(["bad-meta"]);
  expect(k.getService("leaked")).toBeUndefined();
  expect(scopes.size).toBe(0);
});

test("disposeAll cancels all in-flight mounts before awaiting the first disposal", async () => {
  const k = new VidecyKernel();
  const scopes = (k as unknown as { scopes: Map<string, unknown> }).scopes;
  const startedA = Promise.withResolvers<void>();
  const startedB = Promise.withResolvers<void>();
  const gateA = Promise.withResolvers<void>();
  const gateB = Promise.withResolvers<void>();
  const closed: string[] = [];

  const mountA = k.mountPlugin({
    name: "plugin-a",
    async setup(c) {
      c.effect(() => () => { closed.push("a"); });
      c.provideService("svc-a", "A");
      startedA.resolve();
      await gateA.promise;
    },
  });

  const mountB = k.mountPlugin({
    name: "plugin-b",
    async setup(c) {
      c.effect(() => async () => {
        closed.push("b");
        gateA.resolve();
        await Promise.resolve();
      });
      c.provideService("svc-b", "B");
      startedB.resolve();
      await gateB.promise;
    },
  });

  await Promise.all([startedA.promise, startedB.promise]);
  await k.disposeAll();
  gateB.resolve();

  const [resA, resB] = await Promise.all([mountA, mountB]);
  expect(resA.status).toBe("error");
  expect(resA.error).toMatch(/cancelled/);
  expect(resB.status).toBe("error");
  expect(resB.error).toMatch(/cancelled/);
  expect(k.getService("svc-a")).toBeUndefined();
  expect(k.getService("svc-b")).toBeUndefined();
  expect(scopes.size).toBe(0);
  expect(closed).toEqual(["b", "a"]);
});

test("reentrant mountPlugin inside metadata getter cannot bypass duplicate registration checks", async () => {
  const k = new VidecyKernel();
  const closed: string[] = [];
  let mountB!: Promise<PluginStatus>;

  const pluginA: VidecyPlugin = {
    name: "plugin-a",
    get configSchema() {
      mountB = k.mountPlugin({
        name: "plugin-b",
        setup(c) {
          c.effect(() => () => { closed.push("b"); });
          c.provideService("shared", "B");
        },
      });
      return undefined;
    },
    setup(c) {
      c.effect(() => () => { closed.push("a"); });
      c.provideService("shared", "A");
    },
  };

  const resA = await k.mountPlugin(pluginA);
  const resB = await mountB;
  expect(resB.status).toBe("loaded");
  expect(resA.status).toBe("error");
  expect(resA.error).toMatch(/Duplicate service: shared/);
  expect(k.getService("shared")).toBe("B");
  expect(closed).toEqual(["a"]);

  await k.disposeAll();
  expect(k.getService("shared")).toBeUndefined();
  expect(closed).toEqual(["a", "b"]);
});

test("registerRoute enforces namespace isolation, validates paths, rolls back duplicates, and cleans up on unload/disable", async () => {
  const kernel = new VidecyKernel();

  // Valid registration & normalization
  const loaded = await kernel.mountPlugin({
    name: "user:demo",
    setup(ctx) {
      ctx.registerRoute({
        method: "get" as "GET",
        path: "items/list/",
        handler: () => new Response("ok"),
      });
      ctx.registerRoute({
        method: "POST",
        path: "/items/list",
        handler: () => new Response("created", { status: 201 }),
      });
    },
  });
  expect(loaded.status).toBe("loaded");
  expect(kernel.listRoutes()).toEqual([
    { pluginName: "user:demo", method: "GET", path: "/items/list", fullPath: "/api/ext/user:demo/items/list" },
    { pluginName: "user:demo", method: "POST", path: "/items/list", fullPath: "/api/ext/user:demo/items/list" },
  ]);
  expect(kernel.matchRoute("GET", "/api/ext/user:demo/items/list").kind).toBe("ok");
  expect(kernel.matchRoute("DELETE", "/api/ext/user:demo/items/list")).toEqual({
    kind: "method_not_allowed",
    allowedMethods: ["GET", "POST"],
  });
  expect(kernel.matchRoute("GET", "/api/ext/other/items/list")).toEqual({ kind: "not_found" });

  // Invalid plugin namespace
  const badNs = await kernel.mountPlugin({
    name: "bad/ns",
    setup(ctx) {
      ctx.registerRoute({ method: "GET", path: "/ping", handler: () => new Response("ok") });
    },
  });
  expect(badNs.status).toBe("error");
  expect(badNs.error).toMatch(/Invalid plugin namespace/i);

  // Invalid paths & methods
  for (const badPath of ["", "/", "/../secret", "/a//b", "/a?x=1", "/a#hash", "/a\\b", "/a/./b"]) {
    const s = await kernel.mountPlugin({
      name: "bad-path",
      setup(ctx) {
        ctx.registerRoute({ method: "GET", path: badPath, handler: () => new Response("ok") });
      },
    });
    expect(s.status).toBe("error");
  }
  const badMethod = await kernel.mountPlugin({
    name: "bad-method",
    setup(ctx) {
      ctx.registerRoute({ method: "TRACE" as "GET", path: "/ping", handler: () => new Response("ok") });
    },
  });
  expect(badMethod.status).toBe("error");

  // Duplicate route inside same plugin triggers atomic rollback
  const dup = await kernel.mountPlugin({
    name: "dup-route",
    setup(ctx) {
      ctx.registerCommand({ name: "should-rollback", description: "", run: () => "" });
      ctx.registerRoute({ method: "GET", path: "/ping", handler: () => new Response("1") });
      ctx.registerRoute({ method: "GET", path: "/ping/", handler: () => new Response("2") });
    },
  });
  expect(dup.status).toBe("error");
  expect(dup.error).toMatch(/Duplicate route/i);
  expect(kernel.listCommands()).toEqual([]);
  expect(kernel.matchRoute("GET", "/api/ext/dup-route/ping")).toEqual({ kind: "not_found" });

  // Disable & unmount clean up routes
  await kernel.markPluginDisabled("user:demo");
  expect(kernel.listRoutes()).toEqual([]);
  expect(kernel.matchRoute("GET", "/api/ext/user:demo/items/list")).toEqual({ kind: "not_found" });
});

test("capability ownership tracks command/preset/widget across mount, rollback, reload and unmount", async () => {
  const kernel = new VidecyKernel();
  const status = await kernel.mountPlugin({
    name: "user:cap-owner",
    setup(ctx) {
      ctx.registerCommand({ name: "/hello", description: "hi", run: () => "world" });
      ctx.registerPreset({ id: "cap-preset", name: "Cap Preset", instructions: "test" });
      ctx.registerWidget({ id: "cap-widget", title: "Cap Widget", slot: "sidebar", render: () => ({ badge: "1" }) });
    },
  });
  expect(status.status).toBe("loaded");
  expect(kernel.getCapabilityOwner("command", "hello")).toBe("user:cap-owner");
  expect(kernel.getCapabilityOwner("preset", "cap-preset")).toBe("user:cap-owner");
  expect(kernel.getCapabilityOwner("widget", "cap-widget")).toBe("user:cap-owner");
  // Existing list return shapes remain unchanged
  expect(Object.keys(kernel.listPresets()[0]!).includes("pluginName")).toBe(false);

  // Failed mount rolls back ownership cleanly
  const broken = await kernel.mountPlugin({
    name: "user:broken-owner",
    setup(ctx) {
      ctx.registerCommand({ name: "ghost", description: "", run: () => "" });
      ctx.registerPreset({ id: "ghost-preset", name: "Ghost", instructions: "" });
      ctx.registerWidget({ id: "ghost-widget", title: "Ghost", slot: "header", render: () => ({}) });
      throw new Error("rollback");
    },
  });
  expect(broken.status).toBe("error");
  expect(kernel.getCapabilityOwner("command", "ghost")).toBeUndefined();
  expect(kernel.getCapabilityOwner("preset", "ghost-preset")).toBeUndefined();
  expect(kernel.getCapabilityOwner("widget", "ghost-widget")).toBeUndefined();

  // Remount updates ownership and unmount clears it
  await kernel.mountPlugin({
    name: "user:cap-owner",
    setup(ctx) {
      ctx.registerCommand({ name: "hello2", description: "hi2", run: () => "world2" });
    },
  });
  expect(kernel.getCapabilityOwner("command", "hello")).toBeUndefined();
  expect(kernel.getCapabilityOwner("preset", "cap-preset")).toBeUndefined();
  expect(kernel.getCapabilityOwner("widget", "cap-widget")).toBeUndefined();
  expect(kernel.getCapabilityOwner("command", "hello2")).toBe("user:cap-owner");

  await kernel.unmountPlugin("user:cap-owner");
  expect(kernel.getCapabilityOwner("command", "hello2")).toBeUndefined();
});
