import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { fixture } from "./phase2-fixture";
import { createVidecyApp } from "../src/server/app";
import { createElement } from "react";
import { renderToStaticMarkup, renderToReadableStream } from "react-dom/server";
import { Markdown } from "../src/web/Markdown";
import { resolve } from "node:path";

test("optional contacts survive restart, reset and disable without leaking identities", async () => {
  await using f = await fixture();
  const file = f.options.pluginsDir + "/people-notes.ts";
  await Bun.write(file, Bun.file("plugins/people-notes.ts"));
  expect(await f.app.pluginHost.loadFile(file)).toMatchObject({ status: "disabled", defaultDisabled: true });
  const base = "ext/people-notes/";
  await f.call(base + "list", "GET", undefined, 404);
  expect(f.app.kernel.listTools().some((t) => t.name === "people_save")).toBe(false);
  await f.call("plugins/user%3Apeople-notes/enabled", "PUT", { enabled: true });
  await f.call("settings/secrets/TEST", "PUT", { value: f.secret });
  const { person } = await f.call(base + "create", "POST", {
    name: "Ada",
    aliases: ["Lovelace"],
    identities: { telegram: "42", discord: "ABC" },
    notes: f.secret,
  });
  expect(person.notes).toContain("REDACTED");
  expect((await f.call(base + "list?q=love")).people).toHaveLength(1);
  expect((await f.call(base + "resolve?channel=discord&identity=ABC")).person.id).toBe(person.id);
  await f.call(base + "update", "PUT", { id: person.id, role: "developer" });
  await f.call("settings/reset", "POST", { scope: "all" });
  const restarted = await createVidecyApp(f.options);
  try {
    expect(restarted.store.getStorageStats().tables).toMatchObject({
      people_notes: 1,
      memory_archives: 0,
      memory_embeddings: 0,
      agent_approvals: 0,
      agent_bg_runs: 0,
    });
    expect(restarted.kernel.listTools().some((t) => t.name === "people_search")).toBe(true);
    expect(restarted.store.people.get(person.id)?.role).toBe("developer");
  } finally {
    await restarted.close();
  }
  await f.call(base + "delete", "POST", { id: person.id });
  expect((await f.call(base + "list")).people).toEqual([]);
  await f.call("plugins/user%3Apeople-notes/enabled", "PUT", { enabled: false });
  await f.call(base + "list", "GET", undefined, 404);
});
test("recap opt-in, redaction, unread worker and read receipt", async () => {
  await using f = await fixture();
  const { store } = f.app;
  const session = store.createSession({
    cwd: f.options.cwd,
    backendId: "local",
    workerRole: "tester",
    parentSessionId: "lead",
  });
  const path = "sessions/" + session.id;
  await f.call("settings/secrets/TEST", "PUT", { value: f.secret });
  const displayed = store.appendMessage({ sessionId: session.id, role: "assistant", content: "done " + f.secret });
  expect(await f.call(path + "/recap", "POST")).toEqual({ enabled: false, recap: null });
  await f.call("settings/general", "PUT", { recapAwayMinutes: 0 }, 400);
  await f.call("settings/general", "PUT", { recapOnReturn: true });
  expect((await f.call(path + "/recap", "POST")).recap).toContain("done");
  const unread = async () => (await f.call("sessions")).sessions[0].unread;
  expect(await unread()).toBe(false);
  await f.call("settings/ui", "PUT", { showLeadChildrenInUnread: true });
  expect(await unread()).toBe(true);
  await f.call(path + "/read", "POST", { upToMessageId: displayed.id });
  expect(await unread()).toBe(false);
});
test("delayed receipts are scoped to the displayed message, monotone even with tied timestamps", async () => {
  await using f = await fixture();
  const { store } = f.app;
  const create = () => store.createSession({ cwd: f.options.cwd, backendId: "local" }).id;
  const id = create();
  const append = (sessionId: string) => store.appendMessage({ sessionId, role: "assistant", content: "reply" });
  const path = "sessions/" + id + "/read";
  const read = async (upToMessageId: string) => (await f.call(path, "POST", { upToMessageId })).session;
  const first = append(id);
  await Bun.sleep(5);
  const second = append(id);
  expect((await f.call(path, "POST", { upToCreatedAt: 0 })).session.unread).toBe(true);
  expect(await read(first.id)).toMatchObject({ unread: true, lastReadAt: first.createdAt });
  await f.call(path, "POST", { upToMessageId: append(create()).id }, 400);
  await f.call(path, "POST", { upToMessageId: "missing" }, 400);
  await f.call(path, "POST", {}, 400);
  expect(store.getSession(id)?.unread).toBe(true);
  const third = append(id);
  const db = new Database(f.options.dbPath);
  db.run("UPDATE messages SET created_at=? WHERE id=?", [second.createdAt, third.id]);
  db.close();
  expect((await read(second.id)).unread).toBe(true);
  expect(await read(third.id)).toMatchObject({ unread: false, lastReadAt: second.createdAt });
  expect(await read(first.id)).toMatchObject({ unread: false, lastReadAt: second.createdAt });
});
test("only safe svg and structured diagrams replace code on opt-in", async () => {
  for (const [lang, src, ok] of [
    ["svg", '<svg viewBox="0 0 8 8"><circle r="2"/></svg>', true],
    ...["<script/>", "<foreignObject/>", '<image href="x"/>', '<g onclick="x"/>', "<text>javascript:</text>"].map(
      (x) => ["svg", "<svg>" + x + "</svg>", false] as const,
    ),
    ...["bar", "flow", "kpi"].map(
      (type) => ["infographic", JSON.stringify({ type, items: [{ label: "ok", value: 5 }] }), true] as const,
    ),
  ] as const) {
    const text = "\x60\x60\x60" + lang + "\n" + src + "\n\x60\x60\x60";
    expect(renderToStaticMarkup(createElement(Markdown, { text }))).toContain("code-block");
    const stream = await renderToReadableStream(createElement(Markdown, { text, infographicEnabled: true }));
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html.includes("<svg")).toBe(ok);
    expect(html.includes("code-block")).toBe(!ok);
  }
});
test("skill extraction respects tools, isolation, review, auto-save and collisions", async () => {
  await using f = await fixture();
  const { kernel, store } = f.app,
    cwd = f.options.cwd;
  await f.app.pluginHost.loadFile(resolve("plugins/local-skills.ts"));
  let count = 5;
  await kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerPreset({ id: "ordinary", name: "普通", instructions: "", isolated: false });
      ctx.registerPreset({ id: "private", name: "隔离", instructions: "", isolated: true });
      ctx.registerBackend({
        id: "trace",
        name: "trace",
        description: "",
        kind: "local",
        available: () => true,
        async run(_, emit) {
          for (let i = 0; i < count; i++) {
            emit({ type: "tool_call", id: String(i), name: "read", input: {} });
            emit({ type: "tool_result", id: String(i), name: "read", output: "ok" });
          }
          emit({ type: "text_delta", text: "verified" });
        },
      });
    },
  });
  const run = (isolated = false, prompt = "review") =>
    kernel.runTurn(
      {
        sessionId: store.createSession({ cwd, backendId: "trace", isolated }).id,
        prompt,
        history: [],
        systemPrompt: "",
        cwd,
        backendId: "trace",
        signal: new AbortController().signal,
      },
      () => {},
    );
  const path = "ext/local-skills/drafts",
    drafts = async () => (await f.call(path)).drafts;
  await run();
  expect(await drafts()).toEqual([]);
  await f.call("settings/skills", "PUT", { minToolCalls: 2 }, 400);
  await f.call("settings/skills", "PUT", { extractionEnabled: true });
  await run(true);
  count = 4;
  await run();
  expect(await drafts()).toEqual([]);
  count = 5;
  await run();
  const [draft] = await drafts();
  const file = Bun.file(cwd + "/.videcy/skills/" + draft.name + "/SKILL.md");
  expect(await file.exists()).toBe(false);
  await f.call(path + "/approve", "POST", { id: draft.id });
  expect(await file.text()).toContain("verified");
  await f.call("settings/skills", "PUT", { autoSave: true });
  await Bun.write(file, "manual");
  await run();
  expect(await file.text()).toBe("manual");
  const [collision] = await drafts();
  await f.call(path + "/dismiss", "POST", { id: collision.id });
  await run(false, "deploy");
  expect(await drafts()).toEqual([]);
  expect((await f.call("ext/local-skills/list")).skills).toHaveLength(2);
  await f.call("settings/skills","PUT",{autoSave:false});
  const id=store.createSession({cwd,backendId:"trace"}).id;
  count=2;
  await f.run(id,"prepare");
  expect(await drafts()).toHaveLength(0);
  count=3;
  await f.run(id,"finish");
  const [combined]=await drafts();
  expect(combined.sourceText).toContain("5. read");
  await f.call(path + "/dismiss", "POST", { id: combined.id });
  const withPreset = store.createSession({ cwd, backendId: "trace" }).id;
  count = 2;
  await f.run(withPreset, "prepare", { presetId: "ordinary" });
  await f.run(withPreset, "private", { presetId: "private" });
  expect(await drafts()).toHaveLength(0);
  count = 3;
  await f.run(withPreset, "finish preset", { presetId: "ordinary" });
  const queued = await drafts();
  expect(queued).toHaveLength(1);
  expect(queued[0].sourceText.match(/\d+\. read/g)).toHaveLength(5);
  await f.call(path + "/dismiss", "POST", { id: queued[0].id });

  // Legacy preset turns have no isolation snapshot, even for currently public presets.
  const legacy = store.createSession({ cwd, backendId: "trace" }).id;
  for (const m of store.listMessages(withPreset).filter((m) => m.role === "assistant").slice(0, 2)) {
    store.appendMessage({ sessionId: legacy, role: "assistant", content: m.content,
      meta: { presetId: m.meta?.presetId, toolCalls: m.meta?.toolCalls } });
  }
  await f.run(legacy, "finish legacy");
  expect(await drafts()).toEqual([]);
  const plain = store.createSession({ cwd, backendId: "trace" }).id;
  const prior = store.listMessages(id).find((m) => m.role === "assistant")!;
  store.appendMessage({ sessionId: plain, role: "assistant", content: prior.content, meta: { toolCalls: prior.meta?.toolCalls } });
  await f.run(plain, "finish without preset");
  expect((await drafts())[0].sourceText.match(/\d+\. read/g)).toHaveLength(5);
  await f.call(path + "/dismiss", "POST", { id: (await drafts())[0].id });

  const privateSession = store.createSession({ cwd, backendId: "trace", isolated: true }).id;
  count = 2;
  await f.run(privateSession, "isolated session");
  store.updateSession(privateSession, { isolated: false });
  count = 3;
  await f.run(privateSession, "shared session");
  expect(await drafts()).toEqual([]);
});

for (const isolated of [true, false]) {
  test(`skill history preserves isolation after preset changes from ${isolated} to ${!isolated}`, async () => {
    await using f = await fixture();
    const { kernel, store, pluginHost } = f.app;
    await pluginHost.loadFile(resolve("plugins/agent-presets.ts"));
    await pluginHost.loadFile(resolve("plugins/local-skills.ts"));
    await kernel.mountPlugin({
      name: "trace-isolation",
      setup(ctx) {
        ctx.registerBackend({
          id: "trace", kind: "local", name: "trace", description: "", available: () => true,
          async run(req, emit) {
            const name = req.presetId ? "previous" : "current";
            for (let i = 0; i < (req.presetId ? 2 : 3); i++) {
              emit({ type: "tool_call", id: String(i), name, input: {} });
              emit({ type: "tool_result", id: String(i), name, output: "ok" });
            }
            emit({ type: "text_delta", text: "done" });
          },
        });
      },
    });
    await f.call("settings/skills", "PUT", { extractionEnabled: true });
    await f.call("agents/presets", "POST", { id: "mutable", name: "mode", instructions: "work", isolated }, 201);
    const id = store.createSession({ cwd: f.options.cwd, backendId: "trace" }).id;
    await f.run(id, "prepare", { presetId: "mutable" });
    const legacy = store.createSession({ cwd: f.options.cwd, backendId: "trace" }).id;
    const prior = store.listMessages(id).at(-1)!;
    store.appendMessage({ sessionId: legacy, role: "assistant", content: prior.content,
      meta: { presetId: "mutable", toolCalls: prior.meta?.toolCalls } });
    await f.call("agents/presets/mutable", "PUT", { isolated: !isolated });
    expect(kernel.listPresets().find((p) => p.id === "mutable")?.isolated).toBe(!isolated);
    await f.run(legacy, "finish legacy");
    expect((await f.call("ext/local-skills/drafts")).drafts).toEqual([]);
    await f.run(id, "finish");
    const { drafts } = await f.call("ext/local-skills/drafts");
    expect(drafts).toHaveLength(isolated ? 0 : 1);
    if (!isolated) expect(drafts[0].sourceText).toContain("1. previous");
    const replies = store.listMessages(id).filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.meta?.isolated)).toEqual([isolated, false]);
  });
}

test("explicit opt-in persists, deletion clears it and old databases stay disabled", async () => {
  await using f = await fixture();
  const { pluginHost, store } = f.app;
  const file = f.options.pluginsDir + "/optional.ts";
  const source =
    'export default {name:"user:optional",defaultDisabled:true,setup(ctx){ctx.provideService("optional",true)}}';
  await Bun.write(file, source);
  expect((await pluginHost.loadFile(file)).status).toBe("disabled");
  await pluginHost.setPluginEnabled("user:optional", true);
  expect(store.getSetting("plugins:enabled")).toEqual(["user:optional"]);
  expect(f.app.kernel.getService("optional")).toBe(true);
  await pluginHost.deletePlugin("optional.ts");
  expect(store.getSetting("plugins:enabled")).toEqual([]);
  await Bun.write(file, source);
  expect((await pluginHost.loadFile(file)).status).toBe("disabled");
});
