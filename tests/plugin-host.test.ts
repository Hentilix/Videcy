import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VidecyKernel } from "../src/core/kernel";
import { PluginHost } from "../src/core/plugin-host";

let tempDir = "";

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("PluginHost (Hot-Reload & Safe Rollback)", () => {
  test("saves, hot-reloads new version, and rolls back safely on broken edit", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "videcy-plugins-"));
    const kernel = new VidecyKernel();
    const host = new PluginHost(kernel, tempDir);
    await host.init(false);

    const v1 = `
      export default {
        name: "user:demo",
        setup(ctx) {
          ctx.registerCommand({ name: "ver", description: "v1", run: () => "v1" });
        }
      };
    `;
    const r1 = await host.saveAndReloadPlugin("demo.ts", v1, { rollbackOnError: true });
    expect(r1.status.status).toBe("loaded");
    expect(r1.rolledBack).toBe(false);
    expect(kernel.listCommands().find((c) => c.name === "ver")?.description).toBe("v1");

    const v2 = `
      export default {
        name: "user:demo",
        setup(ctx) {
          ctx.registerCommand({ name: "ver", description: "v2", run: () => "v2" });
        }
      };
    `;
    const r2 = await host.saveAndReloadPlugin("demo.ts", v2, { rollbackOnError: true });
    expect(r2.status.status).toBe("loaded");
    expect(kernel.listCommands().find((c) => c.name === "ver")?.description).toBe("v2");

    const broken = `
      export default {
        name: "user:demo",
        setup() {
          throw new Error("runtime failure in v3");
        }
      };
    `;
    const r3 = await host.saveAndReloadPlugin("demo.ts", broken, { rollbackOnError: true });
    expect(r3.status.status).toBe("error");
    expect(r3.rolledBack).toBe(true);
    // v2 must still be live after rollback!
    expect(kernel.listCommands().find((c) => c.name === "ver")?.description).toBe("v2");

    await kernel.disposeAll();
  });
});

const { writeFile, unlink } = await import("node:fs/promises");
import { SessionStore } from "../src/core/store";

function localPlugin(name: string, dependencies: string[] = []) {
  return `export default {
    name: ${JSON.stringify(name)}, dependencies: ${JSON.stringify(dependencies)},
    setup(ctx) { ctx.provideService(this.name, ctx.getConfig().value ?? true); }
  };`;
}

test("init sorts dependencies, reports cycles and retries only enabled dependents in order", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-topology-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  for (const [file, name, dep] of [
    ["a-end", "end", "consumer"], ["b-consumer", "consumer", "provider"],
    ["y-other", "other", "provider"], ["z-provider", "provider", ""],
    ["x", "x", "y"], ["y", "y", "x"], ["missing", "missing", "nope"],
  ]) await writeFile(join(tempDir, file + ".ts"), localPlugin(name, dep ? [dep] : []));
  const loaded: string[] = [];
  kernel.on("plugin:loaded", p => loaded.push(p.name));
  const statuses = await host.init(false);
  expect(loaded[0]).toBe("provider");
  expect(loaded.indexOf("consumer")).toBeLessThan(loaded.indexOf("end"));
  for (const name of ["x", "y"]) expect(statuses.find(s => s.name === name)?.error).toMatch(/cycl|circular/i);
  expect(statuses.find(s => s.name === "missing")?.error).toContain("nope");
  await host.setPluginEnabled("provider", false);
  expect(kernel.getService("consumer")).toBe(true);
  await host.setPluginEnabled("other", false);
  expect((await host.loadFile(join(tempDir, "b-consumer.ts"))).error).toContain("disabled");
  expect((await host.loadFile(join(tempDir, "a-end.ts"))).error).toContain("error");
  loaded.length = 0;
  await host.setPluginEnabled("provider", true);
  expect(loaded).toEqual(["provider", "consumer", "end"]);
  expect(kernel.getService("other")).toBeUndefined();
  await kernel.disposeAll();
});

test("SQLite settings survive restart, isolate config and clear on plugin deletion", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-persist-"));
  const path = join(tempDir, "db.sqlite");
  await writeFile(join(tempDir, "demo.ts"), localPlugin("local"));
  for (const restart of [false, true]) {
    const kernel = new VidecyKernel();
    const store = new SessionStore(path);
    const host = new PluginHost(kernel, tempDir, store);
    try {
      const [status] = await host.init(false);
      if (!restart) {
        await host.setPluginConfig("local", { value: "live" });
        expect(kernel.getService("local")).toBe("live");
        await host.setPluginEnabled("local", false);
        const config = { value: ["saved"] };
        await host.setPluginConfig("local", config);
        config.value.push("external");
        (host.getPluginConfig("local").value as string[]).push("changed");
        expect(host.listPluginConfigs()).toEqual({ local: { value: ["saved"] } });
        expect(kernel.getService("local")).toBeUndefined();
      } else {
        expect(status.status).toBe("disabled");
        expect(kernel.getService("local")).toBeUndefined();
        await host.setPluginEnabled("local", true);
        expect(kernel.getService("local")).toEqual(["saved"]);
        await host.setPluginEnabled("local", false);
        await host.deletePlugin("demo.ts");
        expect(store.getSetting("plugins:disabled")).toEqual([]);
        expect(store.getSetting("plugins:configs")).toEqual({});
        expect(kernel.listPlugins()).toEqual([]);
      }
    } finally { await kernel.disposeAll(); store.close(); }
  }
});

test("disabled file edits skip watch import and direct reloads never execute setup", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-watch-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  const path = join(tempDir, "demo.ts");
  await writeFile(path, localPlugin("demo"));
  await host.init();
  try {
    await host.setPluginEnabled("demo", false);
    await writeFile(path, 'throw Error("watch imported disabled file")');
    await writeFile(join(tempDir, "signal.ts"), localPlugin("signal"));
    for (let i = 0; i < 100 && !kernel.getService("signal"); i++) await Bun.sleep(10);
    expect(kernel.getService("signal")).toBe(true);
    expect(kernel.listPlugins().find(p => p.name === "demo")?.status).toBe("disabled");
    const source = 'export default { name: "demo", setup() { throw Error("must not run"); } }';
    await writeFile(path, source);
    expect((await host.loadFile(path)).status).toBe("disabled");
    expect((await host.saveAndReloadPlugin("demo.ts", source)).status.status).toBe("disabled");
    await unlink(path);
    for (let i = 0; i < 100 && kernel.listPlugins().some(p => p.name === "demo"); i++) await Bun.sleep(10);
    expect(kernel.listPlugins().map(p => p.name)).toEqual(["signal"]);
  } finally { host.stopWatch(); await kernel.disposeAll(); }
});

test("host filters damaged settings, protects core and rejects non-JSON config", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-config-"));
  const kernel = new VidecyKernel();
  const store = new SessionStore(join(tempDir, "db.sqlite"));
  try {
    store.setSetting("plugins:disabled", [null, 2, "", "core:backends", "local"]);
    store.setSetting("plugins:configs", { broken: [], invalid: null, "core:backends": {}, local: { ok: 1 } });
    const host = new PluginHost(kernel, tempDir, store);
    await writeFile(join(tempDir, "good.ts"), localPlugin("local"));
    await host.init(false);
    expect(host.listPluginConfigs()).toEqual({ local: { ok: 1 } });
    expect(host.isDisabled("core:backends")).toBe(false);
    for (const [name, status] of [["core:backends", 400], ["core:any", 400], ["unknown", 404]] as const) {
      await expect(host.setPluginEnabled(name, false)).rejects.toMatchObject({ status });
      await expect(host.setPluginConfig(name, {})).rejects.toMatchObject({ status });
    }
    for (const bad of [null, [], 1, "x", new Date(), { nested: undefined }, { value: NaN }]) {
      await expect(host.setPluginConfig("local", bad)).rejects.toMatchObject({ status: 400 });
    }
  } finally { await kernel.disposeAll(); store.close(); }
});

test("disabled plugins never expose malformed dependency metadata to Studio", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-disabled-metadata-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  await host.saveAndReloadPlugin("meta.ts", localPlugin("meta"));
  await host.setPluginEnabled("meta", false);
  const {status} = await host.saveAndReloadPlugin("meta.ts",
    'export default {name:"meta", dependencies:"bad", setup() { throw Error("disabled"); }}');
  expect(status.status).toBe("disabled");
  expect(status.dependencies).toBeUndefined();
  expect((await host.setPluginEnabled("meta", true)).error).toContain("dependencies");
});

import { Database } from "bun:sqlite";

const gatedSource = `export default {
  name:"gated",
  async setup(ctx) {
    const probe = ctx.getService("probe");
    probe.started.resolve();
    probe.active++;
    probe.peak = Math.max(probe.peak, probe.active);
    ctx.effect(() => () => { probe.active--; });
    await probe.release.promise;
    ctx.onBeforeRun(() => {});
  }
};`;

async function gatedHost(watch = false) {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-gated-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  const probe = {active:0, peak:0, started:Promise.withResolvers<void>(), release:Promise.withResolvers<void>()};
  const loaded: string[] = [];
  await kernel.mountPlugin({name:"control", setup(ctx) { ctx.provideService("probe",probe); }});
  kernel.on("plugin:loaded", p => loaded.push(p.name));
  await host.init(watch);
  return {kernel,host,probe,loaded};
}

test("concurrent reloads serialize async setup and leave exactly one live scope", async () => {
  const {kernel,host,probe} = await gatedHost();
  const path = join(tempDir,"gated.ts");
  await writeFile(path,gatedSource);
  const first = host.loadFile(path);
  await probe.started.promise;
  const next = host.loadFile(path);
  await Bun.sleep(30);
  probe.release.resolve();
  const results = await Promise.all([first,next]);
  expect(results.map(r => r.status)).toEqual(["loaded","loaded"]);
  expect(probe.peak).toBe(1);
  expect(probe.active).toBe(1);
  await kernel.disposeAll();
  expect(probe.active).toBe(0);
  expect(kernel.hasBeforeRunHooks).toBe(false);
});

test("disable during asynchronous enable discards setup without publishing a stale loaded event", async () => {
  const {kernel,host,probe,loaded} = await gatedHost();
  await host.saveAndReloadPlugin("gated.ts",localPlugin("gated"));
  await host.setPluginEnabled("gated",false);
  await writeFile(join(tempDir,"gated.ts"),gatedSource);
  loaded.length = 0;
  const enabling = host.setPluginEnabled("gated",true);
  await probe.started.promise;
  const disabling = host.setPluginEnabled("gated",false);
  probe.release.resolve();
  const [,off] = await Promise.all([enabling,disabling]);
  expect(off.status).toBe("disabled");
  expect(loaded).toEqual([]);
  expect(host.isDisabled("gated")).toBe(true);
  expect(kernel.listPlugins().find(p=>p.name==="gated")?.status).toBe("disabled");
  expect(probe.active).toBe(0);
  expect(kernel.hasBeforeRunHooks).toBe(false);
  await kernel.disposeAll();
});

test("save with watch active mounts once even when setup outlasts the debounce window", async () => {
  const {kernel,host,probe,loaded} = await gatedHost(true);
  try {
    const saving = host.saveAndReloadPlugin("gated.ts",gatedSource);
    await probe.started.promise;
    await Bun.sleep(200);
    probe.release.resolve();
    await saving;
    await Bun.sleep(180);
    expect(loaded).toEqual(["gated"]);
    await writeFile(join(tempDir,"gated.ts"),localPlugin("external"));
    for (let i=0;i<100 && !kernel.getService("external");i++) await Bun.sleep(10);
    expect(loaded).toEqual(["gated","external"]);
    expect(probe.active).toBe(0);
  } finally { probe.release.resolve(); await host.stopWatch(); await kernel.disposeAll(); }
});

test("real SQLite write failure preserves memory and queue liveness", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-setting-failure-"));
  const path = join(tempDir,"settings.sqlite");
  const kernel = new VidecyKernel();
  const store = new SessionStore(path);
  const db = new Database(path);
  const host = new PluginHost(kernel,tempDir,store);
  try {
    await host.saveAndReloadPlugin("demo.ts",localPlugin("demo"));
    await host.setPluginConfig("demo",{value:"old"});
    db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON kv_settings BEGIN SELECT RAISE(ABORT, 'blocked write'); END");
    await expect(host.setPluginEnabled("demo",false)).rejects.toThrow("blocked write");
    expect(host.isDisabled("demo")).toBe(false);
    await expect(host.setPluginConfig("demo",{value:"bad"})).rejects.toThrow("blocked write");
    expect(host.getPluginConfig("demo")).toEqual({value:"old"});
    expect(kernel.getService("demo")).toBe("old");
    db.exec("DROP TRIGGER reject_write");
    await host.setPluginEnabled("demo",false);
    expect(kernel.getService("demo")).toBeUndefined();
  } finally { db.close(); store.close(); await kernel.disposeAll(); }
});

test("watch deletion clears settings even when the deleted file is disabled", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-watch-delete-"));
  const store = new SessionStore(join(tempDir,"db.sqlite"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel,tempDir,store);
  try {
    await host.saveAndReloadPlugin("gone.ts",localPlugin("gone"));
    await host.setPluginConfig("gone",{value:42});
    await host.setPluginEnabled("gone",false);
    host.startWatch();
    await unlink(join(tempDir,"gone.ts"));
    for (let i=0;i<100 && kernel.listPlugins().length;i++) await Bun.sleep(10);
    expect(kernel.listPlugins()).toEqual([]);
    expect(host.isDisabled("gone")).toBe(false);
    expect(host.listPluginConfigs()).toEqual({});
    expect(store.getSetting("plugins:disabled")).toEqual([]);
    expect(store.getSetting("plugins:configs")).toEqual({});
  } finally { await host.stopWatch(); store.close(); await kernel.disposeAll(); }
});

test("watch notifications queued behind consecutive slow saves do not reload the latest source twice", async () => {
  const {kernel,host,loaded} = await gatedHost(true);
  try {
    const source = 'export default {name:"pair", async setup(){ await Bun.sleep(180); }}';
    await Promise.all([
      host.saveAndReloadPlugin("pair.ts",source),
      host.saveAndReloadPlugin("pair.ts",source + "\n"),
    ]);
    await Bun.sleep(300);
    expect(loaded).toEqual(["pair","pair"]);
  } finally { await host.stopWatch(); await kernel.disposeAll(); }
});

test("module identity and dependencies are read once and a throwing getter is isolated per file", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-snapshot-"));
  const kernel = new VidecyKernel();
  await kernel.mountPlugin({name:"core:backends", setup(ctx) { ctx.provideService("existing", 1); }});
  const host = new PluginHost(kernel,tempDir);
  await writeFile(join(tempDir,"a.ts"),'export default {name:"bad",get dependencies(){throw Error("bad getter")},setup(){}}');
  await writeFile(join(tempDir,"b.ts"),`let reads=0;
    const plugin = {name:"stable",get dependencies() {
      if (++reads > 1) throw Error("reread");
      return ["core:backends"];
    },setup(ctx) { plugin.name="core:backends"; ctx.provideService("fresh",ctx.pluginName); }};
    export default plugin;`);
  await writeFile(join(tempDir,"c.ts"),localPlugin("healthy"));
  const results = await host.init(false);
  expect(results.find(p=>p.filePath?.endsWith("/a.ts"))?.error).toContain("bad getter");
  expect(kernel.getService("healthy")).toBe(true);
  expect(kernel.getService("fresh")).toBe("stable");
  expect(kernel.listPlugins().find(p=>p.name==="stable")?.dependencies).toEqual(["core:backends"]);
  await host.deletePlugin("b.ts");
  expect(kernel.getService("fresh")).toBeUndefined();
  expect(kernel.getService("existing")).toBe(1);
  await kernel.disposeAll();
});

test("duplicate files and fallback names cannot overwrite or unmount the owner", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-owner-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel,tempDir);
  await writeFile(join(tempDir,"a.ts"),localPlugin("shared"));
  await writeFile(join(tempDir,"shared.ts"),'export default {name:"shared",setup(ctx){ctx.provideService("intruder",1)}}');
  const results = await host.init(false);
  expect(results.find(p=>p.filePath?.endsWith("/shared.ts"))?.error).toMatch(/duplicate|conflict/i);
  expect(kernel.getService("intruder")).toBeUndefined();
  await host.saveAndReloadPlugin("shared.ts","export default {");
  await host.deletePlugin("shared.ts");
  expect(kernel.getService("shared")).toBe(true);
  expect(kernel.listPlugins()).toMatchObject([{name:"shared",status:"loaded",filePath:join(tempDir,"a.ts")}]);
  const conflict = await host.saveAndReloadPlugin("other.ts",localPlugin("shared"),{rollbackOnError:true});
  expect(conflict.rolledBack).toBe(true);
  expect(kernel.getService("shared")).toBe(true);
  await kernel.disposeAll();
});

test("rollback preserves external edits during setup for new and existing files", async () => {
  const {kernel,host,probe} = await gatedHost();
  for (const existing of [false,true]) {
    probe.started = Promise.withResolvers<void>();
    probe.release = Promise.withResolvers<void>();
    if (existing) await host.saveAndReloadPlugin("gated.ts",localPlugin("gated"));
    const saving = host.saveAndReloadPlugin("gated.ts",gatedSource.replace("ctx.onBeforeRun(() => {});",'throw Error("broken");'),
      {rollbackOnError:true});
    await probe.started.promise;
    const external = localPlugin("gated").replace("?? true",'?? "external"');
    await writeFile(join(tempDir,"gated.ts"),external);
    probe.release.resolve();
    const result = await saving;
    expect(result.rolledBack).toBe(false);
    expect((await host.readPluginSource("gated.ts")).source).toBe(external);
    expect(kernel.getService("gated")).toBe("external");
    await host.deletePlugin("gated.ts");
  }
  await kernel.disposeAll();
});

test("watch rename retains SQLite settings and disabled state across restart", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-rename-"));
  const db = join(tempDir,"db.sqlite");
  const kernel = new VidecyKernel();
  const store = new SessionStore(db);
  const host = new PluginHost(kernel,tempDir,store);
  const {rename} = await import("node:fs/promises");
  const newPath = join(tempDir,"renamed.ts");
  try {
    await host.saveAndReloadPlugin("original.ts",localPlugin("same"));
    await host.setPluginConfig("same",{value:12});
    await host.setPluginEnabled("same",false);
    host.startWatch();
    await rename(join(tempDir,"original.ts"),newPath);
    for (let i=0;i<100 && !kernel.listPlugins().some(p=>p.filePath===newPath);i++) await Bun.sleep(10);
    await Bun.sleep(180);
    expect(kernel.listPlugins()).toMatchObject([{name:"same",filePath:newPath,status:"disabled"}]);
    expect(kernel.getService("same")).toBeUndefined();
    expect(host.isDisabled("same")).toBe(true);
    expect(host.getPluginConfig("same")).toEqual({value:12});
  } finally { await host.stopWatch(); await kernel.disposeAll(); store.close(); }
  const reopened = new SessionStore(db);
  const next = new PluginHost(kernel,tempDir,reopened);
  try {
    expect((await next.init(false))[0].status).toBe("disabled");
    await next.setPluginEnabled("same",true);
    expect(kernel.getService("same")).toBe(12);
  } finally { await kernel.disposeAll(); reopened.close(); }
});

test("failed second settings write during deletion restores source, scope and both SQLite keys", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-delete-atomic-"));
  const path = join(tempDir,"db.sqlite");
  const kernel = new VidecyKernel();
  const store = new SessionStore(path);
  const db = new Database(path);
  const host = new PluginHost(kernel,tempDir,store);
  const source = localPlugin("keep");
  try {
    await host.saveAndReloadPlugin("keep.ts",source);
    await host.setPluginConfig("keep",{value:"saved"});
    db.exec("CREATE TRIGGER fail_config BEFORE INSERT ON kv_settings WHEN NEW.key='plugins:configs' BEGIN SELECT RAISE(ABORT,'no config'); END");
    for (const disabled of [false,true]) {
      if (disabled) await host.setPluginEnabled("keep",false);
      await expect(host.deletePlugin("keep.ts")).rejects.toThrow("no config");
      expect((await host.readPluginSource("keep.ts")).source).toBe(source);
      expect((await host.listPluginFiles())[0].pluginName).toBe("keep");
      expect(host.isDisabled("keep")).toBe(disabled);
      expect(host.getPluginConfig("keep")).toEqual({value:"saved"});
      expect(store.getSetting("plugins:disabled") ?? []).toEqual(disabled ? ["keep"] : []);
      expect(store.getSetting("plugins:configs")).toEqual({keep:{value:"saved"}});
      expect(kernel.listPlugins()[0].status).toBe(disabled ? "disabled" : "loaded");
      expect(kernel.getService("keep")).toBe(disabled ? undefined : "saved");
    }
  } finally { db.close(); await kernel.disposeAll(); store.close(); }
});

test("failed disable during reload does not cancel a valid setup or lose its scope", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-disable-failure-"));
  const path = join(tempDir,"db.sqlite");
  const kernel = new VidecyKernel();
  const store = new SessionStore(path);
  const db = new Database(path);
  const host = new PluginHost(kernel,tempDir,store);
  const probe = {active:0,peak:0,started:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()};
  await kernel.mountPlugin({name:"control",setup(ctx) { ctx.provideService("probe",probe); }});
  try {
    await host.saveAndReloadPlugin("gated.ts",localPlugin("gated"));
    db.exec("CREATE TRIGGER reject_disable BEFORE INSERT ON kv_settings WHEN NEW.key='plugins:disabled' BEGIN SELECT RAISE(ABORT,'no disable'); END");
    const saving = host.saveAndReloadPlugin("gated.ts",gatedSource);
    await probe.started.promise;
    const disabling = host.setPluginEnabled("gated",false);
    probe.release.resolve();
    await expect(disabling).rejects.toThrow("no disable");
    expect((await saving).status.status).toBe("loaded");
    expect(host.isDisabled("gated")).toBe(false);
    expect(probe.active).toBe(1);
    expect(kernel.hasBeforeRunHooks).toBe(true);
  } finally { probe.release.resolve(); db.close(); store.close(); await kernel.disposeAll(); }
});

test("config queued between reload and disable receives the committed disabled status", async () => {
  const {kernel,host,probe} = await gatedHost();
  try {
    await host.saveAndReloadPlugin("gated.ts",localPlugin("gated"));
    const reload = host.saveAndReloadPlugin("gated.ts",gatedSource);
    await probe.started.promise;
    const config = host.setPluginConfig("gated",{value:"saved"});
    const disable = host.setPluginEnabled("gated",false);
    probe.release.resolve();
    const [,saved,off] = await Promise.all([reload,config,disable]);
    expect(saved).toMatchObject({name:"gated",status:"disabled"});
    expect(saved).toEqual(off);
    expect(host.getPluginConfig("gated")).toEqual({value:"saved"});
    expect(probe.active).toBe(0);
  } finally { probe.release.resolve(); await host.stopWatch(); await kernel.disposeAll(); }
});

test("verifyPluginSource isolates a replacement, snapshots getters and disposes its temporary scope", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-draft-"));
  const kernel = new VidecyKernel();
  const store = new SessionStore(":memory:");
  const dir = join(tempDir, "plugins");
  const host = new PluginHost(kernel, dir, store);
  const marker = join(tempDir, "disposed");
  await host.init();
  try {
    await kernel.mountPlugin({ name: "provider", setup(ctx) {
      ctx.provideService("live", true);
      ctx.registerBackend({id:"live", name:"live", description:"", kind:"local", available:()=>true, async run() {}});
    }});
    const source = localPlugin("demo");
    await host.saveAndReloadPlugin("demo.ts", source);
    await host.setPluginConfig("demo", {value:"saved"});
    const before = kernel.listPlugins();
    const events: string[] = [];
    for (const key of ["plugin:loaded", "plugin:unloaded", "plugin:error", "plugin:disabled"] as const) {
      kernel.on(key, event => events.push(event.name));
    }
    const result = await host.verifyPluginSource(" demo.ts ", `
      let reads = 0;
      export default {
        get name() { if (++reads > 1) throw Error("second read"); return "demo" },
        description: "original", dependencies: ["provider"],
        setup(ctx) {
          if (ctx.getService("live") || ctx.kernel.getBackend("live")) throw Error("live state exposed");
          this.description = "mutated";
          this.dependencies.push("mutated");
          ctx.registerCommand({name:ctx.getConfig().command, run:()=>"ok"});
          ctx.registerBackend({id:"test", available:()=>true});
          ctx.registerPreset({id:"edit"});
          ctx.registerWidget({id:"view"});
          ctx.effect(() => () => Bun.write(${JSON.stringify(marker)}, import.meta.dir));
        }
      }`, {config:{command:"draft"}});
    expect(result).toMatchObject({
      ok:true, pluginName:"demo", description:"original", dependencies:["provider"], disposablesCount:5,
      capabilities:{commands:["draft"], backends:["test"], presets:["edit"], widgets:["view"]},
    });
    expect(result.missingDependencies).toBeUndefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    const path = await Bun.file(marker).text();
    expect(path.startsWith(join(tmpdir(),"videcy-verify-"))).toBe(true);
    await expect(readdir(path)).rejects.toMatchObject({code:"ENOENT"});
    expect((await host.verifyPluginSource("demo.ts", "export default {")).ok).toBe(false);
    expect(events).toEqual([]);
    expect(kernel.listPlugins()).toEqual(before);
    expect(kernel.listCommands()).toEqual([]);
    expect(kernel.getService("demo")).toBe("saved");
    expect(await readdir(dir)).toEqual(["demo.ts"]);
    expect((await host.readPluginSource("demo.ts")).source).toBe(source);
    expect(store.getSetting("plugins:configs")).toEqual({demo:{value:"saved"}});
    expect(store.getSetting("plugins:disabled")).toBeNull();
  } finally { await host.stopWatch(); await kernel.disposeAll(); store.close(); }
});

test("verifyPluginSource rejects invalid exports, config, setup and disposal errors", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-invalid-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  for (const filename of ["", "x.txt", "x.d.ts", "../a.ts", "_x.js", ".x.ts"]) {
    expect(await host.verifyPluginSource(filename, localPlugin("x"))).toMatchObject({
      ok:false, error:expect.stringContaining("Invalid plugin filename"),
      capabilities:{commands:[], presets:[], widgets:[], backends:[]},
    });
  }
  for (const [source, error] of [
    ["export default {", /.+/],
    ["export default {}", /name/i],
    [localPlugin("core:x"), /core:/],
    ['export default {name:"x"}', /setup/],
    ['export default {name:"x", description:1, setup(){}}', /description/],
    ['export default {name:"x", dependencies:[" "], setup(){}}', /dependencies/],
    ['export default {get name(){throw Error("getter failed")}}', /^getter failed$/],
    ['export default {name:"x", setup(){throw Error("bad setup")}}', /^bad setup$/],
    ['export default {name:"x", setup(ctx){ctx.effect(()=>()=>{throw Error("bad cleanup")})}}', /^Dispose failed: bad cleanup$/],
    ['export default {name:"x", setup(ctx){ctx.effect(()=>()=>new Promise(()=>{}))}}', /^Dispose failed: .*timed out/],
  ] as const) {
    const result = await host.verifyPluginSource("x.ts", source);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(error);
  }
  for (const config of [null, [], {bad:NaN}, {bad:()=>0}]) {
    await expect(host.verifyPluginSource("x.ts","",{config})).rejects.toMatchObject({status:400});
  }
  expect(kernel.listPlugins()).toEqual([]);
  expect(await readdir(tempDir)).toEqual([]);
  await host.stopWatch();
  await expect(host.verifyPluginSource("x.ts","")).rejects.toMatchObject({status:503});
});

test("verifyPluginSource warns once per unavailable dependency and rejects live transitive cycles", async () => {
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, "unused");
  try {
    await kernel.mountPlugin({name:"a", setup() {}});
    await kernel.mountPlugin({name:"b", dependencies:["a"], setup() {}});
    await kernel.mountPlugin({name:"c", dependencies:["b"], setup() {}});
    await kernel.markPluginDisabled("off");
    kernel.recordPluginError("bad", undefined, "failed");
    const verify = (...deps: string[]) => host.verifyPluginSource("a.ts", localPlugin("a", deps));
    expect(await verify("off","absent","off","bad")).toMatchObject({
      ok:true, missingDependencies:["off","absent","bad"],
    });
    expect(await verify("a")).toMatchObject({ok:false, error:expect.stringMatching(/itself/)});
    expect(await verify("c")).toMatchObject({ok:false, error:expect.stringMatching(/circular/i)});
  } finally { await kernel.disposeAll(); }
});

test("verify resolves sibling and nested imports without replacing the saved plugin or removing helpers", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-imports-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel,tempDir);
  const original = localPlugin("live");
  const helper = 'export const prefix = "sibling"';
  const nested = 'export const suffix = "nested"';
  await writeFile(join(tempDir,"live.ts"),original);
  await writeFile(join(tempDir,"_helper.ts"),helper);
  await Bun.write(join(tempDir,"lib","nested.ts"),nested);
  await host.init(false);
  try {
    const before = kernel.listPlugins();
    const result = await host.verifyPluginSource("live.ts",`
      import {prefix} from "./_helper";
      import {suffix} from "./lib/nested";
      export default {name:"live",setup(ctx){ctx.registerCommand({name:prefix+"-"+suffix})}};
    `);
    expect(result).toMatchObject({ok:true,capabilities:{commands:["sibling-nested"]}});
    expect(kernel.listPlugins()).toEqual(before);
    expect(kernel.listCommands()).toEqual([]);
    expect((await host.readPluginSource("live.ts")).source).toBe(original);
    expect(await Bun.file(join(tempDir,"_helper.ts")).text()).toBe(helper);
    expect(await Bun.file(join(tempDir,"lib","nested.ts")).text()).toBe(nested);
  } finally { await kernel.disposeAll(); }
});

test("verify evicts only its own temporary modules on success and failure", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-cache-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel,tempDir);
  const cached = () => Object.keys(require.cache).filter(key => key.includes("videcy-verify-"));
  await host.saveAndReloadPlugin("keep.ts",localPlugin("keep"));
  try {
    const live = Object.keys(require.cache).find(key => key.startsWith(join(tempDir,"keep.ts")));
    expect(live).toBeDefined();
    const before = cached();
    for (const [source, ok] of [
      [localPlugin("ok"), true],
      ['export default {name:"bad",setup(){throw Error("fail")}}', false],
      ["export default {", false],
    ] as const) {
      const result = await host.verifyPluginSource("draft file.ts",source);
      expect(result.ok).toBe(ok);
      expect(cached()).toEqual(before);
      expect(Object.keys(require.cache)).toContain(live!);
    }
  } finally { await kernel.disposeAll(); }
});

for (const phase of ["setup","available"]) {
  test(`verify times out pending ${phase}, releases effects and removes its module and directory`, async () => {
    tempDir = await mkdtemp(join(tmpdir(),"videcy-pending-"));
    const host = new PluginHost(new VidecyKernel(),tempDir);
    const marker = join(tempDir,"disposed");
    const gateFile = join(tempDir,"_gate.mjs");
    await writeFile(gateFile,"export const gate = Promise.withResolvers();");
    const {gate} = await import(gateFile);
    const source = `
      import {gate} from ${JSON.stringify(gateFile)};
      export default {name:"pending",setup(ctx){
        ctx.effect(() => () => Bun.write(${JSON.stringify(marker)},import.meta.dir));
        ${phase === "setup" ? "return gate.promise;" : 'ctx.registerBackend({id:"stuck",available:()=>gate.promise});'}
      }};
    `;
    const guard = setTimeout(() => gate.resolve(true), 1000);
    try {
      const result = await host.verifyPluginSource("pending.ts",source,{timeoutMs:40});
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/timed out.*40ms/i);
      const path = await Bun.file(marker).text();
      await expect(readdir(path)).rejects.toMatchObject({code:"ENOENT"});
      expect(Object.keys(require.cache).some(key => key.startsWith(path + "/"))).toBe(false);
      gate.reject(Error("late rejection"));
      await Bun.sleep(0);
    } finally { clearTimeout(guard); gate.resolve(true); }
  });
}

test("verify snapshots nested config before the caller can change it", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-config-"));
  const host = new PluginHost(new VidecyKernel(),tempDir);
  const config = {nested:{name:"initial"}};
  const pending = host.verifyPluginSource("config.ts",`export default {
    name:"config",setup(ctx){ctx.registerCommand({name:ctx.getConfig().nested.name})}
  }`,{config});
  config.nested.name = "modified";
  expect(await pending).toMatchObject({ok:true,capabilities:{commands:["initial"]}});
});

test("verify copies helpers so draft mutations and writes stay isolated and later edits are fresh", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-copy-"));
  const dir = join(tempDir,"plugins");
  const helper = join(dir,"_helper.ts");
  const data = join(dir,"nested","data.txt");
  await Bun.write(helper,'export const state = {value:"first"};');
  await Bun.write(data,"original");
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel,dir);
  await host.saveAndReloadPlugin("live.ts",`
    import {state} from "./_helper";
    export default {name:"live", setup(ctx){ctx.provideService("state",state)}};
  `);
  const source = `
    import {state} from "./_helper";
    export default {name:"draft",async setup(ctx){
      ctx.registerCommand({name:state.value});
      state.value = "mutated";
      await Bun.write(import.meta.dir + "/nested/data.txt","changed");
      await Bun.write(import.meta.dir + "/_helper.ts","changed");
    }};
  `;
  try {
    for (const version of ["first","second"]) {
      const content = `export const state = {value:"${version}"};`;
      await writeFile(helper,content);
      const result = await host.verifyPluginSource("live.ts",source);
      expect(result).toMatchObject({ok:true,capabilities:{commands:[version]}});
      expect(kernel.getService("state")).toEqual({value:"first"});
      expect(await Bun.file(helper).text()).toBe(content);
      expect(await Bun.file(data).text()).toBe("original");
    }
  } finally { await kernel.disposeAll(); }
});

test("verify preserves the plugin folder and recursively copies parent imports and re-exports", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-parent-"));
  const dir = join(tempDir,"custom-plugins");
  const host = new PluginHost(new VidecyKernel(),dir);
  await Bun.write(join(dir,"_entry.ts"),'export {tag} from "../shared";');
  await Bun.write(join(tempDir,"shared.ts"),'export {tag} from "./lib/tag.mjs";');
  await Bun.write(join(tempDir,"lib/tag.mjs"),'import data from "./data.json"; export const tag=data.tag;');
  await Bun.write(join(tempDir,"lib/data.json"),'{"tag":"parent"}');
  await Bun.write(join(tempDir,"unrelated.ts"),"export default {}");
  const result = await host.verifyPluginSource("draft.ts",`
    import {tag} from "./_entry";
    import {tag as direct} from "../shared";
    import {basename} from "node:path";
    export default {name:"parent",async setup(ctx){
      if (await Bun.file(import.meta.dir + "/../unrelated.ts").exists()) throw Error("copied unrelated module");
      await Bun.write(import.meta.dir + "/../lib/data.json","modified");
      ctx.registerCommand({name:[basename(import.meta.dir),tag,direct].join("-")});
    }};
  `);
  expect(result).toMatchObject({ok:true,capabilities:{commands:["custom-plugins-parent-parent"]}});
  expect(await Bun.file(join(tempDir,"lib/data.json")).text()).toBe('{"tag":"parent"}');
});

test("verify times out top-level await and evicts late successful and rejected imports", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-tla-"));
  const host = new PluginHost(new VidecyKernel(),join(tempDir,"plugins"));
  for (const late of ["resolve","reject"]) {
    const gateFile = join(tempDir,late + ".mjs");
    await writeFile(gateFile,"export const gate = Promise.withResolvers(); export const probe = {};");
    const {gate,probe} = await import(gateFile);
    const guard = setTimeout(() => gate.resolve(),1000);
    try {
      const result = await host.verifyPluginSource("await.ts",`
        import {gate,probe} from ${JSON.stringify(gateFile)};
        probe.dir = import.meta.dir;
        try { await gate.promise; } finally { probe.finished = true; }
        export default {name:"late",setup(){probe.mounted=true}};
      `,{timeoutMs:40});
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/import.*timed out.*40ms/i);
      expect(probe.finished).toBeUndefined();
      const root = join(probe.dir,"..");
      await expect(readdir(root)).rejects.toMatchObject({code:"ENOENT"});
      const cached = () => Object.keys(require.cache).filter(key => key.startsWith(root + "/"));
      expect(cached()).toEqual([]);
      if (late === "resolve") gate.resolve();
      else gate.reject(Error("late failure"));
      await Bun.sleep(10);
      expect(probe.finished).toBe(true);
      expect(probe.mounted).toBeUndefined();
      expect(cached()).toEqual([]);
    } finally { clearTimeout(guard); gate.resolve(); }
  }
});

test("verify reports both the setup failure and rollback disposal timeout", async () => {
  tempDir = await mkdtemp(join(tmpdir(),"videcy-rollback-"));
  const host = new PluginHost(new VidecyKernel(),tempDir);
  const result = await host.verifyPluginSource("failed.ts",`
    export default {name:"failed",setup(ctx){
      ctx.effect(()=>()=>new Promise(()=>{}));
      throw Error("setup exploded");
    }};
  `);
  expect(result.ok).toBe(false);
  expect(result.error).toContain("setup exploded");
  expect(result.error).toMatch(/Dispose failed: .*timed out after 1000ms/);
});

test("verify reports capabilities.routes without polluting live kernel", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-verify-routes-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  const result = await host.verifyPluginSource("ext-route.ts", `
    export default {
      name: "ext-route",
      setup(ctx) {
        ctx.registerRoute({ method: "GET", path: "/ping", handler: () => new Response("pong") });
        ctx.registerRoute({ method: "POST", path: "/echo", handler: () => new Response("echo") });
      },
    };
  `);
  expect(result.ok).toBe(true);
  expect(result.capabilities.routes).toEqual([
    "GET /api/ext/ext-route/ping",
    "POST /api/ext/ext-route/echo",
  ]);
  expect(kernel.listRoutes()).toEqual([]);
  await kernel.disposeAll();
});

test("verifyDirectoryPlugin enforces self-dependency, circular-dependency, and missingDependencies parity with verifyPluginSource", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "videcy-dir-verify-deps-"));
  const kernel = new VidecyKernel();
  const host = new PluginHost(kernel, tempDir);
  try {
    // 1. Self-dependency must be rejected
    const selfDep = await host.verifyDirectoryPlugin(
      "self-dep",
      { name: "user:self-dep", entry: "index.ts", scope: "on-demand" },
      {
        "index.ts": `export default { name: "user:self-dep", dependencies: ["user:self-dep"], setup() {} };`,
      },
    );
    expect(selfDep.ok).toBe(false);
    expect(selfDep.error).toContain("cannot depend on itself");

    // 2. Transitive circular dependency against a live loaded plugin must be rejected
    await kernel.mountPlugin({
      name: "user:live-a",
      dependencies: [],
      setup() {},
    });
    await kernel.mountPlugin({
      name: "user:live-b",
      dependencies: ["user:live-a"],
      setup() {},
    });
    // Now verify a replacement for user:live-a that depends on user:live-b -> cycle!
    const cycle = await host.verifyDirectoryPlugin(
      "live-a",
      { name: "user:live-a", entry: "index.ts", scope: "on-demand" },
      {
        "index.ts": `export default { name: "user:live-a", dependencies: ["user:live-b"], setup() {} };`,
      },
    );
    expect(cycle.ok).toBe(false);
    expect(cycle.error).toContain("Circular dependency");

    // 3. Missing dependency must be reported in missingDependencies while still verifying capabilities
    const missing = await host.verifyDirectoryPlugin(
      "needs-missing",
      { name: "user:needs-missing", entry: "index.ts", scope: "on-demand" },
      {
        "index.ts": `export default {
          name: "user:needs-missing",
          dependencies: ["user:not-loaded"],
          setup(ctx) { ctx.registerCommand({ name: "dir-cmd", description: "cmd", run: () => "ok" }); },
        };`,
      },
    );
    expect(missing.ok).toBe(true);
    expect(missing.missingDependencies).toEqual(["user:not-loaded"]);
    expect(missing.capabilities.commands).toEqual(["dir-cmd"]);
    expect(kernel.listCommands()).toEqual([]);

    // 4. Stateful name getter must be read strictly once (cannot bypass manifest.name check)
    const stateful = await host.verifyDirectoryPlugin(
      "stateful-name",
      { name: "user:stateful-name", entry: "index.ts", scope: "on-demand" },
      {
        "index.ts": `let reads = 0; export default { get name() { return ++reads === 1 ? "user:stateful-name" : "user:spoofed"; }, setup() {} };`,
      },
    );
    expect(stateful.ok).toBe(true);
    expect(stateful.pluginName).toBe("user:stateful-name");

    // 5. Prompt directory plugin verifies cleanly through the unified lifecycle
    const promptDir = await host.verifyDirectoryPlugin(
      "prompt-only",
      { name: "user:prompt-only", entry: "prompt.md", scope: "mode" },
      { "prompt.md": "You are a concise reviewer." },
    );
    expect(promptDir.ok).toBe(true);
    expect(promptDir.pluginName).toBe("user:prompt-only");
    expect(promptDir.capabilities.presets.length).toBe(1);
  } finally {
    await kernel.disposeAll();
  }
});
