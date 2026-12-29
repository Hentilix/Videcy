import { describe, expect, test } from "bun:test";
import { buildSearchSnippet, escapeLikePattern, SessionStore } from "../src/core/store";

describe("SessionStore (SQLite unified session sovereignty)", () => {
  test("persists sessions, messages, and preserves history across backend switches", () => {
    const store = new SessionStore(":memory:");

    const session = store.createSession({
      title: "Cross-subscription thread",
      backendId: "cli:codex",
      cwd: "/tmp/repo",
    });

    store.appendMessage({
      sessionId: session.id,
      role: "user",
      content: "Draft architecture",
      backendId: "cli:codex",
    });
    store.appendMessage({
      sessionId: session.id,
      role: "assistant",
      content: "Here is the architecture...",
      backendId: "cli:codex",
    });

    // Switch subscription mid-thread
    const updated = store.updateSession(session.id, { backendId: "cli:agy" });
    expect(updated?.backendId).toBe("cli:agy");

    store.appendMessage({
      sessionId: session.id,
      role: "user",
      content: "Now review it",
      backendId: "cli:agy",
    });

    const messages = store.listMessages(session.id);
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.backendId)).toEqual(["cli:codex", "cli:codex", "cli:agy"]);

    expect(store.deleteSession(session.id)).toBe(true);
    expect(store.listMessages(session.id)).toHaveLength(0);
    store.close();
  });
});

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("legacy database, tied timestamps, independent copies, deletion, rollback and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-branch-"));
  const path = join(dir, "store.db");
  const db = new Database(path);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, backend_id TEXT,
    model TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO sessions VALUES ('parent','plan','test:a','custom','/work',1,1)`);
  let store = new SessionStore(path);
  try {
    for (let i=0; i<6; i++) {
      store.appendMessage({sessionId:"parent", role:i%2?"assistant":"user",
        content:String(i), backendId:"test:a", model:"custom", meta:{n:i}});
    }
    db.exec("UPDATE messages SET created_at=100");
    const prefix = store.listMessages("parent").slice(0,4);
    const point = prefix[3]!.id;
    expect(store.branchSession("parent",prefix[0]!.id,"test:b")).toBe("invalid");
    expect(store.branchSession("other",point,"test:b")).toBe("missing");
    db.exec(`CREATE TRIGGER fail_copy BEFORE INSERT ON messages WHEN NEW.content='2'
      BEGIN SELECT RAISE(ABORT, 'copy failed'); END`);
    expect(()=>store.branchSession("parent",point,"test:b")).toThrow("copy failed");
    expect(store.listSessions()).toHaveLength(1);
    db.exec("DROP TRIGGER fail_copy");
    const child = store.branchSession("parent",point,"test:b");
    if (typeof child === "string") throw new Error(child);
    expect(child.model).toBeUndefined();
    expect(child.cwd).toBe("/work");
    expect(store.branchSession(child.id,point,"test:a")).toBe("missing");
    const copy = store.listMessages(child.id);
    expect(copy).toHaveLength(4);
    copy.forEach((m,i)=>{
      expect(m.id).not.toBe(prefix[i]!.id);
      expect(m).toEqual({...prefix[i]!,id:m.id,sessionId:child.id});
    });
    store.appendMessage({sessionId:child.id,role:"user",content:"only here"});
    expect(store.listMessages("parent")).toHaveLength(6);
    store.deleteSession("parent");
    store.close();
    store = new SessionStore(path);
    expect(store.getSession(child.id)?.branch).toEqual({
      parentId:"parent", messageId:point, inheritedCount:4,
    });
    expect(store.listMessages(child.id).map(m=>m.content)).toEqual(["0","1","2","3","only here"]);
  } finally {
    store.close();
    db.close();
    rmSync(dir, {recursive:true});
  }
});

test("usage counts original replies only, tolerates malformed and missing metadata, averages measured durations", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-stats-"));
  const path = join(dir, "store.db");
  const store = new SessionStore(path);
  const db = new Database(path);
  try {
    const zero = { replies:0, inputTokens:0, outputTokens:0, cachedInputTokens:0, costUsd:0, avgDurationMs:0 };
    expect(store.getUsageStats()).toEqual({totals:zero, byBackend:[]});
    const {id} = store.createSession({cwd:"/tmp",backendId:"api:a"});
    store.appendMessage({sessionId:id, role:"user", content:"go", meta:{usage:{inputTokens:200}}});
    const reply = store.appendMessage({sessionId:id, role:"assistant", content:"yes", backendId:"api:a",
      meta:{durationMs:10,usage:{inputTokens:10, outputTokens:2, cachedInputTokens:4, costUsd:0.5, contextTokens:900}}});
    const child = store.branchSession(id,reply.id,"local:harness");
    if (typeof child==="string") throw new Error(child);
    const local = {sessionId:child.id, role:"assistant" as const, content:"ok", backendId:"local:harness"};
    store.appendMessage({...local,meta:{durationMs:0}});
    store.appendMessage({...local,meta:{durationMs:-2,usage:{inputTokens:-1}}});
    store.appendMessage(local);
    const broken = store.appendMessage(local);
    db.query("UPDATE messages SET meta_json='{' WHERE id=?").run(broken.id);
    db.exec("UPDATE messages SET created_at=1");
    const stats = store.getUsageStats();
    const measured = {replies:1, inputTokens:10, outputTokens:2, cachedInputTokens:4, costUsd:0.5, avgDurationMs:10};
    expect(stats.totals).toEqual({...measured,replies:5,avgDurationMs:5});
    expect(stats.byBackend).toHaveLength(2);
    expect(stats.byBackend).toContainEqual({...measured,backendId:"api:a"});
    expect(stats.byBackend).toContainEqual({...zero,backendId:"local:harness",replies:4});
  } finally {
    store.close();
    db.close();
    rmSync(dir,{recursive:true});
  }
});

test("deep tool input beyond SQLite JSON depth still contributes usage exactly once", () => {
  const store = new SessionStore(":memory:");
  try {
    const backendId = "test:deep";
    const {id} = store.createSession({cwd:"/tmp",backendId});
    let input: unknown = "leaf";
    for (let i=0; i<1100; i++) input = {child:input};
    const usage = {inputTokens:41, outputTokens:5, cachedInputTokens:12, costUsd:0.25};
    const reply = store.appendMessage({sessionId:id, role:"assistant", backendId, content:"deep", meta:{
      usage, durationMs:17, toolCalls:[{id:"deep",name:"inspect",input,status:"running"}],
    }});
    expect(store.listMessages(id)[0]!.meta?.usage).toEqual(usage);
    expect(typeof store.branchSession(id,reply.id,backendId)).toBe("object");
    const totals = {...usage,replies:1,avgDurationMs:17};
    expect(store.getUsageStats()).toEqual({totals,byBackend:[{backendId,...totals}]});
  } finally { store.close(); }
});

test("organizing a migrated legacy thread preserves its messages and gives branches the group only", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-organize-"));
  const path = join(dir, "store.db");
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, backend_id TEXT, model TEXT,
      cwd TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT,
      backend_id TEXT, model TEXT, meta_json TEXT, created_at INTEGER);
    INSERT INTO sessions VALUES ('s','Old','local:harness','custom','/work',1,1);
    INSERT INTO messages VALUES ('m','s','assistant','original','local:harness','custom',NULL,1);
  `);
  legacy.close();
  let store = new SessionStore(path);
  try {
    expect(store.getSession("s")?.archivedAt).toBeUndefined();
    expect(store.getSession("s")?.groupName).toBeUndefined();
    const saved = store.updateSession("s", {groupName:"  项目 ", archived:true})!;
    expect(saved.archivedAt).toBeNumber();
    store.close();
    store = new SessionStore(path);
    expect(store.listSessions()).toEqual([]);
    expect(store.listGroups("archived")).toEqual(["项目"]);
    expect(store.listMessages("s")[0]?.content).toBe("original");
    expect(store.updateSession("s", {archived:true})?.archivedAt).toBe(saved.archivedAt);
    const child = store.branchSession("s","m","local:harness");
    if (typeof child === "string") throw new Error(child);
    expect(child).toMatchObject({groupName:"项目", model:"custom", cwd:"/work"});
    expect(child.archivedAt).toBeUndefined();
    expect(store.listSessions()).toEqual([child]);
    const db = new Database(path);
    db.exec("UPDATE sessions SET updated_at=1");
    db.close();
    store.updateSession("s", {archived:false});
    expect(store.listSessions().map(s=>s.id)).toEqual(["s",child.id]);
    expect(store.listGroups("all")).toEqual(["项目"]);
    expect(store.updateSession("s", {groupName:"  "})?.groupName).toBeUndefined();
    expect(store.updateSession(child.id, {groupName:null})?.groupName).toBeUndefined();
    expect(store.listGroups()).toEqual([]);
  } finally {
    store.close();
    rmSync(dir, {recursive:true});
  }
});

test("session search uses literal Unicode substrings and stable ordering, groups match exactly", () => {
  const store = new SessionStore(":memory:");
  try {
    const add = (title:string,groupName:string) => store.createSession({title, groupName, cwd:"/work", backendId:"test:a"});
    const a = add("Café_100%", " Beta ");
    const b = add("Cafe", "Alpha");
    const c = add("Café", "Beta");
    expect(store.listSessions().map(s=>s.id)).toEqual([c.id,b.id,a.id]);
    expect(store.listSessions({q:" FÉ_ "}).map(s=>s.id)).toEqual([a.id]);
    expect(store.listSessions({q:"%"}).map(s=>s.id)).toEqual([a.id]);
    expect(store.listSessions({q:"beta", group:"Beta"}).map(s=>s.id)).toEqual([c.id,a.id]);
    expect(store.listSessions({group:"beta"})).toEqual([]);
    expect(store.listGroups()).toEqual(["Alpha","Beta"]);
    store.updateSession(b.id,{archived:true});
    expect(store.listGroups()).toEqual(["Beta"]);
    expect(store.listSessions({archived:"archived",q:"WORK"}).map(s=>s.id)).toEqual([b.id]);
  } finally { store.close(); }
});

test("session search matches Greek sigma inside words and at the end of the query", () => {
  const store = new SessionStore(":memory:");
  try {
    const {id} = store.createSession({title:"ΟΣΑ",backendId:"local:harness",cwd:"/tmp"});
    for (const q of ["ΟΣ", "οσ", "ος"]) expect(store.listSessions({q}).map(s=>s.id)).toEqual([id]);
  } finally { store.close(); }
});

test("session search folds upper and lower sharp S across title, group and path", () => {
  const store = new SessionStore(":memory:");
  try {
    const base = {backendId:"local:harness",cwd:"/tmp"};
    const a = store.createSession({...base,title:"Straße"});
    const b = store.createSession({...base,groupName:"STRAẞE"});
    const c = store.createSession({...base,cwd:"/STRASSE"});
    for (const q of ["Straße","straße","STRASSE","STRAẞE"]) {
      expect(store.listSessions({q}).map(s=>s.id)).toEqual([c.id,b.id,a.id]);
    }
  } finally { store.close(); }
});

test("searchSessions searches messages and titles with literal LIKE escaping, SQL injection safety, filters, deduplication and snippet truncation", () => {
  const store = new SessionStore(":memory:");
  try {
    expect(escapeLikePattern("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
    expect(store.searchSessions({ q: "   " })).toEqual([]);

    const s1 = store.createSession({ title: "Alpha Needle Title", cwd: "/work/a", backendId: "local:harness", groupName: "Core" });
    const s2 = store.createSession({ title: "Beta Session", cwd: "/work/a", backendId: "cli:codex" });
    const s3 = store.createSession({ title: "Gamma Archived", cwd: "/work/b", backendId: "api:deepseek" });
    const s4 = store.createSession({ title: "Special 100%_path\\ok", cwd: "/work/a", backendId: "local:harness" });

    // Multiple matching messages in s2: should deduplicate and pick the latest message
    store.appendMessage({ sessionId: s2.id, role: "user", content: "First needle mention in s2" });
    const latestS2Msg = store.appendMessage({
      sessionId: s2.id,
      role: "assistant",
      content: `${"prefix ".repeat(15)}latest NEEDLE with\n\tnewlines and ${"suffix ".repeat(20)}`,
    });

    // s3 matches in message and is archived
    const s3Msg = store.appendMessage({ sessionId: s3.id, role: "user", content: "Archived needle context" });
    store.updateSession(s3.id, { archived: true });

    // s4 has literal %, _, \ in message
    const s4Msg = store.appendMessage({ sessionId: s4.id, role: "assistant", content: "Progress is 100%_done\\verified" });

    // Search "needle": hits s3 (archived, latest), s2 (message, deduped to latestS2Msg), s1 (title only)
    const allHits = store.searchSessions({ q: "needle" });
    expect(allHits.map(h => h.sessionId)).toContain(s1.id);
    expect(allHits.map(h => h.sessionId)).toContain(s2.id);
    expect(allHits.map(h => h.sessionId)).toContain(s3.id);
    expect(allHits).toHaveLength(3);

    const hitS2 = allHits.find(h => h.sessionId === s2.id)!;
    expect(hitS2.matchKind).toBe("message");
    expect(hitS2.messageId).toBe(latestS2Msg.id);
    expect(hitS2.role).toBe("assistant");
    expect(hitS2.snippet.length).toBeLessThanOrEqual(120);
    expect(hitS2.snippet).toContain("latest NEEDLE with newlines");
    expect(hitS2.snippet.startsWith("…")).toBe(true);
    expect(hitS2.snippet.endsWith("…")).toBe(true);

    const hitS1 = allHits.find(h => h.sessionId === s1.id)!;
    expect(hitS1.matchKind).toBe("title");
    expect(hitS1.messageId).toBeUndefined();
    expect(hitS1.role).toBeUndefined();
    expect(hitS1.groupName).toBe("Core");

    const hitS3 = allHits.find(h => h.sessionId === s3.id)!;
    expect(hitS3.matchKind).toBe("message");
    expect(hitS3.messageId).toBe(s3Msg.id);
    expect(hitS3.archivedAt).toBeDefined();

    // Filter by archived
    expect(store.searchSessions({ q: "needle", archived: "active" }).map(h => h.sessionId)).not.toContain(s3.id);
    expect(store.searchSessions({ q: "needle", archived: "archived" }).map(h => h.sessionId)).toEqual([s3.id]);

    // Filter by cwd
    expect(store.searchSessions({ q: "needle", cwd: "/work/b" }).map(h => h.sessionId)).toEqual([s3.id]);
    expect(store.searchSessions({ q: "needle", cwd: "/work/a" }).map(h => h.sessionId)).not.toContain(s3.id);

    // Limit clamping
    expect(store.searchSessions({ q: "needle", limit: 1 })).toHaveLength(1);
    expect(store.searchSessions({ q: "needle", limit: 0 })).toHaveLength(1);

    // Literal LIKE wildcards (%, _, \) must not act as wildcards
    expect(store.searchSessions({ q: "100%_done\\verified" }).map(h => ({ id: h.sessionId, msg: h.messageId }))).toEqual([
      { id: s4.id, msg: s4Msg.id },
    ]);
    expect(store.searchSessions({ q: "%" }).map(h => h.sessionId)).toEqual([s4.id]);
    expect(store.searchSessions({ q: "_" }).map(h => h.sessionId)).toEqual([s4.id]);
    expect(store.searchSessions({ q: "\\" }).map(h => h.sessionId)).toEqual([s4.id]);

    // SQL injection payload is safely parameterized and returns 0 hits without corrupting DB
    expect(store.searchSessions({ q: "' OR 1=1 --" })).toEqual([]);
    expect(store.searchSessions({ q: "'; DROP TABLE messages; --" })).toEqual([]);
    expect(store.listMessages(s2.id)).toHaveLength(2);

    // buildSearchSnippet fallback when query not found
    const fallback = buildSearchSnippet("a".repeat(200), "missing", 40);
    expect(fallback.length).toBeLessThanOrEqual(40);
    expect(fallback.endsWith("…")).toBe(true);
  } finally {
    store.close();
  }
});

test("buildSearchSnippet preserves UTF-16 surrogate pairs, collapses query whitespace, and keeps long keywords intact", () => {
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  // Fallback truncation on emoji-only text must not split a surrogate pair
  const emojiFallback = buildSearchSnippet("😀".repeat(80), "missing", 120);
  expect(emojiFallback.length).toBeLessThanOrEqual(120);
  expect(emojiFallback.endsWith("…")).toBe(true);
  expect(loneSurrogateRe.test(emojiFallback)).toBe(false);

  // Match window boundaries landing on emoji / CJK Ext-B surrogate pairs must stay well-formed
  const emojiAroundMatch = buildSearchSnippet(`a${"😀".repeat(40)}TARGET${"𠮷".repeat(40)}`, "TARGET", 60);
  expect(emojiAroundMatch).toContain("TARGET");
  expect(emojiAroundMatch.startsWith("…")).toBe(true);
  expect(emojiAroundMatch.endsWith("…")).toBe(true);
  expect(loneSurrogateRe.test(emojiAroundMatch)).toBe(false);

  // Multi-whitespace query aligns with normalized text so match context is preserved
  const spacedText = `${"prefix ".repeat(25)}alpha\n\t  beta${" suffix".repeat(25)}`;
  const spacedSnippet = buildSearchSnippet(spacedText, "alpha  \n beta", 120);
  expect(spacedSnippet).toContain("alpha beta");
  expect(spacedSnippet.length).toBeLessThanOrEqual(120);

  // Long keyword (100 chars within 120 maxLen) is not truncated
  const longKey = "K".repeat(100);
  const longText = `${"x".repeat(80)}${longKey}${"y".repeat(80)}`;
  const longSnippet = buildSearchSnippet(longText, longKey, 120);
  expect(longSnippet).toContain(longKey);
  expect(longSnippet.length).toBeLessThanOrEqual(120);

  // Very long keyword (> maxLen) still keeps the entire keyword intact for highlighting
  const veryLongKey = "V".repeat(150);
  const veryLongText = `${"a".repeat(60)}${veryLongKey}${"b".repeat(60)}`;
  const veryLongSnippet = buildSearchSnippet(veryLongText, veryLongKey, 120);
  expect(veryLongSnippet).toContain(veryLongKey);
});

test("importSession atomically creates a new session and message IDs without overwriting existing data", async () => {
  const { formatSessionExportJson, validateSessionImportPayload } = await import("../src/core/context");
  const store = new SessionStore(":memory:");
  try {
    const parent = store.createSession({ title: "Original", backendId: "test:a", model: "m1", cwd: "/tmp", groupName: "Work" });
    const m1 = store.appendMessage({ sessionId: parent.id, role: "user", content: "hello" });
    const m2 = store.appendMessage({
      sessionId: parent.id,
      role: "assistant",
      content: "reply",
      backendId: "test:a",
      model: "m1",
      meta: {
        thinking: "step 1",
        toolCalls: [{ id: "tc1", name: "read", input: { path: "a.ts" }, output: "ok", status: "ok" }],
        usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.01 },
        durationMs: 55,
      },
    });
    const child = store.branchSession(parent.id, m2.id, "test:b");
    if (typeof child === "string") throw new Error(child);
    store.updateSession(child.id, { archived: true });
    const archivedChild = store.getSession(child.id)!;
    const exported = formatSessionExportJson(archivedChild, store.listMessages(child.id));

    const validated = validateSessionImportPayload(exported);
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error(validated.error);

    const imported = store.importSession({
      session: { ...validated.data.session, cwd: "/tmp" },
      messages: validated.data.messages,
    });
    expect(imported.importedMessages).toBe(2);
    expect(imported.session.id).not.toBe(child.id);
    expect(imported.session.title).toBe(archivedChild.title);
    expect(imported.session.groupName).toBe("Work");
    expect(imported.session.archivedAt).toBe(archivedChild.archivedAt);
    expect(imported.session.branch).toEqual(archivedChild.branch);

    const importedMsgs = store.listMessages(imported.session.id);
    expect(importedMsgs).toHaveLength(2);
    expect(importedMsgs[0]!.id).not.toBe(m1.id);
    expect(importedMsgs[1]!.id).not.toBe(m2.id);
    expect(importedMsgs[0]!.sessionId).toBe(imported.session.id);
    expect(importedMsgs[1]!.meta).toEqual(m2.meta);

    // Original sessions remain intact
    expect(store.getSession(child.id)?.id).toBe(child.id);
    expect(store.listMessages(child.id)).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("validateSessionImportPayload rejects prototype pollution, deep/invalid meta, unsafe timestamps and overlong fields", async () => {
  const { validateSessionImportPayload } = await import("../src/core/context");
  const validBase = () => ({
    schemaVersion: 1,
    session: { title: "Safe", backendId: "local:harness" },
    messages: [{ role: "user", content: "hi" }],
  });

  // Prototype pollution keys via JSON.parse at root, session, message and nested meta
  const protoPayloads = [
    '{"schemaVersion":1,"__proto__":{"polluted":true},"session":{"title":"a","backendId":"b"},"messages":[]}',
    '{"schemaVersion":1,"session":{"title":"a","backendId":"b","constructor":{"x":1}},"messages":[]}',
    '{"schemaVersion":1,"session":{"title":"a","backendId":"b","branch":{"parentId":"p","messageId":"m","inheritedCount":0,"prototype":{}}},"messages":[]}',
    '{"schemaVersion":1,"session":{"title":"a","backendId":"b"},"messages":[{"role":"user","content":"x","__proto__":{"x":1}}]}',
    '{"schemaVersion":1,"session":{"title":"a","backendId":"b"},"messages":[{"role":"assistant","content":"x","meta":{"__proto__":{"polluted":true}}}]}',
    '{"schemaVersion":1,"session":{"title":"a","backendId":"b"},"messages":[{"role":"assistant","content":"x","meta":{"nested":{"constructor":{"prototype":{"x":1}}}}}]}',
  ];
  for (const raw of protoPayloads) {
    const res = validateSessionImportPayload(JSON.parse(raw));
    expect(res.ok).toBe(false);
  }

  // Deeply nested meta (> 16 levels) rejected
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 18; i++) deep = { child: deep };
  const deepPayload = validBase();
  (deepPayload.messages[0] as Record<string, unknown>).meta = deep;
  expect(validateSessionImportPayload(deepPayload).ok).toBe(false);

  // Invalid known trace field types in meta rejected
  for (const badMeta of [
    { thinking: 123 },
    { durationMs: -5 },
    { toolCalls: "not-array" },
    { usage: [1, 2] },
  ]) {
    const p = validBase();
    (p.messages[0] as Record<string, unknown>).meta = badMeta;
    expect(validateSessionImportPayload(p).ok).toBe(false);
  }

  // Unsafe / out-of-range timestamps rejected
  for (const badTs of [1e20, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER, -1, 1.5]) {
    expect(validateSessionImportPayload({ ...validBase(), session: { title: "a", backendId: "b", createdAt: badTs } }).ok).toBe(false);
    expect(validateSessionImportPayload({ ...validBase(), session: { title: "a", backendId: "b", updatedAt: badTs } }).ok).toBe(false);
    expect(validateSessionImportPayload({ ...validBase(), session: { title: "a", backendId: "b", archivedAt: badTs } }).ok).toBe(false);
    expect(validateSessionImportPayload({
      ...validBase(),
      messages: [{ role: "user", content: "hi", createdAt: badTs }],
    }).ok).toBe(false);
  }

  // Overlong cwd (> 4096) and overlong message content (> 2 MiB chars) rejected
  expect(validateSessionImportPayload({
    ...validBase(),
    session: { title: "a", backendId: "b", cwd: "/".repeat(4097) },
  }).ok).toBe(false);
  expect(validateSessionImportPayload({
    ...validBase(),
    messages: [{ role: "user", content: "a".repeat(2 * 1024 * 1024 + 1) }],
  }).ok).toBe(false);
});

test("pinned sessions sort above unpinned sessions and favorite filter works", () => {
  const store = new SessionStore(":memory:");
  try {
    const first = store.createSession({ title: "First", backendId: "test:a", cwd: "/tmp" });
    const second = store.createSession({ title: "Second", backendId: "test:a", cwd: "/tmp" });
    const third = store.createSession({ title: "Third", backendId: "test:a", cwd: "/tmp" });

    // Pin the oldest session and favorite the middle one
    const pinnedFirst = store.updateSession(first.id, { pinned: true });
    expect(pinnedFirst?.pinnedAt).toBeTypeOf("number");
    const favSecond = store.updateSession(second.id, { favorite: true });
    expect(favSecond?.favorite).toBe(true);

    const listed = store.listSessions();
    expect(listed.map(s => s.id)[0]).toBe(first.id);
    expect(listed.map(s => s.id)).toContain(third.id);

    const favOnly = store.listSessions({ favorite: true });
    expect(favOnly.map(s => s.id)).toEqual([second.id]);

    // Unpin restores normal updatedAt ordering
    const unpinned = store.updateSession(first.id, { pinned: false });
    expect(unpinned?.pinnedAt).toBeUndefined();
  } finally {
    store.close();
  }
});

test("compact keeps SQLite history and billing intact through branch, import and repeat", async () => {
  const { contextHistory, formatSessionExportJson, validateSessionImportPayload } = await import("../src/core/context");
  const store = new SessionStore(":memory:");
  try {
    const session = store.createSession({backendId:"test:a",cwd:"/work"});
    const append = (content:string) => store.appendMessage({sessionId:session.id,role:"assistant",content,meta:{usage:{inputTokens:8}}});
    for (let i=0;i<10;i++) append(String(i));
    const command = store.appendMessage({sessionId:session.id,role:"user",content:"/compact"});
    const original = store.listMessages(session.id);
    const usage = store.getUsageStats();
    expect(store.compactSession(session.id,{excludeMessageIds:[command.id]}).kind).toBe("compacted");
    expect(store.compactSession(session.id).kind).toBe("skipped");
    expect(store.listMessages(session.id).slice(0,-1)).toEqual(original);
    expect(store.getUsageStats()).toEqual(usage);
    const reply = append("done");
    const child = store.branchSession(session.id,reply.id,"test:a");
    if (typeof child === "string") throw Error(child);
    const checked = validateSessionImportPayload(formatSessionExportJson(session,store.listMessages(session.id)));
    if (!checked.ok) throw Error(checked.error);
    const imported = store.importSession({...checked.data,session:{...checked.data.session,cwd:"/work"}});
    for (const id of [session.id,child.id,imported.session.id]) {
      const list = () => store.listMessages(id);
      const active = () => contextHistory("test:a",list());
      expect(active().slice(1).map(m=>m.content)).toEqual(["6","7","8","9","done"]);
      if (id===child.id) expect(active()[0]!.meta?.compaction).toMatchObject({coveredUntilMessageId:list()[5]!.id,excludedMessageIds:[list()[10]!.id]});
      expect(store.compactSession(id)).toMatchObject({kind:"compacted",stats:{coveredCount:2,totalCoveredMessages:7}});
      expect(active().slice(1).map(m=>m.content)).toEqual(["7","8","9","done"]);
      expect(store.compactSession(id,{keepRecent:0}).kind).toBe("compacted");
      expect(active()).toHaveLength(1);
    }
  } finally { store.close(); }
});

test("immediate keep=0 compaction follows 500 imported messages without timestamps", async () => {
  const { contextHistory, validateSessionImportPayload } = await import("../src/core/context");
  const store = new SessionStore(":memory:");
  try {
    const parsed = validateSessionImportPayload({
      schemaVersion: 1, session: { title: "batch", backendId: "test:a" },
      messages: Array.from({ length: 500 }, (_, i) => ({ role: "user", content: String(i) })),
    });
    if (!parsed.ok) throw Error(parsed.error);
    const { session } = store.importSession({ ...parsed.data, session: { ...parsed.data.session, cwd: "/tmp" } });
    const result = store.compactSession(session.id, { keepRecent: 0 });
    if (result.kind !== "compacted") throw Error(result.kind);
    const history = store.listMessages(session.id);
    expect(history).toHaveLength(501);
    expect(history.at(-1)?.id).toBe(result.message.id);
    expect(contextHistory(session.backendId, history).map(m => m.id)).toEqual([result.message.id]);
  } finally { store.close(); }
});

test("future imported branch preserves inherited billing ranks through compaction and normal append", async () => {
  const { validateSessionImportPayload } = await import("../src/core/context");
  const store = new SessionStore(":memory:");
  try {
    const parsed = validateSessionImportPayload({
      schemaVersion: 1, session: { title: "future", backendId: "test:a", createdAt: Date.now() + 86400000,
        branch: { parentId: "parent", messageId: "fork", inheritedCount: 2 } },
      messages: [
        { role: "user", content: "original" },
        { role: "assistant", content: "inherited", backendId: "test:a", meta: { usage: { inputTokens: 100 } } },
        { role: "assistant", content: "child", backendId: "test:a", meta: { usage: { inputTokens: 5 } } },
      ],
    });
    if (!parsed.ok) throw Error(parsed.error);
    const { session } = store.importSession({ ...parsed.data, session: { ...parsed.data.session, cwd: "/tmp" } });
    const before = store.getUsageStats();
    expect(before.totals.inputTokens).toBe(5);
    expect(store.compactSession(session.id, { keepRecent: 0 }).kind).toBe("compacted");
    expect(store.getUsageStats()).toEqual(before);
    const next = store.appendMessage({ sessionId: session.id, role: "assistant", content: "next",
      backendId: "test:a", meta: { usage: { inputTokens: 7 } } });
    expect(store.listMessages(session.id).at(-1)?.id).toBe(next.id);
    expect(store.getUsageStats().totals.inputTokens).toBe(12);
  } finally { store.close(); }
});

test("mixed timestamps keep an undated summary after a future inherited branch prefix", async () => {
  const { contextHistory, formatSessionExportJson, validateSessionImportPayload } = await import("../src/core/context");
  const store = new SessionStore(":memory:");
  try {
    const source = store.createSession({backendId:"test:a",cwd:"/tmp"});
    store.appendMessage({sessionId:source.id,role:"user",content:"goal"});
    const reply = store.appendMessage({sessionId:source.id,role:"assistant",content:"inherited",
      backendId:"test:a",meta:{usage:{inputTokens:123}}});
    const branch = store.branchSession(source.id,reply.id,"test:a");
    if (typeof branch === "string") throw Error(branch);
    expect(store.compactSession(branch.id,{keepRecent:0}).kind).toBe("compacted");
    const payload = formatSessionExportJson(branch,store.listMessages(branch.id));
    const future = Date.now()+86400000;
    const messages = payload.messages.map((m,i)=>({...m,createdAt:i<2 ? future+i : undefined}));
    const parsed = validateSessionImportPayload({...payload,messages});
    if (!parsed.ok) throw Error(parsed.error);
    const before = store.getUsageStats();
    const {session} = store.importSession({...parsed.data,session:{...parsed.data.session,cwd:"/tmp"}});
    const history = store.listMessages(session.id);
    expect(history.map(m=>m.createdAt)).toEqual([future,future+1,future+2]);
    expect(contextHistory(session.backendId,history).map(m=>m.role)).toEqual(["system"]);
    expect(store.getUsageStats()).toEqual(before);
  } finally { store.close(); }
});
