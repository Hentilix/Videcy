import { expect, test } from "bun:test";
import { createVidecyApp } from "../src/server/app";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { fixture } from "./phase2-fixture";
import { isCompactionMeta } from "../src/core/context";

test("prune-history rejects negative retention days", async () => {
  await using f = await fixture();
  await f.call("data/prune-history", "POST", { days: -1 }, 400);
});

test("diagnostics ignores blank log lines but reports malformed entries", async () => {
  await using f = await fixture();
  const logs = f.options.cwd + "/logs";
  mkdirSync(logs, { recursive: true });
  const readLogs = async (content: string) => {
    writeFileSync(logs + "/network-requests.log", content);
    return (await f.call("data/diagnostics", "POST")).networkLogs;
  };
  expect(await readLogs("")).toEqual([]);
  expect(await readLogs('{"status":200}\n' + "  \n".repeat(20) + "broken\n")).toEqual([
    { status: 200 }, { invalid: true },
  ]);
});

test("backup, diagnostics, transactional validation, sync, prune and vacuum", async () => {
  const dir = mkdtempSync("/tmp/data5-");
  const open = (name: string) =>
    createVidecyApp({ cwd: dir, pluginsDir: dir + "/plugins", dbPath: dir + "/" + name });
  const a = await open("a"),
    b = await open("b");
  const call = async (
    path: string,
    body: unknown = {},
    status = 200,
    app = a,
    method = path.startsWith("settings") ? "PUT" : "POST",
  ) => {
    const response = await app.fetch(
      new Request("http://localhost/api/" + path, {
        method,
        body: method === "GET" ? undefined : JSON.stringify(body),
      }),
    );
    const data = await response.json();
    expect([response.status, data.error && status === 200 ? data.error : ""]).toEqual([status, ""]);
    return data;
  };
  try {
    const key = crypto.randomUUID();
    await call("settings/secrets/A", { value: key });
    await call("settings/providers/api%3Aopenai", { apiKey: key, customHeaders: { Authorization: key } });
    await call("settings/prompts", { name: "test", title: "Test", content: "Hello" }, 201, a, "POST");
    await call("settings/chat", { historyRetentionDays: 5 });
    await call(
      "settings/custom-themes",
      { id: "phase5", name: "Phase Five", base: "dark", colors: {} },
      201,
      a,
      "POST",
    );
    for (const app of [a, b]) await call("settings/data", { syncEnabled: true, syncDir: dir }, 200, app);
    const session = a.store.createSession({ cwd: dir + "/missing", backendId: "local:echo", title: "private" });
    a.store.appendMessage({ sessionId: session.id, role: "user", content: "chat-" + key });
    const payload = await call("data/export");
    expect(JSON.stringify(payload)).not.toContain(key);
    await call("data/export", { includeSecrets: true }, 400);
    expect(
      JSON.stringify(await call("data/export", { includeSecrets: true, confirmIncludeSecrets: true })),
    ).toContain(key);
    await call("data/import", { payload: { ...payload, schemaVersion: 2 } }, 400);
    await call("data/import", { payload: { ...payload, bad: JSON.parse('{"__proto__":{}}') } }, 400);
    await call("data/import", { payload: "X".repeat(20 * 1024 * 1024) }, 413);
    await call("data/sync", { direction: "push" });
    expect(readFileSync(dir + "/videcy-sync-snapshot.json", "utf8")).not.toContain(key);
    await call("data/sync", { direction: "pull" }, 200, b);
    expect(await call("settings", {}, 200, b, "GET")).toMatchObject({
      chat: { historyRetentionDays: 5 },
      prompts: [{ name: "test" }],
      customThemes: [{ name: "Phase Five" }],
    });
    const report = await call("data/import", { payload }, 200, b);
    expect(report.imported.sessions).toBe(1);
    expect(report.warnings.length).toBeGreaterThan(0);
    expect(b.store.listSessions()[0].cwd).toBe(dir);
    expect((await call("data/import", { payload }, 200, b)).skipped.sessions).toBe(1);
    mkdirSync(dir + "/logs", { recursive: true });
    writeFileSync(dir + "/logs/network-requests.log", JSON.stringify({ originAndPath: key, status: 403 }) + "\n");
    a.store.appendHookLog({
      event: "before_run",
      actionType: "command",
      hookName: "test",
      status: "ok",
      durationMs: 2,
      exitCode: 0,
      output: key,
    });
    const env = crypto.randomUUID();
    process.env.VIDECY_DIAG_TEST_SECRET = env;
    let diagnostics;
    try {
      diagnostics = await call("data/diagnostics");
    } finally {
      delete process.env.VIDECY_DIAG_TEST_SECRET;
    }
    expect(diagnostics).toMatchObject({
      hookLogs: [{ status: "ok" }],
      networkLogs: [{ status: 403 }],
      secretStorage: { ready: true },
    });
    const diag = JSON.stringify(diagnostics);
    expect(diag).not.toContain(env);
    expect(diag).not.toContain(key);
    expect(diag).not.toContain("chat-");
    for (const title of ["pinned", "favorite", "active", "old"])
      a.store.createSession({ cwd: dir, title, backendId: "local:echo" });
    const db = new Database(dir + "/a");
    db.run("UPDATE sessions SET archived_at=1 WHERE title!='active'");
    db.run("UPDATE sessions SET pinned_at=2 WHERE title='pinned'");
    db.run("UPDATE sessions SET favorite=1 WHERE title='favorite'");
    db.close();
    expect((await call("data/prune-history", { days: 0 })).deletedCount).toBe(0);
    expect(await call("data/prune-history", { dryRun: true })).toMatchObject({ matchedCount: 2, deletedCount: 0 });
    expect(a.store.pruneExpiredArchivedSessions(1, (id) => id === session.id).deletedCount).toBe(1);
    expect((await call("data/prune-history")).deletedCount).toBe(1);
    expect((await call("data/storage", {}, 200, a, "GET")).tables.sessions).toBe(3);
    expect((await call("data/reclaim")).storage.totalBytes).toBeGreaterThan(0);
  } finally {
    await a.close();
    await b.close();
    rmSync(dir, { recursive: true });
  }
});

test("active real backend blocks import and reclaim", async () => {
  await using f = await fixture();
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  await f.app.kernel.mountPlugin({
    name: "blocking",
    setup(ctx) {
      ctx.registerBackend({
        id: "blocking",
        name: "blocking",
        kind: "local",
        description: "",
        available: () => true,
        async run(_, emit) {
          entered.resolve();
          await gate.promise;
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const id = await f.session("blocking");
  const active = f.run(id);
  try {
    await entered.promise;
    for (const path of ["import", "reclaim"]) await f.call("data/" + path, "POST", {}, 409);
  } finally {
    gate.resolve();
    await active;
  }
  await f.call("data/reclaim", "POST", {});
});

test("invalid import rolls back preceding writes, confirmed credentials re-encrypt and sync rejects symlinks", async () => {
  await using f = await fixture();
  const payload = {
    format: "videcy-backup",
    schemaVersion: 1,
    sections: {
      settings: { chat: { historyRetentionDays: 15 } },
      sessions: [{ schemaVersion: 1, session: {}, messages: [] }],
    },
  };
  await f.call("data/import", "POST", { payload }, 400);
  expect((await f.call("settings")).chat.historyRetentionDays).toBe(0);
  await f.call(
    "data/import",
    "POST",
    { payload: { ...payload, sections: { settings: { projects: { defaultCwd: "../escape" } } } } },
    400,
  );
  await f.call("settings/secrets/K", "PUT", { value: f.secret });
  const response = await f.app.fetch(
    new Request("http://localhost/api/data/export", {
      method: "POST",
      body: JSON.stringify({ includeSecrets: true, confirmIncludeSecrets: true, sections: ["secrets"] }),
    }),
  );
  expect(response.status).toBe(200);
  await using other = await fixture();
  await other.call("data/import", "POST", { payload: await response.json() });
  const read = (app: typeof f.app) =>
    app.store.getSetting<Record<string, { value: string }>>("settings:secrets")!.K.value;
  expect(read(other.app)).toStartWith("enc:v1:");
  expect(read(other.app)).not.toBe(read(f.app));
  expect(
    other.app.kernel.getService<import("../src/core/types").SecretsService>("secrets")!.resolveEnv(["K"]).K,
  ).toBe(f.secret);
  const { symlinkSync } = await import("node:fs");
  symlinkSync(f.options.dbPath, f.options.cwd + "/videcy-sync-snapshot.json");
  await f.call("settings/data", "PUT", { syncDir: f.options.cwd, syncEnabled: true });
  for (const direction of ["pull", "push", "both"]) await f.call("data/sync", "POST", { direction }, 400);
});

test("damaged credentials allow safe desktop startup but block writes, sync and free-text exports", async () => {
  await using f = await fixture();
  const sentinel = crypto.randomUUID();
  await f.call("settings/desktop", "PUT", { keepAwakeWhileRunning: true, appIcon: "slate" });
  await f.call("settings/general", "PUT", { theme: "dark" });
  await f.call("settings/models", "PUT", { titleInstructions: sentinel });
  await f.call("settings/data", "PUT", { syncDir: f.options.cwd, syncEnabled: true });
  await f.call("settings/prompts", "POST", { name: "sample", title: "sample", content: sentinel }, 201);
  await f.call("settings/secrets/NOTE", "PUT", { value: crypto.randomUUID(), note: sentinel });
  await f.call("settings/secrets/KEY", "PUT", { value: sentinel });
  const id = await f.session("local:echo");
  f.app.store.appendMessage({ sessionId: id, role: "user", content: sentinel });
  const rows = f.app.store.getSetting<Record<string, { value: string }>>("settings:secrets")!;
  rows.KEY.value = "enc:v1:invalid";
  f.app.store.setSetting("settings:secrets", rows);
  const snapshot = await f.call("settings");
  expect(snapshot).toMatchObject({
    desktop: { keepAwakeWhileRunning: true, appIcon: "slate" }, general: { theme: "dark" },
    secretStorage: { ready: false, decryptErrors: ["secret:KEY"] }, prompts: [],
  });
  expect(JSON.stringify(snapshot)).not.toContain(sentinel);
  for (const path of ["backends", "sessions", "data/storage", "data/stats", "runs", "widgets", "plugins"])
    expect(JSON.stringify(await f.call(path))).not.toContain(sentinel);
  await f.call("settings/secrets/KEY", "PUT", { value: "replace" }, 409);
  expect(f.app.store.getSetting("settings:secrets")).toEqual(rows);
  for (const path of ["data/export", "data/sync", "data/diagnostics", "hooks/export", "memories/export", "sessions/" + id + "/export"]) {
    const result = await f.call(path, path.startsWith("data/") ? "POST" : "GET", undefined, 409);
    expect(result.error).toMatch(/解锁|修复/);
    expect(JSON.stringify(result)).not.toContain(sentinel);
  }
  expect(await Bun.file(f.options.cwd + "/videcy-sync-snapshot.json").exists()).toBe(false);
  const metadata = await f.call("settings/secrets");
  expect(metadata.secretStorage.ready).toBe(false);
  expect(metadata.secrets).toContainEqual(expect.objectContaining({ key: "KEY", decryptError: true }));
  expect(JSON.stringify(metadata)).not.toContain(sentinel);
});

test("default MCP backups exclude untrusted arguments, headers, env and URL credentials", async () => {
  await using f = await fixture();
  const value = crypto.randomUUID();
  const arg = crypto.randomUUID();
  const servers = {
    local: { command: "node", args: ["--header", "Authorization: Bearer " + arg, arg], env: { EXTRA: value }, other: value },
    remote: { url: "https://example.org/" + value + "?token=" + value, headers: { Authorization: value } },
  };
  f.app.store.setSetting("plugins:configs", { "user:mcp-client": { servers } });
  const payload = await f.call("data/export", "POST", { sections: ["mcp"] });
  expect(JSON.stringify(payload)).not.toContain(value);
  expect(JSON.stringify(payload)).not.toContain(arg);
  expect(payload.sections.mcp.local).toEqual({ command: "node" });
  expect(payload.sections.mcp.remote).toEqual({ url: "https://example.org" });
  const full = await f.call("data/export", "POST", { sections: ["mcp"], includeSecrets: true, confirmIncludeSecrets: true });
  expect(full.sections.mcp).toEqual(servers);
});

test("a secret equal to chat never changes backup schema keys or prevents restore", async () => {
  await using f = await fixture();
  await using other = await fixture();
  await f.call("settings/general", "PUT", { theme: "dark", defaultBackendId: "local:harness" });
  await f.call("settings/chat", "PUT", { historyRetentionDays: 31, newChatModel: "local:harness" });
  await f.call("settings/secrets/LOCAL", "PUT", { value: "local" });
  await f.call("settings/secrets/DARK", "PUT", { value: "dark" });
  await f.call("settings/models", "PUT", { titleInstructions: "chat summary" });
  await f.call("settings/secrets/SHORT", "PUT", { value: "chat" });
  await f.call("settings/secrets/ENUM", "PUT", { value: "auto" });
  const payload = await f.call("data/export", "POST");
  expect(payload.sections.settings.general).toMatchObject({theme:"dark", defaultBackendId:"local:harness"});
  expect(payload.sections.settings.themes.darkPreset).toBe("apple-dark");
  expect(payload.sections.settings.chat.newChatModel).toBe("local:harness");
  expect(payload.sections.settings.security.defaultToolMode).toBe("auto");
  expect(payload.sections.settings.agents.externalEditor).toBe("auto");
  expect(payload.sections.settings.chat.historyRetentionDays).toBe(31);
  expect(payload.sections.settings.models.titleInstructions).toBe("[REDACTED] summary");
  await other.call("data/import", "POST", { payload });
  expect((await other.call("settings")).chat.historyRetentionDays).toBe(31);
});

test("MCP import survives a later unrelated plugin config save", async () => {
  await using f = await fixture();
  await f.call("plugins/file/demo.ts", "PUT", { source: 'export default { name:"user:demo",setup(){} }' });
  const mcp = { sample: { command: "node", enabled: true, autoConnect: true } };
  const payload = { format: "videcy-backup", schemaVersion: 1, sections: { mcp } };
  expect((await f.call("data/import", "POST", { payload })).imported.mcp).toBe(1);
  await f.app.pluginHost.setPluginConfig("user:demo", { on: true });
  const expected = { servers: { sample: { command: "node", enabled: false, autoConnect: false } } };
  expect(f.app.store.getSetting("plugins:configs")).toEqual({ "user:demo": { on: true }, "user:mcp-client": expected });
  expect(f.app.pluginHost.getPluginConfig("user:mcp-client")).toEqual(expected);
});

test("backup restores child-first branch references and validates run preferences", async () => {
  await using f = await fixture();
  await using other = await fixture();
  const parent = f.app.store.createSession({ title: "root", cwd: f.options.cwd, backendId: "local:echo" });
  const reply = f.app.store.appendMessage({ sessionId: parent.id, role: "assistant", content: "response" });
  const child = f.app.store.branchSession(parent.id, reply.id, parent.backendId);
  if (typeof child === "string") throw new Error(child);
  f.app.store.updateSession(child.id, { keepWorking: true, reasoningEffort: "high" });
  const payload = await f.call("data/export", "POST", { sections: ["sessions"] });
  payload.sections.sessions.sort((a: {session: {id: string}}) => a.session.id === child.id ? -1 : 1);
  await other.call("data/import", "POST", { payload });
  const restored = other.app.store.listMessages(parent.id)[0];
  expect(restored.id).not.toBe(reply.id);
  expect(other.app.store.getSession(child.id)).toMatchObject({
    branch: { parentId: parent.id, messageId: restored.id, inheritedCount: 1 },
    keepWorking: true, reasoningEffort: "high",
  });
  other.app.store.deleteSession(child.id);
  await other.call("data/import", "POST", { payload });
  expect(other.app.store.getSession(child.id)?.branch?.messageId).toBe(restored.id);
  for (const patch of [{ keepWorking: "yes" }, { reasoningEffort: "bogus" }]) {
    const invalid = structuredClone(payload);
    Object.assign(invalid.sections.sessions[0].session, patch);
    await other.call("data/import", "POST", { payload: invalid, mode: "overwrite" }, 400);
  }
});

test("DPAPI lock prevents free-text snapshots even without an encrypted row", async () => {
  const cwd = mkdtempSync("/tmp/data5-locked-");
  writeFileSync(cwd + "/master.key.dpapi", "locked");
  const app = await createVidecyApp({ cwd, pluginsDir: cwd + "/plugins", dbPath: cwd + "/db", watchPlugins: false });
  try {
    app.store.setSetting("settings:data", { syncDir: cwd, syncEnabled: true });
    const boot = await app.fetch(new Request("http://localhost/api/settings"));
    expect(boot.status).toBe(200);
    expect(await boot.json()).toMatchObject({secretStorage:{backend:"dpapi-locked", ready:false}, desktop:{appIcon:"default"}});
    for (const path of ["data/export", "data/sync"]) {
      const response = await app.fetch(new Request("http://localhost/api/" + path, { method: "POST" }));
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("解锁");
    }
    const metadata = await app.fetch(new Request("http://localhost/api/settings/secrets"));
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ secretStorage: { backend: "dpapi-locked", ready: false }, secrets: [] });
    expect(await Bun.file(cwd + "/videcy-sync-snapshot.json").exists()).toBe(false);
  } finally {
    await app.close();
    rmSync(cwd, { recursive: true });
  }
});

test("backup recursively scrubs user-defined keys and values even under arrays and protocol-looking fields", async () => {
  await using f = await fixture();
  const id = await f.session("local:echo");
  const sentinel = crypto.randomUUID();
  const payload = { deep: [{ nested: { [sentinel]: { theme: sentinel, role: sentinel } } }] };
  f.app.store.appendMessage({ sessionId:id, role:"assistant", content:"answer", meta: {
    toolCalls: [{id:"one",name:"test",status:"ok",input:payload,output:payload}], payload,
    [sentinel]: payload, details: payload,
  } });
  await f.call("settings/secrets/VALUE", "PUT", {value:sentinel});
  const backup = await f.call("data/export", "POST");
  expect(JSON.stringify(backup)).not.toContain(sentinel);
  const meta = backup.sections.sessions[0].messages[0].meta;
  for (const data of [meta.payload, meta.toolCalls[0].input, meta.toolCalls[0].output, meta["[REDACTED]"], meta.details])
    expect(data.deep[0].nested).toEqual({"[REDACTED]": {theme:"[REDACTED]",role:"[REDACTED]"}});
});

test("overwriting a parent retains board links and existing branches and warns about removed anchors", async () => {
  await using f = await fixture();
  const { store } = f.app;
  const id = await f.session("local:echo");
  const reply = store.appendMessage({sessionId:id,role:"assistant",content:"old"});
  const backup = await f.call("data/export", "POST", {sections:["sessions"]});
  const child = store.branchSession(id, reply.id, "local:echo");
  const next = store.appendMessage({sessionId:id,role:"assistant",content:"new"});
  const missing = store.branchSession(id, next.id, "local:echo");
  if (typeof child === "string" || typeof missing === "string") throw new Error("branch failed");
  const card = store.createBoardCard({title:"board",description:"",workspacePath:f.options.cwd,status:"todo",priority:"low",sessionId:id});
  store.updateSession(id,{title:"changed"});
  const result = await f.call("data/import", "POST", {payload:backup,mode:"overwrite"});
  expect(store.getSession(id)?.title).not.toBe("changed");
  expect(store.getBoardCard(card.id)?.sessionId).toBe(id);
  expect(store.listMessages(id).map(m => m.id)).toEqual([reply.id]);
  expect(store.getSession(child.id)?.branch).toMatchObject({parentId:id,messageId:reply.id});
  expect(store.getSession(missing.id)?.branch).toBeUndefined();
  expect(result.warnings.join(" ")).toMatch(/分支/);
});

test("cross-instance sync falls back from missing custom providers without losing prompts or preferences", async () => {
  await using source = await fixture();
  await using target = await fixture();
  for (const f of [source,target])
    await f.call("settings/data", "PUT", {syncEnabled:true,syncDir:source.options.cwd});
  await source.create();
  await source.call("settings/general", "PUT", {theme:"dark",defaultBackendId:"api:sample"});
  await source.call("settings/chat", "PUT", {newChatModel:"api:sample::m",fallbackModels:["api:sample::m","local:harness"]});
  await source.call("settings/models", "PUT", {toolModel:"api:sample::m"});
  await source.call("settings/prompts", "POST", {name:"demo",title:"sample",content:"keep"},201);
  await source.call("data/sync", "POST", {direction:"push"});
  const report = await target.call("data/sync", "POST", {direction:"pull"});
  expect(report.warnings.join(" ")).toContain("defaultBackendId");
  expect(report.warnings.join(" ")).toContain("toolModel");
  expect(await target.call("settings")).toMatchObject({
    general:{theme:"dark",defaultBackendId:"local:harness"}, chat:{newChatModel:"",fallbackModels:["local:harness"]},
    models:{toolModel:""}, prompts:[{name:"demo",content:"keep"}],
  });
});

for (const field of ["toolCalls", "usage"]) {
  test("P0-2 imported " + field + " extensions scrub nested keys and values", async () => {
    await using f = await fixture();
    const id = await f.session("local:harness");
    f.app.store.appendMessage({ sessionId: id, role: "assistant", content: "answer" });
    const payload = await f.call("data/export", "POST", { sections: ["sessions"] });
    const key = crypto.randomUUID();
    const details = { nested: [{ [key]: { role: key, [key]: key } }] };
    payload.sections.sessions[0].messages[0].meta =
      field === "toolCalls"
        ? { toolCalls: [{ id: "1", name: "tool", status: "ok", input: {}, details }] }
        : { usage: { inputTokens: 5, details } };
    await f.call("data/import", "POST", { payload, mode: "overwrite" });
    await f.call("settings/secrets/EXTENSION", "PUT", { value: key });
    const backup = await f.call("data/export", "POST");
    expect(JSON.stringify(backup).includes(key)).toBe(false);
    const meta = backup.sections.sessions[0].messages[0].meta;
    const row = field === "toolCalls" ? meta.toolCalls[0] : meta.usage;
    expect(row.details.nested[0]).toEqual({ "[REDACTED]": { role: "[REDACTED]", "[REDACTED]": "[REDACTED]" } });
  });
}

async function syncPair(source: Awaited<ReturnType<typeof fixture>>, target: Awaited<ReturnType<typeof fixture>>) {
  for (const f of [source, target])
    await f.call("settings/data", "PUT", { syncEnabled: true, syncDir: source.options.cwd });
}
async function selectDark(source: Awaited<ReturnType<typeof fixture>>, id: string) {
  await source.call(
    "settings/custom-themes",
    "POST",
    { id, name: "Moon", base: "dark", colors: { accent: "#abc" } },
    201,
  );
  await source.call("settings/themes", "PUT", { darkPreset: id });
}

for (const kind of ["theme", "provider"]) {
  test("P0-3 sensitive custom " + kind + " identifiers fall back in backup and sync", async () => {
    await using source = await fixture();
    await using target = await fixture();
    await syncPair(source, target);
    const token = crypto.randomUUID();
    const id = "api:" + token;
    if (kind === "theme") await selectDark(source, token);
    else {
      await source.create(id);
      await source.call("settings/general", "PUT", { defaultBackendId: id });
      await source.call("settings/chat", "PUT", {
        newChatModel: id + "::m",
        fallbackModels: [id + "::m", "local:harness"],
      });
      await source.call("settings/models", "PUT", { toolModel: id + "::m" });
      await source.call("settings/agents", "PUT", { codingAgentBackendId: id });
      const sessionId = await source.session(id);
      source.app.store.appendMessage({ sessionId, role: "assistant", backendId: id, content: "hello" });
    }
    await source.call("settings/secrets/CUSTOM", "PUT", { value: token });
    const payload = await source.call("data/export", "POST");
    expect(JSON.stringify(payload).includes(token)).toBe(false);
    expect(payload.warnings.length).toBeGreaterThan(0);
    expect(payload.sections.themes).toEqual([]);
    expect(payload.sections.providers).not.toHaveProperty(id);
    expect(payload.sections.settings.agents.codingAgentBackendId).toBe("");
    if (kind === "provider") {
      expect(payload.sections.sessions[0].session.backendId).toBe("local:harness");
      expect(payload.sections.sessions[0].messages[0].backendId).toBe("local:harness");
    }
    const report = await source.call("data/sync", "POST", { direction: "push" });
    expect(report.warnings.length).toBeGreaterThan(0);
    const text = readFileSync(source.options.cwd + "/videcy-sync-snapshot.json", "utf8");
    expect(text.includes(token)).toBe(false);
    expect(JSON.stringify(report).includes(token)).toBe(false);
    await target.call("data/sync", "POST", { direction: "pull" });
    const expected = {
      themes: { darkPreset: "apple-dark" },
      general: { defaultBackendId: "local:harness" },
      chat: { newChatModel: "", fallbackModels: kind === "provider" ? ["local:harness"] : [] },
      models: { toolModel: "" },
    };
    expect(await target.call("settings")).toMatchObject(expected);
    expect(payload.sections.settings).toMatchObject(expected);
    await target.call("data/import", "POST", { payload, mode: "overwrite" });
    expect(await target.call("settings")).toMatchObject(expected);
    expect(JSON.stringify(await source.call("settings")).includes(token)).toBe(false);
  });
}

test("P1-4 DPAPI locked restart preserves expired archives and their messages", async () => {
  await using f = await fixture();
  const id = await f.session("local:harness");
  const msg = f.app.store.appendMessage({ sessionId: id, role: "user", content: "must survive" });
  await f.call("settings/chat", "PUT", { historyRetentionDays: 5 });
  await f.app.close();
  const db = new Database(f.options.dbPath);
  const archivedAt = Date.now() - 14 * 86400000;
  db.run("UPDATE sessions SET archived_at=? WHERE id=?", [archivedAt, id]);
  db.close();
  const { renameSync } = await import("node:fs");
  renameSync(f.options.cwd + "/master.key", f.options.cwd + "/master.key.dpapi");
  const app = await createVidecyApp(f.options);
  try {
    const boot = await app.fetch(new Request("http://localhost/api/settings"));
    expect(await boot.json()).toMatchObject({ secretStorage: { ready: false, backend: "dpapi-locked" } });
    expect(app.store.getSession(id)?.archivedAt).toBe(archivedAt);
    expect(app.store.listMessages(id)).toEqual([msg]);
  } finally {
    await app.close();
  }
});

for (const word of ["local", "dark", "auto", "explain", "translate"]) {
  test("P1-5 short secret " + word + " permits fresh and overwrite restores", async () => {
    await using source = await fixture();
    await using target = await fixture();
    await source.call("settings/general", "PUT", { theme: "dark", defaultBackendId: "local:harness" });
    await source.call("settings/models", "PUT", { titleInstructions: "text " + word });
    await source.call("settings/secrets/WORD", "PUT", { value: word });
    const payload = await source.call("data/export", "POST");
    expect(payload.sections.settings.models.titleInstructions).toBe("text [REDACTED]");
    for (const [f, mode] of [
      [target, "merge"],
      [source, "overwrite"],
    ] as const) {
      await f.call("data/import", "POST", { payload, mode });
      const snapshot = await f.call("settings");
      expect(snapshot.chat.selectionActions.map((a: { id: string }) => a.id)).toEqual([
        "explain",
        "translate",
        "summarize",
      ]);
      expect(snapshot.general).toMatchObject({ theme: "dark", defaultBackendId: "local:harness" });
      expect(snapshot.themes.darkPreset).toBe("apple-dark");
      expect(snapshot.ui.toolCardDefaultExpand).toBe("auto");
    }
  });
}

test("P1-6 new custom theme restores its selection without overwriting prior preferences", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await syncPair(source, target);
  const id = crypto.randomUUID();
  await selectDark(source, id);
  await source.call("data/sync", "POST", { direction: "push" });
  const report = await target.call("data/sync", "POST", { direction: "pull" });
  const snapshot = await target.call("settings");
  expect(snapshot.customThemes[0].id).toBe(id);
  expect(snapshot.themes.darkPreset).toBe(id);
  expect(report.skipped.settings ?? 0).toBe(0);
  await target.call("settings/themes", "PUT", { darkPreset: "apple-dark" });
  await target.call("data/sync", "POST", { direction: "pull" });
  expect((await target.call("settings")).themes.darkPreset).toBe("apple-dark");
});

test("P1-5 fixed enums survive while free text and custom IDs remain subject to secret checks", async () => {
  await using f = await fixture();
  await selectDark(f, "moon");
  await f.call("settings/secrets/DARK", "PUT", { value: "dark" });
  await f.call("settings/secrets/NAME", "PUT", { value: "explain" });
  await f.call("settings/secrets/MODE", "PUT", { value: "classic" });
  await f.call("settings/secrets/ENGINE", "PUT", { value: "duckduckgo" });
  await f.call("settings/secrets/LANG", "PUT", { value: "zh" });
  await f.call("settings/secrets/AUTO", "PUT", { value: "auto" });
  await f.call(
    "settings/chat",
    "PUT",
    { selectionActions: [{ id: "explain", label: "explain", prompt: "hello" }] },
    400,
  );
  await f.call(
    "settings/chat",
    "PUT",
    { selectionActions: [{ id: "custom-explain", label: "label", prompt: "hello" }] },
    400,
  );
  await f.call("settings/agents", "PUT", { externalEditor: "custom-auto" }, 400);
  await f.call("settings/network", "PUT", { customUserAgent: "auto" }, 400);
  await f.call("settings/custom-themes", "POST", { id: "my-dark", name: "Moon", base: "dark", colors: {} }, 400);
  const payload = await f.call("data/export", "POST");
  await f.call("data/import", "POST", { mode: "overwrite", payload });
  const snapshot = await f.call("settings");
  expect(snapshot).toMatchObject({
    themes: { darkPreset: "moon" },
    webSearch: { engine: "duckduckgo" },
    git: { commitMessageLanguage: "zh" },
    chat: { soundPreset: "classic" },
  });
});

test("P0-3 fixed provider prefix survives short secret collisions in backups and sessions", async () => {
  await using f = await fixture();
  await f.create();
  await f.call("settings/general", "PUT", { defaultBackendId: "api:sample" });
  const sessionId = await f.session();
  f.app.store.appendMessage({ sessionId, role: "assistant", backendId: "api:sample", content: "api" });
  await f.call("settings/secrets/SHORT", "PUT", { value: "api" });
  const { sections } = await f.call("data/export", "POST");
  expect(sections.providers["api:sample"]).toBeDefined();
  expect(sections.settings.general.defaultBackendId).toBe("api:sample");
  expect(sections.sessions[0].session.backendId).toBe("api:sample");
  expect(sections.sessions[0].messages[0]).toMatchObject({ backendId: "api:sample", content: "[REDACTED]" });
});

test("R4 numeric and string secrets in imported metadata extensions are masked without changing counters", async () => {
  await using f = await fixture();
  const sessionId = await f.session("local:harness");
  f.app.store.appendMessage({ sessionId, role: "assistant", content: "answer" });
  const payload = await f.call("data/export", "POST", { sections: ["sessions"] });
  const number = Math.floor(100_000_000_000 + Math.random() * 900_000_000_000);
  const details = { nested: [String(number), number, { value: number, count: 19 }] };
  payload.sections.sessions[0].messages[0].meta = {
    toolCalls: [{ id: "one", name: "test", status: "ok", input: details, details }],
    usage: { inputTokens: 42, details },
    durationMs: 123,
    compaction: { details },
  };
  await f.call("data/import", "POST", { payload, mode: "overwrite" });
  await f.call("settings/secrets/NUMERIC", "PUT", { value: String(number) });
  const result = await f.call("data/export", "POST");
  expect(JSON.stringify(result).includes(String(number))).toBe(false);
  const meta = result.sections.sessions[0].messages[0].meta;
  expect(meta).toMatchObject({ durationMs: 123, usage: { inputTokens: 42 } });
  for (const item of [meta.toolCalls[0].input, meta.toolCalls[0].details, meta.usage.details, meta.compaction.details])
    expect(item.nested).toEqual(["[REDACTED]", "[REDACTED]", { value: "[REDACTED]", count: 19 }]);
});

for (const match of ["full", "boundary"]) {
  test("R4 model references with a " + match + " match are removed from settings, backup and sync", async () => {
    await using f = await fixture();
    await using target = await fixture();
    await syncPair(f, target);
    const id = "api:" + crypto.randomUUID(),
      model = crypto.randomUUID();
    const spec = id + "::" + model;
    const secret = match === "full" ? spec : id.slice(-7) + "::" + model.slice(0, 8);
    await f.create(id);
    const chat = {
      newChatModel: spec,
      skillModel: spec,
      fallbackModels: [spec, "local:harness"],
      autoCompactSummaryModel: spec,
    };
    const models = { toolModel: spec, visionFallbackModel: spec };
    await f.call("settings/chat", "PUT", chat);
    await f.call("settings/models", "PUT", models);
    await f.call("settings/secrets/SPEC", "PUT", { value: secret });
    const expected = {
      chat: { newChatModel: "", skillModel: "", fallbackModels: ["local:harness"], autoCompactSummaryModel: "" },
      models: { toolModel: "", visionFallbackModel: "" },
    };
    const snapshot = await f.call("settings");
    const backup = await f.call("data/export", "POST");
    const report = await f.call("data/sync", "POST", { direction: "push" });
    const sync = JSON.parse(readFileSync(f.options.cwd + "/videcy-sync-snapshot.json", "utf8"));
    for (const data of [snapshot, backup, report, sync]) expect(JSON.stringify(data).includes(secret)).toBe(false);
    for (const data of [snapshot, backup.sections.settings, sync.sections.settings])
      expect(data).toMatchObject(expected);
    for (const data of [backup, report, sync]) expect(data.warnings.length).toBeGreaterThan(0);
    await target.call("data/sync", "POST", { direction: "pull" });
    expect(await target.call("settings")).toMatchObject(expected);
    for (const [ns, fields] of Object.entries({ chat, models }))
      for (const [field, value] of Object.entries(fields))
        await f.call("settings/" + ns, "PUT", { [field]: value }, 400);
  });
}

for (const [id, word] of [
  ["local:harness", "local"],
  ["api:sample", "api"],
  ["api:sample", "api:"],
]) {
  test("R4 coding agent with fixed prefix " + word + " survives full and isolated overwrite", async () => {
    await using f = await fixture();
    if (id === "api:sample") await f.create();
    await f.call("settings/agents", "PUT", { codingAgentBackendId: id });
    await f.call("settings/secrets/PREFIX", "PUT", { value: word });
    const payload = await f.call("data/export", "POST");
    expect(payload.sections.settings.agents.codingAgentBackendId).toBe(id);
    for (const sections of [{ settings: { agents: payload.sections.settings.agents } }, payload.sections]) {
      await f.call("settings/agents", "PUT", { codingAgentBackendId: "" });
      await f.call("data/import", "POST", { payload: { ...payload, sections }, mode: "overwrite" });
      expect((await f.call("settings")).agents.codingAgentBackendId).toBe(id);
    }
  });
}

for (const [kind, word] of [
  ["unrelated", "unrelated"],
  ["prefix", "api"],
  ["colon", "api:"],
  ["suffix", "sample"],
  ["complete", "api:sample"],
]) {
  test("R4 ACP link round trips with " + kind + " secret", async () => {
    await using source = await fixture();
    await using target = await fixture();
    await source.create();
    const acpId = "acp:bridge",
      apiId = "api:sample";
    await source.call(
      "settings/providers",
      "POST",
      {
        id: acpId,
        kind: "acp",
        command: "bun",
        enabled: false,
        linkedProviderId: apiId,
      },
      201,
    );
    await source.call("settings/secrets/LINK", "PUT", { value: word });
    const sensitive = kind === "suffix" || kind === "complete";
    const expected = sensitive ? undefined : apiId;
    const payload = await source.call("data/export", "POST");
    expect(payload.sections.providers[acpId].linkedProviderId).toBe(expected);
    if (sensitive) {
      expect(JSON.stringify(payload).includes(word)).toBe(false);
      expect(payload.warnings.length).toBeGreaterThan(0);
    }
    const link = async (f: typeof source) =>
      (await f.call("settings")).acpProviders.find((p: { id: string }) => p.id === acpId).linkedProviderId;
    expect(await link(source)).toBe(expected);
    for (const [f, mode] of [
      [target, "merge"],
      [source, "overwrite"],
    ] as const) {
      await f.call("data/import", "POST", { payload, mode });
      expect(await link(f)).toBe(expected);
      const stored = f.app.store.getSetting<Record<string, { linkedProviderId?: string }>>("settings:acp_providers")!;
      expect(stored[acpId].linkedProviderId).toBe(expected);
    }
  });
}

test("R4 provider identifiers reject protected suffixes consistently when assigned after rotation", async () => {
  await using f = await fixture();
  await f.create();
  await f.call("settings/secrets/SUFFIX", "PUT", { value: "sample" });
  for (const [ns, key] of [
    ["general", "defaultBackendId"],
    ["agents", "codingAgentBackendId"],
    ["chat", "newChatModel"],
  ])
    await f.call("settings/" + ns, "PUT", { [key]: "api:sample" }, 400);
  await f.call("settings/providers/acp:codex", "PUT", { linkedProviderId: "api:sample" }, 400);
});

test("R4 session fallbackFrom protects the fixed prefix without exempting same-named user fields", async () => {
  await using f = await fixture();
  await f.create();
  const sessionId = await f.session();
  f.app.store.appendMessage({
    sessionId,
    role: "assistant",
    content: "ok",
    meta: {
      fallbackFrom: "api:sample",
      details: { fallbackFrom: "api:sample" },
    },
  });
  await f.call("settings/secrets/PREFIX", "PUT", { value: "api:" });
  const payload = await f.call("data/export", "POST");
  expect(payload.sections.sessions[0].messages[0].meta).toEqual({
    fallbackFrom: "api:sample",
    details: { fallbackFrom: "[REDACTED]sample" },
  });
});

test("R4 an exact provider ID secret removes even a built-in ACP link without a saved API record", async () => {
  await using f = await fixture();
  await f.call("settings/providers/acp:codex", "PUT", { linkedProviderId: "api:openai" });
  await f.call("settings/secrets/EXACT", "PUT", { value: "api:openai" });
  const payload = await f.call("data/export", "POST");
  expect(payload.sections.providers["acp:codex"].linkedProviderId).toBeUndefined();
  expect(payload.warnings.length).toBeGreaterThan(0);
  const { acpProviders } = await f.call("settings");
  expect(acpProviders.find((p: { id: string }) => p.id === "acp:codex").linkedProviderId).toBeUndefined();
});

test("R5 optional numeric metadata is omitted on exact matches and both restores preserve the other counters", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const sessionId = await source.session("local:harness");
  const n = 723456789123;
  source.app.store.appendMessage({
    sessionId,
    role: "assistant",
    content: "answer",
    meta: {
      durationMs: n,
      usage: { inputTokens: n, outputTokens: 42, cachedInputTokens: n, costUsd: 0.25 },
      details: { durationMs: n, usage: { inputTokens: n } },
    },
  });
  await source.call("settings/secrets/COUNTER", "PUT", { value: String(n) });
  const payload = await source.call("data/export", "POST");
  const expected = {
    usage: { outputTokens: 42, costUsd: 0.25 },
    details: { durationMs: "[REDACTED]", usage: { inputTokens: "[REDACTED]" } },
  };
  expect(payload.sections.sessions[0].messages[0].meta).toEqual(expected);
  expect(JSON.stringify(payload).includes(String(n))).toBe(false);
  for (const [f, mode] of [
    [target, "merge"],
    [source, "overwrite"],
  ] as const) {
    await f.call("data/import", "POST", { payload, mode });
    expect(f.app.store.listMessages(sessionId)[0].meta).toEqual(expected);
  }
});

test("R5 exact default backend secret is omitted from backup and sync without clobbering local preferences", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await source.call("settings/secrets/DEFAULT", "PUT", { value: "local:harness" });
  const payload = await source.call("data/export", "POST");
  await syncPair(source, target);
  const pushed = await source.call("data/sync", "POST", { direction: "push" });
  const sync = JSON.parse(readFileSync(source.options.cwd + "/videcy-sync-snapshot.json", "utf8"));
  for (const data of [payload, sync]) {
    expect(data.sections.settings.general).not.toHaveProperty("defaultBackendId");
    expect(JSON.stringify(data)).not.toContain("local:harness");
    expect(data.warnings.join(" ")).toContain("defaultBackendId");
  }
  expect(pushed.warnings.join(" ")).toContain("defaultBackendId");
  await target.call("data/sync", "POST", { direction: "pull" });
  expect((await target.call("settings")).general.defaultBackendId).toBe("local:harness");
  await target.call("settings/general", "PUT", { defaultBackendId: "cli:codex" });
  await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect((await target.call("settings")).general.defaultBackendId).toBe("cli:codex");
  await source.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(JSON.stringify(await source.call("data/export", "POST"))).not.toContain("local:harness");
});

test("R5 masked backend and theme references never reintroduce sensitive fallbacks", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await source.create();
  await source.call("settings/general", "PUT", { defaultBackendId: "api:sample" });
  const sessionId = await source.session();
  source.app.store.appendMessage({ sessionId, role: "assistant", content: "answer", backendId: "api:sample" });
  await selectDark(source, "moon");
  const secrets = ["api:sample", "local:harness", "moon", "apple-dark", "apple-light"];
  for (const [i, value] of secrets.entries()) await source.call("settings/secrets/REF_" + i, "PUT", { value });
  const payload = await source.call("data/export", "POST");
  for (const value of secrets) expect(JSON.stringify(payload).includes(value)).toBe(false);
  expect(payload.sections.settings.themes).toEqual({});
  expect(payload.sections.settings.general).not.toHaveProperty("defaultBackendId");
  expect(payload.sections.sessions[0].session).not.toHaveProperty("backendId");
  expect(payload.sections.sessions[0].messages[0]).not.toHaveProperty("backendId");
  expect(payload.warnings.join(" ")).toContain("主题");
  await target.call("settings/general", "PUT", { defaultBackendId: "cli:codex" });
  await target.call("settings/themes", "PUT", { darkPreset: "nord", lightPreset: "mint" });
  await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect((await target.call("settings")).themes).toEqual({ darkPreset: "nord", lightPreset: "mint" });
  expect(target.app.store.getSession(sessionId)?.backendId).toBe("cli:codex");
  expect(target.app.store.listMessages(sessionId)[0].content).toBe("answer");
  await source.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(source.app.store.getSession(sessionId)?.backendId).toBe("api:sample");
});

test("R5 import skips an unavailable backend when the destination default matches a secret", async () => {
  await using f = await fixture();
  await f.call("settings/secrets/DEFAULT", "PUT", { value: "local:harness" });
  const payload = {
    format: "videcy-backup",
    schemaVersion: 1,
    sections: { settings: { general: { defaultBackendId: "api:absent", theme: "dark" } } },
  };
  const report = await f.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(report.warnings.join(" ")).toContain("defaultBackendId");
  expect((await f.call("settings")).general.theme).toBe("dark");
});

test("R5 restore rechecks exported fallbacks against the destination's secrets", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await source.create();
  await source.call("settings/general", "PUT", { defaultBackendId: "api:sample", theme: "dark" });
  await selectDark(source, "moon");
  await source.call("settings/secrets/PROVIDER", "PUT", { value: "api:sample" });
  await source.call("settings/secrets/THEME", "PUT", { value: "moon" });
  const payload = await source.call("data/export", "POST", { sections: ["settings"] });
  expect(payload.sections.settings.general.defaultBackendId).toBe("local:harness");
  expect(payload.sections.settings.themes.darkPreset).toBe("apple-dark");
  await target.call("settings/general", "PUT", { defaultBackendId: "cli:codex" });
  await target.call("settings/themes", "PUT", { darkPreset: "nord" });
  await target.call("settings/secrets/DEFAULT", "PUT", { value: "local:harness" });
  await target.call("settings/secrets/DARK", "PUT", { value: "apple-dark" });
  const report = await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(report.warnings.join(" ")).toContain("defaultBackendId");
  expect(await target.call("settings")).toMatchObject({
    general: { defaultBackendId: "cli:codex", theme: "dark" },
    themes: { darkPreset: "nord" },
  });
});

async function recordRuns(f: Awaited<ReturnType<typeof fixture>>, ...ids: string[]) {
  const calls: { backend: string; history: string[]; model?: string }[] = [];
  await f.app.kernel.mountPlugin({
    name: "restore-check",
    setup(ctx) {
      for (const id of ids)
        ctx.registerBackend({
          id,
          name: id,
          kind: "local",
          description: "",
          available: () => true,
          async run(req, emit) {
            calls.push({ backend: id, history: req.history.map((m) => m.content), model: req.model });
            emit({ type: "text_delta", text: "ack" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
    },
  });
  return calls;
}

for (const short of [false, true]) {
  test("R6 compacted history survives numeric collisions" + (short ? " including zero and version" : ""), async () => {
    await using source = await fixture();
    await using target = await fixture();
    const original = await recordRuns(source, "observer");
    const fresh = await recordRuns(target, "observer");
    const sessionId = await source.session("observer");
    const append = (content: string) => source.app.store.appendMessage({ sessionId, role: "user", content });
    append("old");
    const anchor = append("covered");
    append("recent");
    const compaction = {
      version: 1,
      coveredCount: 2,
      totalCoveredMessages: 2,
      keptRecentCount: 1,
      coveredUntilMessageId: anchor.id,
      beforeTokens: 732456,
      afterTokens: 56321,
      summaryTokens: 48321,
      createdAt: 1762345678901,
      details: { beforeTokens: 732456 },
    };
    source.app.store.appendMessage({ sessionId, role: "system", content: "summary", meta: { compaction } });
    const numbers = short ? [0, 1, 2, 4, 732456, 48321, 56321, compaction.createdAt] : [732456, 48321];
    for (const n of numbers) await source.call("settings/secrets/N_" + n, "PUT", { value: String(n) });
    const payload = await source.call("data/export", "POST", { sections: ["sessions"] });
    for (const [f, mode, calls] of [
      [target, "merge", fresh],
      [source, "overwrite", original],
    ] as const) {
      await f.call("data/import", "POST", { payload, mode });
      await f.run(sessionId);
      expect(calls).toEqual([{ backend: "observer", history: ["summary", "recent"], model: undefined }]);
      const messages = f.app.store.listMessages(sessionId);
      const restored = messages[3].meta?.compaction;
      expect(isCompactionMeta(restored)).toBe(true);
      expect(restored).toMatchObject({ coveredUntilMessageId: messages[1].id });
    }
    const saved = payload.sections.sessions[0].messages[3].meta.compaction;
    expect(saved.details.beforeTokens).toBe("[REDACTED]");
    expect(saved.version).toBe(1);
    for (const [key, value] of Object.entries(compaction))
      if (typeof value === "number" && key !== "version")
        expect(saved[key]).toBe(numbers.includes(value) ? (short ? 3 : 0) : value);
  });
}

for (const overwrite of [false, true]) {
  test(
    "R6 destination-only backend collision routes " +
      (overwrite ? "overwrite to existing session" : "sessions-only to default"),
    async () => {
      await using source = await fixture();
      await using target = await fixture();
      const calls = await recordRuns(target, "preferred", "existing");
      await target.call("settings/general", "PUT", { defaultBackendId: "preferred" });
      const backendId = "local:harness";
      const sessionId = await source.session(backendId);
      source.app.store.updateSession(sessionId, { model: "source-model" });
      source.app.store.appendMessage({
        sessionId,
        role: "assistant",
        content: "prior",
        backendId,
        model: "source-model",
        meta: { fallbackFrom: backendId },
      });
      source.app.store.appendMessage({
        sessionId,
        role: "assistant",
        content: "second",
        backendId: "preferred",
        model: "private-model",
      });
      const payload = await source.call("data/export", "POST");
      if (overwrite) {
        await target.call("data/import", "POST", { payload, sections: ["sessions"] });
        target.app.store.updateSession(sessionId, { backendId: "existing", model: "kept" });
      }
      await target.call("settings/secrets/DEST", "PUT", { value: backendId });
      await target.call("settings/secrets/MODEL", "PUT", { value: "private-model" });
      const report = await target.call(
        "data/import",
        "POST",
        overwrite ? { payload, mode: "overwrite" } : { payload, sections: ["sessions"] },
      );
      await target.run(sessionId);
      const backend = overwrite ? "existing" : "preferred";
      expect(calls).toEqual([{ backend, history: ["prior", "second"], model: overwrite ? "kept" : undefined }]);
      expect(report.warnings.length).toBeGreaterThan(0);
      const stored = target.app.store.listMessages(sessionId);
      expect(stored[0].backendId).toBe(backend);
      expect(stored[0].model).toBeUndefined();
      expect(stored[0].meta?.fallbackFrom).toBeUndefined();
      expect(stored[1].model).toBeUndefined();
      expect(JSON.stringify([report, stored, target.app.store.getSession(sessionId)])).not.toContain(backendId);
    },
  );
}

test("R6 attachment byte count stays numeric and is recomputed from the image on restore", async () => {
  await using f = await fixture();
  const sessionId = await f.session("local:harness");
  const dataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  f.app.store.appendMessage({
    sessionId,
    role: "user",
    content: "image",
    meta: {
      attachments: [{ id: "pic", name: "pic.png", mimeType: "image/png", size: 68, dataUrl }],
    },
  });
  await f.call("settings/secrets/SIZE", "PUT", { value: "68" });
  const payload = await f.call("data/export", "POST", { sections: ["sessions"] });
  expect(payload.sections.sessions[0].messages[0].meta.attachments[0].size).toBe(0);
  await f.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(f.app.store.listMessages(sessionId)[0].meta?.attachments?.[0].size).toBe(68);
});

test("R6 destination-only model matches clear the selection without switching a safe backend", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const calls = await recordRuns(target, "observer");
  const { id: sessionId } = source.app.store.createSession({
    cwd: source.options.cwd,
    backendId: "observer",
    model: "named",
  });
  source.app.store.appendMessage({
    sessionId,
    role: "assistant",
    content: "earlier",
    backendId: "observer",
    model: "named",
  });
  const payload = await source.call("data/export", "POST", { sections: ["sessions"] });
  await target.call("settings/secrets/MODEL", "PUT", { value: "ver::nam" });
  const report = await target.call("data/import", "POST", { payload });
  await target.run(sessionId);
  expect(calls).toEqual([{ backend: "observer", history: ["earlier"], model: undefined }]);
  expect(target.app.store.listMessages(sessionId)[0].model).toBeUndefined();
  expect(report.warnings.length).toBeGreaterThan(0);
});

test("R6 a destination with no safe default skips the session and reports it", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const sessionId = await source.session("local:harness");
  const payload = await source.call("data/export", "POST", { sections: ["sessions"] });
  await target.call("settings/secrets/DEST", "PUT", { value: "local:harness" });
  const report = await target.call("data/import", "POST", { payload });
  expect(report.skipped.sessions).toBe(1);
  expect(report.warnings.length).toBeGreaterThan(0);
  expect(target.app.store.getSession(sessionId)).toBeNull();
});

test("R7 full restore preflights all seven destination-sensitive references and resumes on the local default", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const calls = await recordRuns(target, "preferred");
  const id = "local:harness",
    spec = id + "::source";
  const chat = {
    newChatModel: spec,
    autoCompactSummaryModel: id,
    skillModel: spec,
    fallbackModels: [id, "cli:codex", spec, "cli:agy"],
    historyRetentionDays: 31,
  };
  const models = { toolModel: spec, visionFallbackModel: id, autoUpdateTitle: true };
  const agents = { codingAgentBackendId: id, maxToolRounds: 12 };
  await source.call("settings/chat", "PUT", chat);
  await source.call("settings/models", "PUT", models);
  await source.call("settings/agents", "PUT", agents);
  const sessionId = await source.session(id);
  source.app.store.appendMessage({ sessionId, role: "user", content: "prior", backendId: id });
  const payload = await source.call("data/export", "POST");
  expect(payload.sections.settings).toMatchObject({ chat, models, agents });
  const keep = {
    chat: { newChatModel: "lastUsed", autoCompactSummaryModel: "preferred::summary", skillModel: "preferred::skill" },
    models: { toolModel: "auto", visionFallbackModel: "preferred::vision" },
    agents: { codingAgentBackendId: "preferred" },
    general: { defaultBackendId: "preferred" },
  };
  for (const [ns, fields] of Object.entries(keep)) await target.call("settings/" + ns, "PUT", fields);
  await target.call("settings/secrets/LOCAL", "PUT", { value: id });
  const report = await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(report.imported.sessions).toBe(1);
  for (const path of [
    "chat.newChatModel",
    "chat.autoCompactSummaryModel",
    "chat.skillModel",
    "chat.fallbackModels",
    "models.toolModel",
    "models.visionFallbackModel",
    "agents.codingAgentBackendId",
  ])
    expect(report.warnings.some((w: string) => w.includes(path) && w.includes("密钥"))).toBe(true);
  expect(JSON.stringify(report)).not.toContain(id);
  expect(await target.call("settings")).toMatchObject({
    general: keep.general,
    chat: { ...keep.chat, fallbackModels: ["cli:codex", "cli:agy"], historyRetentionDays: 31 },
    models: { ...keep.models, autoUpdateTitle: true },
    agents: { ...keep.agents, maxToolRounds: 12 },
  });
  await target.run(sessionId);
  expect(calls).toEqual([{ backend: "preferred", history: ["prior"], model: undefined }]);
});

test("R7 sync omits model-only and separator collisions, retaining safe fallback order and fixed prefixes", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await syncPair(source, target);
  await source.call("settings/chat", "PUT", {
    newChatModel: "api:openai::unsafe",
    skillModel: "cli:codex::private",
    autoCompactSummaryModel: "api:openai::safe",
    fallbackModels: ["api:openai::unsafe", "api:openai::safe", "cli:codex::private", "cli:agy"],
  });
  await source.call("settings/models", "PUT", {
    toolModel: "api:openai::unsafe",
    visionFallbackModel: "cli:codex::private",
  });
  await source.call("data/sync", "POST", { direction: "push" });
  for (const [i, value] of ["ai::un", "private", "api:"].entries())
    await target.call("settings/secrets/LOCAL_" + i, "PUT", { value });
  const report = await target.call("data/sync", "POST", { direction: "pull" });
  expect(report.warnings.join(" ")).toContain("chat.fallbackModels");
  expect(await target.call("settings")).toMatchObject({
    chat: {
      newChatModel: "",
      skillModel: "",
      autoCompactSummaryModel: "api:openai::safe",
      fallbackModels: ["api:openai::safe", "cli:agy"],
    },
    models: { toolModel: "", visionFallbackModel: "" },
  });
});

test("R7 destination-only collisions skip custom themes and non-default preset selections", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const id = crypto.randomUUID();
  await selectDark(source, id);
  await source.call("settings/themes", "PUT", { lightPreset: "mint" });
  await target.call("settings/themes", "PUT", { darkPreset: "nord", lightPreset: "paper-light" });
  for (const [i, value] of [id, "mint"].entries()) await target.call("settings/secrets/THEME_" + i, "PUT", { value });
  const payload = await source.call("data/export", "POST");
  const report = await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(report.skipped.themes).toBe(1);
  expect(report.warnings.join(" ")).toContain("themes.lightPreset");
  expect(report.warnings.join(" ")).toContain("themes.darkPreset");
  expect(JSON.stringify(report)).not.toContain(id);
  expect(await target.call("settings")).toMatchObject({
    customThemes: [],
    themes: { darkPreset: "nord", lightPreset: "paper-light" },
  });
});

test("R7 other namespace references cannot abort valid settings or suppress validation errors", async () => {
  await using source = await fixture();
  await using target = await fixture();
  const value = "destination_only";
  await source.call("settings/webSearch", "PUT", { apiKeySecret: value, mcpServer: value, mcpTool: value });
  await source.call("settings/memory", "PUT", { source: "mcp:" + value, maxChars: 3456 });
  await source.call("settings/voice", "PUT", { ttsApiKeySecret: value, asrModel: value });
  await source.call("settings/network", "PUT", { proxy: { passwordSecret: value.toUpperCase() }, timeoutMs: 41000 });
  await source.call("settings/chat", "PUT", { selectionActions: [{ id: value, label: "Test", prompt: "hello" }] });
  const payload = await source.call("data/export", "POST");
  await target.call("settings/secrets/LOCAL", "PUT", { value });
  await target.call("settings/secrets/UPPER", "PUT", { value: value.toUpperCase() });
  const report = await target.call("data/import", "POST", { payload, mode: "overwrite" });
  for (const path of [
    "webSearch.apiKeySecret",
    "memory.source",
    "voice.ttsApiKeySecret",
    "network.proxy",
    "chat.selectionActions",
  ])
    expect(report.warnings.join(" ")).toContain(path);
  expect(JSON.stringify(report)).not.toContain(value);
  expect(await target.call("settings")).toMatchObject({
    webSearch: { apiKeySecret: "", mcpServer: "", mcpTool: "" },
    memory: { source: "builtin", maxChars: 3456 },
    voice: { ttsApiKeySecret: "", asrModel: "whisper-1" },
    network: { proxy: { passwordSecret: "" }, timeoutMs: 41000 },
  });
  payload.sections.settings.chat.fallbackModels = Array(6).fill("local:harness::" + value);
  await target.call("data/import", "POST", { payload, mode: "overwrite" }, 400);
  payload.sections.settings.chat.fallbackModels = ["local:harness::bad::spec"];
  await target.call("data/import", "POST", { payload, mode: "overwrite" }, 400);
});

test("R7 a destination-sensitive ACP link keeps the local association while restoring other settings", async () => {
  await using source = await fixture();
  await using target = await fixture();
  await source.call("settings/providers/acp:codex", "PUT", { linkedProviderId: "api:openai", enabled: false });
  await target.call("settings/providers/acp:codex", "PUT", { linkedProviderId: "api:deepseek" });
  await target.call("settings/secrets/LOCAL", "PUT", { value: "api:openai" });
  const payload = await source.call("data/export", "POST");
  const report = await target.call("data/import", "POST", { payload, mode: "overwrite" });
  expect(report.warnings.join(" ")).toContain("linkedProviderId");
  expect((await target.call("settings")).acpProviders.find((p: { id: string }) => p.id === "acp:codex")).toMatchObject({
    linkedProviderId: "api:deepseek",
    enabled: false,
  });
});
