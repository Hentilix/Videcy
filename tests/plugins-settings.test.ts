import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, linkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BUILTIN_PLUGIN_FILES, isBuiltinPluginFile } from "../src/core/plugin-host";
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
test("protected plugin files and verified config schema survive mount and toggles", async () => {
  for (const file of await Array.fromAsync(new Bun.Glob("*.ts").scan("plugins"))) {
    for (const method of ["DELETE", "PUT"]) await api("plugins/file/" + file, method, { source: "" }, 403);
  }
  const source =
    'export default {name:"user:demo",configSchema:[{type:"boolean",key:"on",label:"On"}],setup(ctx){ctx.registerCommand({name:"demo",description:"demo",run(){return "ok"}})}}';
  const verify = (source: string) => api("plugins/verify", "POST", { source, filename: "demo.ts" });
  expect((await verify("export default {")).ok).toBe(false);
  expect(existsSync(join(dir, "plugins/demo.ts"))).toBe(false);
  expect((await verify(source)).ok).toBe(true);
  await api("plugins/file/demo.ts", "PUT", { source });
  expect((await api("plugins")).plugins.find((p: any) => p.name === "user:demo").configSchema[0].key).toBe("on");
  for (const enabled of [false, true]) {
    await api("plugins/user%3Ademo/enabled", "PUT", { enabled });
    expect(app.kernel.listCommands().some((c) => c.name === "demo")).toBe(enabled);
  }
  await api("plugins/file/demo.ts", "DELETE");
  expect(existsSync(join(dir, "plugins/demo.ts"))).toBe(false);
});

test("PluginHost cannot overwrite a builtin through a file alias", async () => {
  const target = join(dir, "plugins/memory.ts");
  await Bun.write(target, Bun.file("plugins/memory.ts"));
  const original = await Bun.file(target).text();
  symlinkSync(target, join(dir, "plugins/alias.ts"));
  linkSync(target, join(dir, "plugins/shared.ts"));
  for (const alias of ["alias.ts", "shared.ts"]) {
    await expect(app.pluginHost.saveAndReloadPlugin(alias, "export default {}")).rejects.toMatchObject({ status: 403 });
    expect(await Bun.file(target).text()).toBe(original);
  }
});

test("PluginHost rejects writes and deletes for all builtins including legacy Forge configurations", async () => {
  const names = (await Array.fromAsync(new Bun.Glob("*.ts").scan("plugins"))).sort();
  expect([...BUILTIN_PLUGIN_FILES].sort()).toEqual(names);
  expect(isBuiltinPluginFile("Remote-Hosts.TS")).toBe(true);
  expect(isBuiltinPluginFile("plugins/MEMORY.ts")).toBe(true);
  expect(isBuiltinPluginFile("plugins\\MEMORY.ts")).toBe(true);
  expect(isBuiltinPluginFile("custom-user.ts")).toBe(false);
  expect(isBuiltinPluginFile("")).toBe(false);
  for (const name of names) {
    await expect(app.pluginHost.saveAndReloadPlugin(name, "export default {}")).rejects.toMatchObject({ status: 403 });
    await expect(app.pluginHost.deletePlugin(name)).rejects.toMatchObject({ status: 403 });
  }
  const filename = join(dir, "plugins/slash-commands.ts");
  await Bun.write(filename, Bun.file("plugins/slash-commands.ts"));
  await Bun.write(join(dir, "plugins/plugin-forge.ts"), Bun.file("plugins/plugin-forge.ts"));
  const original = await Bun.file(filename).text();
  app.store.setSetting("plugins:configs", { "user:plugin-forge": { enabled: true, allowOverwriteBuiltin: true } });
  await app.close();
  app = await start();
  const listing = await app.kernel.callTool(
    "plugin_forge_list",
    { includeTemplate: false },
    { sessionId: "s", cwd: dir, signal: new AbortController().signal },
  );
  expect(listing.isError).toBe(false);
  expect(JSON.parse(listing.output).protectedFiles).toEqual(names);
  const protectedCompactor = await app.kernel.callTool(
    "plugin_forge_install",
    { filename: "command-compactor.ts", source: 'export default {name:"user:command-compactor",setup(){}}' },
    { sessionId: "s", cwd: dir, signal: new AbortController().signal },
  );
  expect(protectedCompactor.isError).toBe(true);
  expect(protectedCompactor.output).toContain("protected built-in");
  expect(existsSync(join(dir, "plugins/command-compactor.ts"))).toBe(false);
  const result = await app.kernel.callTool(
    "plugin_forge_install",
    {
      filename: "slash-commands.ts",
      source: 'export default {name:"user:slash-commands",setup(){}}',
    },
    { sessionId: "s", cwd: dir, signal: new AbortController().signal },
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("protected built-in");
  expect(await Bun.file(filename).text()).toBe(original);
});

test("plugin catalog publishes metadata and live hooks without embedding README or code", async () => {
  const source = `export default {name:"sample", displayName:"Sample", author:"A", category:"local", icon:"edit",
    version:"2.3", links:{docs:"https://example.org",issues:3}, readme:"# Guide",
    setup(ctx){ctx.onBeforeRun(()=>{}, 12);ctx.onAfterRun(()=>{}, 42)}}`;
  await api("plugins/file/sample.ts", "PUT", { source });
  const listing = await api("plugins");
  expect(listing.appVersion).toBe((await Bun.file("package.json").json()).version);
  expect(listing.plugins.find((p: any) => p.name === "core:backends")).toMatchObject({
    sourceType: "core", author: "Videcy", version: listing.appVersion, hasReadme: false,
  });
  const sample = listing.plugins.find((p: any) => p.name === "sample");
  expect(sample).toMatchObject({ displayName: "Sample", author: "A", category: "local", icon: "edit",
    version: "2.3", filename: "sample.ts", sourceType: "user-file", hasReadme: true });
  expect(sample.links).toEqual({ docs: "https://example.org" });
  expect(sample).not.toHaveProperty("readme");
  expect(listing.hooks.filter((h: any) => h.pluginName === "sample")).toEqual([
    { pluginName: "sample", stage: "beforeRun", priority: 12 },
    { pluginName: "sample", stage: "afterRun", priority: 42 },
  ]);
  const read = () => api("plugins/sample/readme");
  expect(await read()).toEqual({ readme: "# Guide", source: "metadata" });
  await Bun.write(join(dir, "plugins/sample.md"), "short");
  expect(await read()).toEqual({ readme: "short", source: "file" });
  const doc = join(dir, "plugins/sample.README.md");
  await Bun.write(doc, "preferred");
  expect(await read()).toEqual({ readme: "preferred", source: "file" });
  await Bun.write(doc, "x".repeat(65537));
  await api("plugins/sample/readme", "GET", undefined, 403);
  rmSync(doc);
  symlinkSync(join(dir, "db"), doc);
  await api("plugins/sample/readme", "GET", undefined, 403);
  expect((await api("plugins")).plugins.find((p: any) => p.name === "sample").hasReadme).toBe(false);
  await api("plugins/sample/enabled", "PUT", { enabled: false });
  expect((await api("plugins/sample/reload", "POST")).status).toMatchObject({ status: "disabled", version: "2.3" });
  expect(app.kernel.listPluginHooks().some(h => h.pluginName === "sample")).toBe(false);
  await api("plugins/sample/enabled", "PUT", { enabled: true });
  await Bun.write(join(dir, "plugins/sample.ts"), source.replace("2.3", "2.4"));
  expect((await api("plugins/sample/reload", "POST")).status.version).toBe("2.4");
  await Bun.write(join(dir, "plugins/sample.ts"), source.replace("ctx.onBeforeRun", 'throw Error("setup failed");ctx.onBeforeRun'));
  expect((await api("plugins/sample/reload", "POST", undefined, 422)).status).toMatchObject({ status: "error", author: "A" });
});

test("disabled reload refreshes disk metadata and inline README without running setup", async () => {
  const file = join(dir, "plugins/paused.ts");
  const source = (version: string, readme?: string) => `export default {
    name:"paused", version:"${version}", readme:${JSON.stringify(readme)},
    setup(ctx){ctx.onBeforeRun(()=>{});ctx.registerCommand({name:"paused",run(){}})}
  }`;
  await api("plugins/file/paused.ts", "PUT", { source: source("1", "Old") });
  await api("plugins/paused/enabled", "PUT", { enabled: false });
  expect(await api("plugins/paused/readme")).toEqual({ readme: "Old", source: "metadata" });
  await Bun.write(file, source("2", "New"));
  const reload = async () => (await api("plugins/paused/reload", "POST")).status;
  expect(await reload()).toMatchObject({ status: "disabled", version: "2", disposablesCount: 0, hasReadme: true });
  expect(await api("plugins/paused/readme")).toEqual({ readme: "New", source: "metadata" });
  expect(app.kernel.listPluginHooks().some(h => h.pluginName === "paused")).toBe(false);
  expect(app.kernel.listCommands().some(c => c.name === "paused")).toBe(false);
  await Bun.write(file, source("3"));
  expect(await reload()).toMatchObject({ status: "disabled", version: "3", disposablesCount: 0, hasReadme: false });
  expect(await api("plugins/paused/readme")).toEqual({ readme: null, source: "none" });
  expect((await api("plugins")).plugins.find((p: any) => p.name === "paused")).toMatchObject({
    version: "3", status: "disabled", hasReadme: false,
  });
});

test("reloading a disabled plugin cannot opt it in by dropping defaultDisabled", async () => {
  const source = 'export default {name:"opt-in",defaultDisabled:true,setup(ctx){ctx.onBeforeRun(()=>{})}}';
  await api("plugins/file/opt-in.ts", "PUT", { source });
  expect(app.pluginHost.isDisabled("opt-in")).toBe(true);
  await Bun.write(join(dir, "plugins/opt-in.ts"), source.replace("defaultDisabled:true", 'version:"2"'));
  expect((await api("plugins/opt-in/reload", "POST")).status).toMatchObject({
    status: "disabled", version: "2", defaultDisabled: false, disposablesCount: 0,
  });
  expect(app.pluginHost.isDisabled("opt-in")).toBe(true);
  expect(app.kernel.listPluginHooks().some(h => h.pluginName === "opt-in")).toBe(false);
  await api("plugins/opt-in/enabled", "PUT", { enabled: true });
  expect(app.kernel.listPluginHooks().some(h => h.pluginName === "opt-in")).toBe(true);
});

test("editor, reload, README and directory deletion use registered plugin paths", async () => {
  const editor = (pluginName: string, status = 200) =>
    api("system/open-editor", "POST", { pluginName, dryRun: true, cwd: "/ignored" }, status);
  await editor("core:backends", 400);
  await editor("../db", 404);
  await api("plugins/core%3Abackends/reload", "POST", undefined, 400);
  await api("plugins/missing/reload", "POST", undefined, 404);
  await api("plugins/..%2Fdb/readme", "GET", undefined, 404);
  expect(await api("plugins/core%3Abackends/readme")).toEqual({ readme: null, source: "none" });
  await api("plugins/file/plain.ts", "PUT", { source: 'export default {name:"plain",setup(){}}' });
  expect(await api("plugins/plain/readme")).toEqual({ readme: null, source: "none" });
  const auto = await editor("plain");
  expect(auto.target).toBe(join(dir, "plugins", auto.editor === "code" ? "plain.ts" : ""));
  await api("settings/agents", "PUT", { externalEditor: "vscode" });
  expect(await editor("plain")).toMatchObject({ target: join(dir, "plugins/plain.ts"), spawned: false });
  const manifest = { name: "guide", entry: "prompt.md", author: "Test", readme: "Inline" };
  const saved = await app.pluginHost.saveDirectoryPlugin("guide", manifest, { "prompt.md": "Secret prompt", "README.md": "Public" });
  expect(await editor("guide")).toMatchObject({ target: saved.dir, cwd: saved.dir });
  const guide = (await api("plugins")).plugins.find((p: any) => p.name === "guide");
  expect(guide).toMatchObject({ sourceType: "user-directory", directorySlug: "guide", author: "Test", protected: false });
  expect(guide).not.toHaveProperty("version");
  expect(await api("plugins/guide/readme")).toEqual({ readme: "Public", source: "file" });
  await app.pluginHost.saveDirectoryPlugin("guide", { ...manifest, entry: "README.md" }, { "README.md": "Secret prompt" });
  expect(await api("plugins/guide/readme")).toEqual({ readme: "Inline", source: "metadata" });
  await api("plugins/dir/..%2Fdb", "DELETE", undefined, 400);
  await api("plugins/dir/unknown", "DELETE", undefined, 403);
  expect(await api("plugins/dir/guide", "DELETE")).toEqual({ ok: true });
  expect(existsSync(saved.dir)).toBe(false);
  await editor("guide", 404);
  const file = join(dir, "plugins/plain.ts");
  rmSync(file);
  symlinkSync(join(dir, "db"), file);
  await editor("plain", 403);
  await api("plugins/plain/readme", "GET", undefined, 403);
});
