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
