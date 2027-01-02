import { DEFAULT_UI_SETTINGS, SETTINGS_DEFAULTS } from "../src/core/settings-schema";
import { afterEach, beforeEach, expect, test } from "bun:test";
import memory from "../plugins/memory";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

let app: VidecyApp;
let dir: string;
const options = () => ({
  cwd: dir,
  pluginsDir: join(dir, "plugins"),
  dbPath: join(dir, "test.db"),
  watchPlugins: false,
});
const secret = crypto.randomUUID();
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-settings-"));
  app = await createVidecyApp(options());
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await app.fetch(new Request("http://localhost/api" + path, { method, body: JSON.stringify(body) }));
  const text = await res.text();
  expect(text).not.toContain(secret);
  expect(res.status).toBe(status);
  return text.startsWith("data:") ? text : JSON.parse(text);
}

test("v0 migration preserves preferences and isolates corrupt rows, SQLite faults propagate", async () => {
  const legacy = { defaultBackendId: "api:openai", theme: "dark", fontSize: "lg", density: "compact" };
  await app.close();
  const db = new Database(options().dbPath);
  db.run("DELETE FROM kv_settings WHERE key='settings:schema_version'");
  db.run("INSERT OR REPLACE INTO kv_settings VALUES ('settings:general', ?, 1)", [JSON.stringify(legacy)]);
  db.run("INSERT OR REPLACE INTO kv_settings VALUES ('settings:ui', '{', 1)");
  db.close();
  app = await createVidecyApp(options());
  expect(app.store.getSetting("settings:schema_version")).toBe(1);
  app.store.setSetting("settings:chat", { streamResponse: "false" });
  expect(await call("/settings")).toMatchObject({
    general: { ...legacy, confirmSessionDelete: true },
    chat: { streamResponse: true },
    ui: { chatWidth: "narrow" },
    security: { defaultToolMode: "auto" },
  });
  const { SettingsManager } = await import("../src/core/settings");
  app.store.setSetting("settings:schema_version", 2);
  const manager = new SettingsManager(app.store, []);
  expect(app.store.getSetting("settings:schema_version")).toBe(2);
  await app.close();
  expect(() => manager.getGeneral()).toThrow();
});

test("strict namespaces, explicit session overrides, last used and model specs", async () => {
  for (const patch of [
    { extra: 1 },
    { newChatModel: "api:openai::" },
    { newChatModel: "missing" },
    { temperature: -0.1 },
    { temperature: 2.5 },
    { maxTokens: 0 },
    { maxTokens: 1.5 },
    { maxTokens: -1 },
    { maxTokens: 1000001 },
    { sendShortcut: null },
  ])
    await call("/settings/chat", "PUT", patch, 400);
  await call("/settings/ui", "PUT", { chatWidth: "huge" }, 400);
  await call("/settings/security", "PUT", { autoApproveTools: 1 }, 400);
  await call("/settings/chat", "PUT", {
    newChatModel: "api:openai::gpt-4o",
    defaultReasoningEffort: "high",
    isolatedByDefault: true,
  });
  const create = async (body = {}) => (await call("/sessions", "POST", body, 201)).session;
  const first = await create();
  expect(first).toMatchObject({ backendId: "api:openai", model: "gpt-4o", reasoningEffort: "high", isolated: true });
  expect(app.store.getSession(first.id)?.reasoningEffort).toBe("high");
  await call("/settings/chat", "PUT", {
    newChatModel: "lastUsed",
    defaultReasoningEffort: "lastUsed",
    isolatedByDefault: false,
  });
  const next = await create();
  expect(next).toMatchObject({ backendId: "api:openai", model: "gpt-4o", reasoningEffort: "high" });
  expect(next.isolated).toBeUndefined();
  await app.kernel.mountPlugin(memory);
  await call("/settings/security", "PUT", { defaultToolMode: "bypass", autoApproveTools: true });
  const search = (sessionId: string) =>
    app.kernel.callTool(
      "memory_search",
      {},
      {
        sessionId,
        cwd: dir,
        signal: new AbortController().signal,
      },
    );
  expect((await search(first.id)).output).toContain("隔离");
  expect((await search(next.id)).isError).toBe(false);
  expect(await create({ backendId: "local:harness", reasoningEffort: "low" })).toMatchObject({
    backendId: "local:harness",
    reasoningEffort: "low",
  });
  await call("/sessions", "POST", { isolated: 1 }, 400);
  await call("/sessions", "POST", { reasoningEffort: "x" }, 400);
});

test("SSE sends only namespace and time, resets are atomic and preserve non-preferences", async () => {
  const reader = (await app.fetch(new Request("http://localhost/api/events"))).body!.getReader();
  const frame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(5));
  await frame();
  for (const [path, body] of [
    ["chat", { temperature: 0.3, maxTokens: 512 }],
    ["secrets/T", { value: secret, note: "  CI  " }],
  ] as const) {
    await call("/settings/" + path, "PUT", body);
    const event = await frame();
    expect(event.event).toBe("settings:updated");
    expect(event.payload).toEqual({ namespaces: [path.split("/")[0]], updatedAt: expect.any(Number) });
    expect(JSON.stringify(event)).not.toContain(secret);
  }
  await reader.cancel();
  for (const fields of [{ note: secret }, { note: "a\nb" }, { note: 1 }, { note: "x".repeat(161) }, { other: 1 }])
    await call("/settings/secrets/T", "PUT", { value: secret, ...fields }, 400);
  await call("/settings/prompts", "POST", { name: "test", title: "test", content: "hi" }, 201);
  await call("/settings/providers/api%3Aopenai", "PUT", { defaultModel: "test-model" });
  await call("/settings/ui", "PUT", { chatWidth: "wide" });
  const reset = (body: unknown, status = 200) => call("/settings/reset", "POST", body, status);
  for (const body of [
    { namespace: "secrets" },
    { scope: "all", extra: true },
    { targets: [{ namespace: "ui" }, { namespace: "chat", field: "bad" }] },
  ])
    await reset(body, 400);
  const one = await reset({ namespace: "chat", field: "temperature" });
  expect(one.settings).toMatchObject({ chat: { temperature: null, maxTokens: 512 }, ui: { chatWidth: "wide" } });
  expect(
    (await reset({ targets: [{ namespace: "chat" }, { namespace: "general", field: "theme" }] })).settings.chat
      .maxTokens,
  ).toBeNull();
  const all = (await reset({ scope: "all" })).settings;
  expect(all.ui.chatWidth).toBe("narrow");
  expect(all.secrets[0].note).toBe("CI");
  expect(all.prompts[0].name).toBe("test");
  expect(all.providers.find((p: { id: string }) => p.id === "api:openai").defaultModel).toBe("test-model");
  await call("/settings/secrets/OTHER", "PUT", { value: crypto.randomUUID(), note: "safe until rotation" });
  await call("/settings/secrets/T", "PUT", { value: "until rotation" });
  expect(JSON.stringify(await call("/settings"))).not.toContain("until rotation");
  expect(Object.keys((await call("/settings/secrets/T", "PUT", { value: secret, note: null })).secret)).toEqual([
    "key",
    "updatedAt",
  ]);
});

test("about, closed routes, search and literal prompt substitution", async () => {
  expect(await call("/system/about")).toMatchObject({
    version: (await import("../package.json")).version,
    bunVersion: Bun.version,
    mode: "local",
  });
  const release = Promise.withResolvers<void>();
  const pending = ["settings/chat", "settings/ui", "settings/security", "settings/reset", "approvals/x"].map((path) =>
    app.fetch(
      new Request("http://localhost/api/" + path, {
        method: path === "settings/reset" || path.startsWith("approvals/") ? "POST" : "PUT",
        body: new ReadableStream({
          async start(controller) {
            await release.promise;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        }),
      }),
    ),
  );
  await app.close();
  release.resolve();
  for (const response of await Promise.all(pending)) expect(response.status).toBe(503);
  for (const name of ["chat", "ui", "security"]) await call("/settings/" + name, "PUT", {}, 503);
  for (const path of ["/settings/reset", "/approvals/x"]) await call(path, "POST", {}, 503);
  const schema = await import("../src/core/settings-schema");
  expect(schema.searchSettingItems("温度")[0].id).toBe("chat.temperature");
  expect(schema.extractPromptVariables("{{ a }} {{a}} {{b}}")).toEqual(["a", "b"]);
  expect(schema.resolvePromptTemplate("{{a}} {{b}}", { a: "$&", b: "{{a}}" })).toBe("$& {{a}}");
  expect(() => schema.validateChatPatch({ temperature: NaN })).toThrow();
});

test("an unreadable secrets document cannot be overwritten by a new key", async () => {
  const db = new Database(options().dbPath);
  try {
    db.run("INSERT OR REPLACE INTO kv_settings VALUES ('settings:secrets', '{', 1)");
    await call("/settings/secrets/NEW_KEY", "PUT", { value: secret }, 409);
    expect(db.query("SELECT value_json FROM kv_settings WHERE key='settings:secrets'").get()).toEqual({ value_json: "{" });
  } finally {
    db.close();
  }
});

test("a stored JSON null is not a missing secrets row", async () => {
  await call("/settings/secrets/FIRST", "PUT", { value: secret });
  app.store.setSetting("settings:secrets", null);
  await call("/settings/secrets/NEXT", "PUT", { value: secret }, 409);
  const db = new Database(options().dbPath);
  try {
    expect(db.query("SELECT value_json FROM kv_settings WHERE key='settings:secrets'").get()).toEqual({ value_json: "null" });
  } finally {
    db.close();
  }
});

test("settings mask free text without changing enum values or route identifiers", async () => {
  const provider = "/settings/providers/api%3Aopenai";
  const {prompt} = await call("/settings/prompts", "POST", {
    name: "review", title: "dark title", description: "dark description", content: "dark content",
  }, 201);
  await call(provider, "PUT", {baseUrl:"https://dark.invalid",defaultModel:"dark-model"});
  await call("/settings/secrets/ROUTE", "PUT", {value:crypto.randomUUID(),note:"dark note"});
  for (const [i,value] of ["dark","openai","ROUTE",prompt.id,"auto","queue","enter","narrow","comfortable","md"].entries())
    await call("/settings/secrets/COLLISION_" + i, "PUT", {value});
  const {general} = await call("/settings/general", "PUT", {theme:"dark",defaultBackendId:"api:openai"});
  expect(general).toMatchObject({theme:"dark",density:"comfortable",fontSize:"md",defaultBackendId:"api:openai"});
  for (const data of [await call("/settings"), (await call("/settings/reset","POST",{namespace:"ui"})).settings]) {
    expect(data.general).toEqual(general);
    expect(data.ui).toEqual({...DEFAULT_UI_SETTINGS,chatWidth:"narrow",toolCardDefaultExpand:"auto"});
    expect(data.security.defaultToolMode).toBe("auto");
    expect(data.chat).toMatchObject({followUpBehavior:"queue",sendShortcut:"enter"});
    expect(data.providers).toContainEqual(expect.objectContaining({
      id:"api:openai",baseUrl:"https://[REDACTED].invalid",defaultModel:"[REDACTED]-model",
    }));
    expect(data.prompts[0]).toMatchObject({id:prompt.id,title:"[REDACTED] title",
      description:"[REDACTED] description",content:"[REDACTED] content"});
    expect(data.secrets[0]).toMatchObject({key:"ROUTE",note:"[REDACTED] note"});
  }
  const {providers,prompts,secrets} = await call("/settings");
  const id = providers.find((p: {id:string}) => p.id === "api:openai").id;
  const changed = await call("/settings/providers/" + encodeURIComponent(id), "PUT", {defaultModel:"dark-next"});
  expect(changed.provider).toMatchObject({id:"api:openai",defaultModel:"[REDACTED]-next"});
  const renamed = await call("/settings/prompts/" + prompts[0].id, "PUT", {title:"renamed"});
  expect(renamed.prompt).toMatchObject({id:prompt.id,title:"renamed",content:"[REDACTED] content"});
  expect((await call("/settings/secrets/" + secrets[0].key, "PUT", {value:secret})).secret.key).toBe("ROUTE");
});

test("newChatModel preserves sentinels and registered backend IDs when secrets match their substrings", async () => {
  await call("/settings/secrets/SENTINEL", "PUT", { value: "lastUsed" });
  await call("/settings/secrets/PROVIDER", "PUT", { value: "openai" });
  for (const [newChatModel, backendId, model] of [
    ["", "local:harness", undefined],
    ["api:openai", "api:openai", undefined],
    ["api:openai::gpt-4o", "api:openai", "gpt-4o"],
    ["lastUsed", "api:openai", "gpt-4o"],
  ] as const) {
    const saved = await call("/settings/chat", "PUT", { newChatModel });
    expect(saved.chat.newChatModel).toBe(newChatModel);
    expect((await call("/settings")).chat.newChatModel).toBe(newChatModel);
    const { session } = await call("/sessions", "POST", {}, 201);
    expect(session.backendId).toBe(backendId);
    expect(session.model).toBe(model);
  }
  await call("/settings/chat", "PUT", { newChatModel: "api:openai::custom-openai" }, 400);
  expect((await call("/sessions", "POST", { backendId: "api:openai" }, 201)).session.backendId).toBe("api:openai");
  await call("/sessions", "POST", { backendId: "unknown:openai" }, 400);
});

test("a later secret masks only the model part and keeps the registered default routable", async () => {
  await call("/settings/chat", "PUT", { newChatModel: "api:openai::openai-model" });
  await call("/settings/secrets/PROVIDER", "PUT", { value: "openai" });
  expect((await call("/settings")).chat.newChatModel).toBe("api:openai::[REDACTED]-model");
  const { session } = await call("/sessions", "POST", {}, 201);
  expect(session).toMatchObject({ backendId: "api:openai", model: "[REDACTED]-model" });
  expect((await call("/sessions")).sessions[0].backendId).toBe("api:openai");
});

test("backend IDs that become secrets after unload are masked on read, reset and update and rejected on reuse", async () => {
  const id = crypto.randomUUID();
  const mount = () => app.kernel.mountPlugin({
    name: "temporary-backend",
    setup(ctx) {
      ctx.registerBackend({
        id, kind: "local", name: "Temporary", description: "Temporary", available: () => true,
        async run() { throw new Error("No run expected"); },
      });
    },
  });
  await mount();
  await call("/settings/general", "PUT", { defaultBackendId: id });
  await call("/settings/chat", "PUT", { newChatModel: id });
  await app.kernel.unmountPlugin("temporary-backend");
  await call("/settings/secrets/ROTATED", "PUT", { value: id });
  const snapshot = await call("/settings");
  const reset = await call("/settings/reset", "POST", { namespace: "ui" });
  const general = await call("/settings/general", "PUT", { theme: "dark" });
  const chat = await call("/settings/chat", "PUT", { maxTokens: 512 });
  for (const data of [snapshot, reset, general, chat]) expect(JSON.stringify(data).includes(id)).toBe(false);
  for (const data of [snapshot, reset.settings, { ...general, ...chat }]) {
    expect(data.general.defaultBackendId).toBe("[REDACTED]");
    expect(data.chat.newChatModel).toBe("[REDACTED]");
  }
  await mount();
  await call("/settings/general", "PUT", { defaultBackendId: id }, 400);
  await call("/settings/chat", "PUT", { newChatModel: id }, 400);
  await call("/settings/chat", "PUT", { newChatModel: id + "::model" }, 400);
  await call("/settings/secrets/ROTATED", "PUT", { value: id.slice(0, 12) });
  expect((await call("/settings")).general.defaultBackendId === id).toBe(true);
  await call("/settings/chat", "PUT", { newChatModel: id + "::model" });
  await app.kernel.unmountPlugin("temporary-backend");
  expect((await call("/settings")).chat.newChatModel.includes(id.slice(0, 12))).toBe(false);
});

test("PUT /api/settings/:namespace derives from SETTINGS_DEFAULTS and default fallbacks are mutation-isolated", async () => {
  // Exercise the missing-row fallback path (before any PUT persists these namespaces)
  const { SettingsManager } = await import("../src/core/settings");
  const manager = new SettingsManager(app.store, []);
  const pa = manager.getPersonalAgent();
  pa.permissions.web = "deny";
  pa.routes.push({
    channel: "telegram",
    allowAutoStart: true,
  });
  const ch = manager.getChannels();
  ch.telegram.allowedUsers.push("mutated-user");
  const img = manager.getImageGen();
  img.customEndpoints.push({
    id: "ep1",
    protocol: "openai",
    baseUrl: "https://example.invalid/v1",
    model: "m1",
    apiKeySecret: "",
    allowLocalEndpoint: false,
  });
  expect(SETTINGS_DEFAULTS.personalAgent.permissions.web).toBe("allow");
  expect(SETTINGS_DEFAULTS.personalAgent.routes).toEqual([]);
  expect(SETTINGS_DEFAULTS.channels.telegram.allowedUsers).toEqual([]);
  expect(SETTINGS_DEFAULTS.imageGen.customEndpoints).toEqual([]);
  expect(manager.getPersonalAgent().routes).toEqual([]);
  expect(manager.getChannels().telegram.allowedUsers).toEqual([]);
  expect(manager.getImageGen().customEndpoints).toEqual([]);

  for (const ns of Object.keys(SETTINGS_DEFAULTS)) {
    const updated = await call("/settings/" + ns, "PUT", {});
    expect(updated).toHaveProperty(ns);
  }
  await call("/settings/nonexistentNamespace", "PUT", {}, 404);
  await call("/settings/toString", "PUT", {}, 404);

  // Memory secret check still blocks secrets while preserving fixed enum "builtin"
  await call("/settings/secrets/MEM_SECRET", "PUT", { value: "builtin" });
  await call("/settings/memory", "PUT", { source: "builtin" });
  await call("/settings/memory", "PUT", { embeddingModel: "sk-abcdefghij123456" }, 400);
});
