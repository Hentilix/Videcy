import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractDefaultMergeSummary, formatBranchMergeContent, isBranchMergeMessage } from "../src/core/context";
import { isCompletedReply, type BranchMergeMeta, type RunRequest, type SessionRecord } from "../src/core/types";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

let app: VidecyApp, db: Database, dir: string;
let root: SessionRecord, child: SessionRecord, point: string;
function branch(parent: SessionRecord, messageId: string, backendId: string) {
  const session = app.store.branchSession(parent.id, messageId, backendId);
  if (typeof session === "string") throw Error(session);
  return session;
}
function reply(session: SessionRecord, content: string, meta?: Record<string, unknown>) {
  return app.store.appendMessage({sessionId:session.id, role:"assistant", content, meta});
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-tree-"));
  const dbPath = join(dir, "sessions.db");
  app = await createVidecyApp({cwd:process.cwd(), pluginsDir:resolve("plugins"), dbPath, watchPlugins:false});
  db = new Database(dbPath);
  root = app.store.createSession({cwd:process.cwd(), title:"Origin", backendId:"local:harness", model:"base"});
  app.store.appendMessage({sessionId:root.id, role:"user", content:"question"});
  point = reply(root, "first\n answer").id;
  child = branch(root, point, "test:b");
});
afterEach(async () => {
  db.close();
  await app.close();
  rmSync(dir, {recursive:true});
});

test("only new completed replies qualify and the default never cuts a surrogate pair", () => {
  const summary = () => extractDefaultMergeSummary(app.store.listMessages(child.id), 2);
  expect(summary()).toBeNull();
  reply(child, "  " + "a".repeat(3999) + "🐱 end");
  reply(child, "blocked", {finishReason:"blocked_policy"});
  reply(child, "failed", {error:"error"});
  expect(summary()).toBe("a".repeat(3999));
  expect(formatBranchMergeContent(root, "ok")).toBe("**[分支合流]** 来自「Origin」（local:harness · base）\n\nok");
});

test("tree uses branch ancestry, resolves ties by id and recovers deleted fork points", () => {
  const sibling = branch(root, point, "cli:codex");
  const grand = branch(child, reply(child, "next").id, "api:deepseek");
  app.store.createSession({cwd:dir, backendId:"test:b", parentSessionId:root.id, workerRole:"reviewer"});
  db.run("UPDATE sessions SET created_at=1");
  const tree = app.store.getBranchTree(grand.id)!;
  expect(tree.totalNodes).toBe(4);
  expect(tree.root.children.map(n=>n.id)).toEqual([child.id,sibling.id].sort());
  expect(tree.root.children.find(n=>n.id===child.id)?.children[0].branchExcerpt).toBe("next");
  db.run("DELETE FROM messages WHERE id=?", [point]);
  expect(app.store.getBranchTree(child.id)!.root.children[0].branchExcerpt).toBe("first answer");
  app.store.deleteSession(root.id);
  expect(app.store.getBranchTree(grand.id)).toMatchObject({rootId:child.id,totalNodes:2,
    root:{parentMissing:true,branchExcerpt:"first answer",parentSessionId:root.id}});
});

test("merge updates parent atomically, preserving read state and usage", () => {
  const store = app.store;
  store.markSessionRead(root.id,point);
  const usage = store.getUsageStats();
  const meta: BranchMergeMeta = {kind:"branch_merge",mergedFromSessionId:child.id,mergedFromBackendId:child.backendId,
    mergedFromTitle:child.title,mergedAt:Date.now()};
  const merge = (id:string) => store.mergeBackBranch(id,{content:"summary",meta});
  expect(merge("missing")).toBe("missing");
  expect(merge(root.id)).toBe("root");
  db.run("CREATE TRIGGER reject_merge BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'rollback'); END");
  expect(()=>merge(child.id)).toThrow("rollback");
  expect(store.listMessages(root.id)).toHaveLength(2);
  db.run("DROP TRIGGER reject_merge");
  const result = merge(child.id);
  if (typeof result === "string") throw Error(result);
  expect(result.parentSession).toMatchObject({id:root.id,unread:false,lastMessageId:result.message.id});
  expect(isBranchMergeMessage(store.listMessages(root.id).at(-1))).toBe(true);
  expect(isCompletedReply(result.message)).toBe(false);
  expect(store.getUsageStats()).toEqual(usage);
  store.deleteSession(root.id);
  expect(merge(child.id)).toBe("parent_missing");
});

function request(path:string, body?:unknown) {
  return app.fetch(new Request("http://localhost/api/sessions/"+path, body === undefined ? {} :
    {method:"POST", body:JSON.stringify(body)}));
}
async function tree(id:string) {
  const response = await request(id+"/branch-tree");
  expect(response.status).toBe(200);
  return response.json();
}
function merge(id:string, body:unknown = {}) {
  return request(id+"/merge-back", body);
}

test("root, sibling and grandchild expose the same complete cross-subscription tree", async () => {
  const sibling = branch(root,point,"cli:codex");
  const next = reply(child,"new answer").id;
  const grand = branch(child,next,"api:deepseek");
  app.store.updateSession(child.id,{model:"review"});
  const archived = app.store.updateSession(sibling.id,{archived:true})!.archivedAt;
  const node = (s:SessionRecord, count:number, excerpt:string|null, children:unknown[] = []) => {
    const current = app.store.getSession(s.id)!;
    return {id:s.id, title:s.title, parentSessionId:s.branch?.parentId ?? null, branchMessageId:s.branch?.messageId ?? null,
      branchExcerpt:excerpt, inheritedCount:s.branch?.inheritedCount ?? 0, backendId:s.backendId, messageCount:count,
      createdAt:s.createdAt, updatedAt:current.updatedAt, children};
  };
  const children = [
    {...node(child,3,"first answer",[node(grand,3,"new answer")]),model:"review"},
    {...node(sibling,2,"first answer"),archivedAt:archived},
  ].sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id));
  for (const sessionId of [root.id,sibling.id,grand.id]) {
    expect(await tree(sessionId)).toEqual({sessionId,rootId:root.id,totalNodes:4,
      root:{...node(root,2,null,children),model:"base"}});
  }
  app.store.deleteSession(root.id);
  expect(await tree(child.id)).toMatchObject({rootId:child.id,totalNodes:2,
    root:{parentMissing:true,branchExcerpt:"first answer"}});
  expect((await merge(child.id,{summary:"manual"})).status).toBe(404);
});

test("self and mutual references produce finite trees with no duplicate nodes", async () => {
  db.run("UPDATE branches SET parent_id=session_id");
  expect(await tree(child.id)).toMatchObject({rootId:child.id,totalNodes:1,root:{children:[]}});
  expect((await merge(child.id,{summary:"manual"})).status).toBe(400);
  db.run("UPDATE branches SET parent_id=?", [root.id]);
  db.run("INSERT INTO branches VALUES(?,?,?,1)", [root.id,child.id,point]);
  expect(await tree(child.id)).toMatchObject({rootId:root.id,totalNodes:2,
    root:{id:root.id,children:[{id:child.id,children:[]}]}});
});

test("automatic and edited merges persist attribution, notify listeners and reach the next run", async () => {
  const calls: RunRequest[] = [], events:unknown[] = [];
  await app.kernel.mountPlugin({name:"test:merge",setup(ctx) {
    ctx.registerBackend({id:"test:b",name:"Review",kind:"local",description:"test",available:()=>true,
      async run(req, emit) {
        calls.push(req);
        emit({type:"text_delta",text:"received"});
        emit({type:"done",finishReason:"stop"});
      }});
  }});
  app.store.updateSession(root.id,{backendId:"test:b"});
  app.store.updateSession(child.id,{model:"review"});
  reply(child,"older");
  reply(child," newest ");
  reply(child,"partial",{finishReason:"aborted"});
  const before = app.store.getUsageStats();
  app.kernel.on("settings:updated", e=>events.push(e));
  app.kernel.on("agent:report", e=>events.push(e));
  const response = await merge(child.id);
  expect(response.status).toBe(201);
  const {parentSession,message} = await response.json();
  expect(parentSession.id).toBe(root.id);
  expect(message).toMatchObject({sessionId:root.id,role:"system",
    content:"**[分支合流]** 来自「分支 · Origin」（test:b · review）\n\nnewest"});
  const row = db.query<{meta_json:string},[string]>("SELECT meta_json FROM messages WHERE id=?").get(message.id)!;
  expect(JSON.parse(row.meta_json)).toEqual({kind:"branch_merge",mergedAt:expect.any(Number),mergedFromSessionId:child.id,
    mergedFromBackendId:"test:b",mergedFromModel:"review",mergedFromTitle:child.title});
  expect(message.meta).toEqual(JSON.parse(row.meta_json));
  expect(events).toEqual([{namespaces:["sessions"],updatedAt:message.meta.mergedAt},{sessionId:root.id}]);
  const edited = await merge(child.id,{summary:" edited "});
  expect(edited.status).toBe(201);
  const manual = (await edited.json()).message;
  expect(manual.content).toEndWith("\n\nedited");
  expect(app.store.getUsageStats()).toEqual(before);
  expect(calls).toHaveLength(0);
  await (await request(root.id+"/run",{prompt:"continue"})).text();
  expect(calls[0].history.slice(-2).map(m=>[m.role,m.content])).toEqual([
    ["system",message.content],["system",manual.content]]);
});

test("invalid inputs, active parent or child and shutdown prevent writes", async () => {
  for (const [id,status] of [["%zz",400],["missing",404]] as const) {
    expect((await request(id+"/branch-tree")).status).toBe(status);
    expect((await merge(id)).status).toBe(status);
  }
  expect((await merge(root.id)).status).toBe(400);
  for (const body of [null,[],{},{summary:null},{summary:1},{summary:"x".repeat(16001)}])
    expect((await merge(child.id,body)).status).toBe(400);
  reply(child,"available");
  const blank = await merge(child.id,{summary:"  "});
  expect(blank.status).toBe(400);
  expect(await blank.json()).toEqual({error:"合流结论不能为空"});
  app.store.updateSession(child.id,{backendId:"local:harness"});
  for (const session of [root,child]) {
    const running = await request(session.id+"/run",{prompt:"working"});
    expect(running.status).toBe(200);
    const res = await merge(child.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({error:session===child ? "会话正在运行" : "父分支会话正在运行"});
    await running.text();
  }
  expect(app.store.listMessages(root.id).filter(isBranchMergeMessage)).toHaveLength(0);
  const closing = app.close();
  expect((await merge(child.id)).status).toBe(503);
  await closing;
});

test("configured values are masked before snippet and merge truncation and before persistence", async () => {
  const secret = "fixture-sensitive-value";
  const configured = await app.fetch(new Request("http://localhost/api/settings/secrets/BRANCH_TEST",
    {method:"PUT",body:JSON.stringify({value:secret})}));
  expect(configured.status).toBe(200);
  app.store.updateSession(child.id,{title:"source "+secret,model:secret});
  db.run("UPDATE messages SET content=? WHERE id=?",["x".repeat(112)+secret,point]);
  reply(child,"x".repeat(3993)+secret);
  const data = await tree(child.id);
  expect(JSON.stringify(data)).not.toContain("fixture");
  expect(data.root.children[0].branchExcerpt).toBe("x".repeat(112)+"[REDACT…");
  for (const body of [{},{summary:"editing "+secret}]) {
    const res = await merge(child.id,body);
    expect(res.status).toBe(201);
    expect(await res.text()).not.toContain("fixture");
    const stored = app.store.listMessages(root.id).at(-1)!;
    expect(JSON.stringify(stored)).not.toContain("fixture");
    expect(stored.meta).toMatchObject({mergedFromTitle:"source [REDACTED]",mergedFromModel:"[REDACTED]"});
    expect(stored.content).toEndWith(body.summary ? "editing [REDACTED]" : "x".repeat(3993)+"[REDACT");
  }
});

test("copied auto-titles mask values spanning the original title cutoff", async () => {
  const value = "masked-boundary-value";
  const res = await app.fetch(new Request("http://localhost/api/settings/secrets/TITLE_TEST",
    {method:"PUT",body:JSON.stringify({value})}));
  expect(res.status).toBe(200);
  const prompt = "x".repeat(33)+value;
  const parent = app.store.createSession({cwd:dir, backendId:"local:harness", title:prompt.slice(0,40)+"..."});
  app.store.appendMessage({sessionId:parent.id,role:"user",content:prompt});
  const source = branch(parent,reply(parent,"answer").id,"test:b");
  expect(JSON.stringify(await tree(source.id))).not.toContain("masked-");
  const result = await merge(source.id,{summary:"manual"});
  expect(result.status).toBe(201);
  expect(await result.text()).not.toContain("masked-");
});

test("direct child counts survive archive and search filters and exclude grandchildren", async () => {
  const sibling = branch(root, point, "cli:codex");
  branch(child, reply(child,"next").id, "local:harness");
  app.store.updateSession(root.id, {title:"only root"});
  app.store.updateSession(child.id, {archived:true});
  const counts = async (query:string) => {
    const res = await app.fetch(new Request("http://localhost/api/sessions"+query));
    expect(res.status).toBe(200);
    const {sessions} = await res.json();
    expect(sessions.find((s:SessionRecord)=>s.id===root.id).childBranchCount).toBe(2);
  };
  await counts("");
  await counts("?q=only%20root");
  app.store.updateSession(sibling.id, {archived:true});
  await counts("");
  const history = await (await request(root.id+"/messages")).json();
  expect(history.session.childBranchCount).toBe(2);
  app.store.deleteSession(sibling.id);
  expect((await (await request(root.id+"/messages")).json()).session.childBranchCount).toBe(1);
  const exported = await (await request(root.id+"/export?format=json")).json();
  expect(exported.session).not.toHaveProperty("childBranchCount");
});

test("redaction preserves the fixed merge kind and source link but masks matching business text", async () => {
  app.store.updateSession(child.id,{title:"source branch_merge"});
  const configured = await app.fetch(new Request("http://localhost/api/settings/secrets/MERGE_KIND",
    {method:"PUT",body:JSON.stringify({value:"branch_merge"})}));
  expect(configured.status).toBe(200);
  const response = await merge(child.id,{summary:"answer branch_merge"});
  expect(response.status).toBe(201);
  const saved = (await response.json()).message;
  const history = await (await request(root.id+"/messages")).json();
  for (const message of [saved,history.messages.at(-1)]) {
    expect(isBranchMergeMessage(message)).toBe(true);
    expect(message.meta).toMatchObject({kind:"branch_merge",mergedFromSessionId:child.id,mergedFromTitle:"source [REDACTED]"});
    expect(message.content).toEndWith("answer [REDACTED]");
    expect(message.content).not.toContain("branch_merge");
  }
});

test("merge preview and automatic merge ignore aborted replies even when their finish reason is sensitive", async () => {
  const completed = reply(child,"finished before aborted turn");
  reply(child,"partial answer",{finishReason:"aborted"});
  const configured = await app.fetch(new Request("http://localhost/api/settings/secrets/MERGE_REASON",
    {method:"PUT",body:JSON.stringify({value:"aborted"})}));
  expect(configured.status).toBe(200);
  const preview = await (await request(child.id+"/merge-preview")).json();
  const response = await merge(child.id);
  expect(response.status).toBe(201);
  expect(preview).toMatchObject({sourceMessageId:completed.id,summary:"finished before [REDACTED] turn"});
  expect((await response.json()).message.content).toEndWith("\n\nfinished before [REDACTED] turn");
  expect(app.store.listMessages(root.id).at(-1)!.content).toEndWith("\n\nfinished before [REDACTED] turn");
});

for (const collision of ["field names","source ID"]) {
  test(`merge metadata survives redaction matching ${collision} in responses and history`, async () => {
    const value = collision === "field names" ? "mergedFrom" : child.id.slice(0,8);
    app.store.updateSession(child.id,{title:"title "+value,model:"model "+value,backendId:"custom:"+value});
    const first = await merge(child.id,{summary:"before "+value});
    expect(first.status).toBe(201);
    const configured = await app.fetch(new Request("http://localhost/api/settings/secrets/MERGE_FIELDS",
      {method:"PUT",body:JSON.stringify({value})}));
    expect(configured.status).toBe(200);
    const response = await merge(child.id,{summary:"after "+value});
    expect(response.status).toBe(201);
    const saved = (await response.json()).message;
    const history = await (await request(root.id+"/messages")).json();
    const stored = app.store.listMessages(root.id).slice(-2);
    expect(stored.map(m=>m.meta?.mergedFromSessionId)).toEqual([child.id,child.id]);
    for (const message of [saved,...history.messages.slice(-2)]) {
      expect(isBranchMergeMessage(message)).toBe(true);
      expect(message.meta).toEqual({kind:"branch_merge",mergedFromSessionId:child.id,
        mergedAt:stored.find(m=>m.id===message.id)!.meta!.mergedAt,mergedFromTitle:"title [REDACTED]",
        mergedFromModel:"model [REDACTED]",mergedFromBackendId:"custom:[REDACTED]"});
      expect(message.content).not.toContain(value);
    }
    expect((await request(saved.meta.mergedFromSessionId+"/messages")).status).toBe(200);
  });
}

test("an edited preview cannot carry a newly sensitive truncated prefix across a configuration change", async () => {
  const value = "rotation-sensitive-boundary";
  const source = reply(child,"x".repeat(3993)+value);
  const initial = await request(child.id+"/merge-preview");
  expect(initial.status).toBe(200);
  const preview = await initial.json();
  const configured = await app.fetch(new Request("http://localhost/api/settings/secrets/PREVIEW_ROTATION",
    {method:"PUT",body:JSON.stringify({value})}));
  expect(configured.status).toBe(200);
  const res = await merge(child.id,{expectedRedactionVersion:preview.redactionVersion,
    summary:"edited "+preview.summary});
  expect(res.status).toBe(409);
  expect(app.store.listMessages(root.id)).toHaveLength(2);
  expect(preview.summary).toEndWith("rotatio");
  expect(preview.redactionVersion).toBeString();
  const conflict = await res.json();
  expect(conflict.code).toBe("redaction_changed");
  expect(JSON.stringify(conflict)).not.toContain("rotatio");
  expect(conflict.preview.redactionVersion).not.toBe(preview.redactionVersion);
  expect(conflict.preview.sourceMessageId).toBe(source.id);
  expect(conflict.preview.summary).toEndWith("[REDACT");
  const confirmed = await merge(child.id,{expectedRedactionVersion:conflict.preview.redactionVersion,
    summary:"confirmed "+conflict.preview.summary});
  expect(confirmed.status).toBe(201);
  expect(app.store.listMessages(root.id).at(-1)!.content).toEndWith("confirmed "+conflict.preview.summary);
});

test("automatic merges require the exact previewed completed reply, ignoring partial replies", async () => {
  const a = reply(child,"reply A");
  const b = reply(child,"reply B");
  const res = await merge(child.id,{expectedSourceMessageId:a.id});
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({code:"source_changed"});
  expect(app.store.listMessages(root.id)).toHaveLength(2);
  reply(child,"aborted",{finishReason:"aborted"});
  const preview = await (await request(child.id+"/merge-preview")).json();
  expect(preview).toMatchObject({sourceMessageId:b.id,summary:"reply B",redactionVersion:expect.any(String)});
  const confirmed = await merge(child.id,{expectedSourceMessageId:preview.sourceMessageId,
    expectedRedactionVersion:preview.redactionVersion});
  expect(confirmed.status).toBe(201);
  expect(app.store.listMessages(root.id).at(-1)!.content).toEndWith("\n\nreply B");
});

test("lazy tree retries failed reads, cancels outstanding requests and makes an orphan read-only", async () => {
  const domino = require(process.env.DOMINO_PATH || require.resolve("@mixmark-io/domino", {
    paths:[process.cwd(),"/usr/lib/node_modules/@deepseek-ai/dsh"],
  }));
  const window = domino.createWindow('<div id="root"></div>');
  const originals = new Map<string,PropertyDescriptor | undefined>();
  for (const [key,value] of Object.entries({window,document:window.document,IS_REACT_ACT_ENVIRONMENT:true})) {
    originals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{configurable:true,value});
  }
  const {createRoot} = await import("react-dom/client");
  const {act,createElement:h} = await import("react");
  const {createLazy,LazyPanelBoundary} = await import("../src/web/LazyPanel");
  const load = async ()=>({default:(await import("../src/web/BranchTreeModal")).BranchTreeModal});
  let loading: ReturnType<typeof load>;
  const panel = createLazy(()=>loading=load());
  const container = document.getElementById("root")!;
  const view = createRoot(container);
  const signals: AbortSignal[] = [];
  const escapeHandlerRef = {current:null};
  app.store.deleteSession(root.id);
  try {
    await act(async ()=>view.render(h(LazyPanelBoundary,{
      variant:"modal",label:"loading",children:h(panel.Component,{
        activeSession:child,backends:[],isRunning:()=>false,
        initialMode:"merge",escapeHandlerRef,onClose:()=>{},onSelectSession:()=>{},onMerged:()=>{},
        async api(path,init) {
          signals.push(init!.signal!);
          if (signals.length===1) throw Error("offline");
          return app.fetch(new Request("http://localhost"+path,init));
        },
      }),
    })));
    await act(async ()=>{ await loading; });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
    await act(async ()=>container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(1);
    expect(container.querySelector(".branch-merge-box")?.textContent).toContain("父分支会话不存在或已被删除");
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector(".btn-curtain,.btn-curtain-danger")).toBeNull();
  } finally {
    await act(()=>view.unmount());
    for (const [name,descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis,name,descriptor);
      else Reflect.deleteProperty(globalThis,name);
    }
  }
  expect(signals[1].aborted).toBe(true);
  expect(escapeHandlerRef.current).toBeNull();
});
