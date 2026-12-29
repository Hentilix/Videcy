import { describe, expect, test } from "bun:test";
import { SessionStore } from "../src/core/store";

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
