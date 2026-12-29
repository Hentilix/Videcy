import { expect, test } from "bun:test";
import { formatHandoffPrompt } from "../src/backends/cli-codex";
import {
  buildExportDisposition, formatSessionMarkdown, applyToolEvent, buildSessionContext, contextHistory,
  estimateTokens, mergeUsage, withQuote, parseCompactArgs, planSessionCompaction, resolveCompactedHistory,
  buildSideChatSystemPrompt,
} from "../src/core/context";
import type { MessageRecord } from "../src/core/types";
import { filterPaletteItems, type CommandPaletteItem } from "../src/web/CommandPalette";

const history = Array.from({length:12},(_,i): MessageRecord => ({
  role: i%2?"assistant":"user", id:String(i), content:"msg-"+i, sessionId:"child",createdAt:i,
  backendId:"test:b",
}));

test("CLI preview and handoff have the same 10-message boundary; other backends retain history",()=>{
  const prompt = formatHandoffPrompt("",history,"next");
  for (const id of ["cli:codex","cli:agy"]) {
    const sent = contextHistory(id,history);
    expect(sent).toEqual(history.slice(2));
    expect(Array.from(prompt.match(/msg-\d+/g) ?? [])).toEqual(sent.map(m=>m.content));
  }
  expect(contextHistory("api:deepseek",history)).toHaveLength(12);
});

test("bringing back quotes preserves the exact draft and includes only the selected reply",()=>{
  const draft = "  原草稿\n";
  const quoted=withQuote(draft,"review",history[11]!);
  expect(quoted.startsWith(draft)).toBe(true);
  expect(quoted).toContain("test:b");
  expect(quoted).toContain("msg-11");
  expect(quoted).not.toContain("msg-10");
});

test("usage rejects invalid fields, tool results survive missing calls and retries", () => {
  expect(mergeUsage({inputTokens:1}, {inputTokens:NaN, contextWindow:Infinity, outputTokens:-2, costUsd:0}))
    .toEqual({inputTokens:1, costUsd:0});
  const orphan = applyToolEvent([], {type:"tool_result", id:"t", name:"ls", output:"oops", isError:true});
  const retry = applyToolEvent(orphan, {type:"tool_call", id:"t", name:"ls", input:"."});
  expect(orphan).toEqual([{id:"t", name:"ls", input:null, status:"error", output:"oops", isError:true}]);
  expect(retry).toEqual([{id:"t", name:"ls", input:".", status:"running"}]);
});

test("context distinguishes window projection from cumulative usage and CLI history", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("中a文a")).toBe(4);
  const input = {sessionId:"child", messages:history, systemPrompt:"你好", hasBeforeRunHooks:false};
  for (const backendId of ["cli:codex","cli:agy","local:harness","api:test"]) {
    const snapshot = buildSessionContext({...input, backendId});
    expect(snapshot.messages.map(m=>m.included)).toEqual(history.map((_,i)=>!backendId.startsWith("cli:") || i>=2));
    expect(snapshot.lastContextAnchor).toBeNull();
    expect(snapshot.systemPromptEstimatedTokens).toBe(3);
  }
  const messages = history.slice();
  messages[7] = {...messages[7]!, meta:{usage:{inputTokens:23}}};
  const snapshot = () => buildSessionContext({...input, backendId:"api:test", messages});
  expect(snapshot().lastContextAnchor).toMatchObject({contextTokens:23, isFallbackInputTokens:true});
  messages[9] = {...messages[9]!, meta:{usage:{inputTokens:30, contextTokens:15, contextWindow:100}}};
  messages[11] = {...messages[11]!, meta:{usage:{inputTokens:-9, contextTokens:Infinity}}};
  expect(snapshot().lastContextAnchor).toMatchObject({messageId:"9", contextTokens:15, contextWindow:100,
    isFallbackInputTokens:false, deltaEstimatedTokensSinceAnchor:4, projectedContextTokens:19});
  expect(snapshot().sessionTotals.inputTokens).toBe(53);
});

test("explicit zero context overrides input tokens and remains the most recent anchor", () => {
  const input = {sessionId:"child",backendId:"acp:test",systemPrompt:"",hasBeforeRunHooks:false};
  const messages = [
    {...history[1]!,meta:{usage:{contextTokens:50}}},
    {...history[3]!,meta:{usage:{contextTokens:0,inputTokens:17,contextWindow:100}}},
    {...history[4]!,content:"abcd"},
  ];
  expect(buildSessionContext({...input,messages}).lastContextAnchor).toMatchObject({
    messageId:"3",contextTokens:0,contextWindow:100,isFallbackInputTokens:false,projectedContextTokens:1,
  });
  expect(buildSessionContext({...input,messages:[{...history[1]!,meta:{usage:{inputTokens:0}}}]}).lastContextAnchor)
    .toMatchObject({contextTokens:0,isFallbackInputTokens:true});
});

const exportSession = {
  id:"child", title:"  计划\r\n记录 ", backendId:"test:a", model:"alpha", cwd:"/home/a b",
  groupName:"开发", createdAt:0, updatedAt:1000, branch:{parentId:"parent-id",messageId:"m",inheritedCount:2},
};

test("Markdown keeps the session origin, exact body and metrics with or without trace", () => {
  const body = "  原文\n````md\n```js\nx\n```\n````\n  ";
  const messages: MessageRecord[] = [history[0]!, {...history[1]!,content:body,model:"beta",meta:{
    durationMs:0, usage:{inputTokens:1,outputTokens:2,cachedInputTokens:0,costUsd:0.25,contextTokens:3,contextWindow:64},
    thinking:"idea ````", toolCalls:[{id:"1",name:"read\n</summary>",status:"ok",input:"file",output:"```\nresult"}],
  }}];
  for (const includeTrace of [true,false]) {
    const md = formatSessionMarkdown(exportSession,messages,{includeTrace,parentTitle:"原\n会话"});
    expect(md.startsWith("# 计划 记录\n")).toBe(true);
    for (const text of ["Session ID: child","Backend: test:a","Model: alpha","Workspace: /home/a b","Group: 开发",
      "原 会话","parent-id","继承 2","Created: 1970-01-01T00:00:00.000Z","Updated: 1970-01-01T00:00:01.000Z",
      "## 1. User","## 2. Assistant","1970-01-01T00:00:00.001Z","test:b","beta","0 ms",
      "输入 1 Token","输出 2 Token","缓存 0","$0.25","上下文 3 / 64"]) expect(md).toContain(text);
    expect(md.endsWith("\n\n"+body)).toBe(true);
    if (includeTrace) {
      expect(md.match(/<details>/g)).toHaveLength(2);
      expect(md).toContain("</summary>\n\n`````\nidea ````\n`````\n\n</details>");
      expect(md).toContain("```\nfile\n```\n\n````\n```\nresult\n````\n\n</details>");
      expect(md.match(/<\/summary>/g)).toHaveLength(2);
    } else expect(md).not.toMatch(/<details>|idea|result/);
  }
  const empty = formatSessionMarkdown(exportSession,[]);
  expect(empty).toContain("parent-id");
  expect(empty).not.toMatch(/undefined|## /);
});

test("Markdown exports trace-only, interrupted and failed messages despite malformed legacy fields", () => {
  const input: Record<string,unknown> = {count:12n};
  input.self = input;
  const legacy = [null,[],false,"x",{thinking:{},toolCalls:{},usage:null,durationMs:NaN},
    {durationMs:-1,error:true},{durationMs:{},usage:{inputTokens:{},outputTokens:4},finishReason:"error",
      toolCalls:[null,{id:"t",name:"bad1",status:"done"},{id:"t",name:"bad2",status:"ok",output:5},
        {id:"ok",name:"safe",status:"error",input,output:"intact"},
        {id:"e",name:"throws",status:"ok",input:{toJSON(){throw new Error("boom");}},output:"still here"}]}];
  const messages = legacy.map((meta,i) => ({...history[1]!,createdAt:Infinity,content:"body-"+i,meta} as MessageRecord));
  messages.push({...history[0]!,role:"system"}, {...history[1]!,content:"",meta:{thinking:"partial",finishReason:"aborted"}});
  const md = formatSessionMarkdown({...exportSession,createdAt:NaN,updatedAt:1e20},messages);
  for (const text of ["Created: unknown","Updated: unknown","Assistant · unknown","System","中断","partial",
    "输出 4 Token","safe","12","[Circular]","intact","still here"]) expect(md).toContain(text);
  legacy.forEach((_,i)=>expect(md).toContain("body-"+i));
  expect(md.match(/错误/g)).toHaveLength(2);
  expect(md).not.toMatch(/bad1|bad2|NaN|\[object Object\]| ms|输入 /);
  expect(md.endsWith("</details>")).toBe(true);
});

test("Markdown keeps session and message identifiers on one line without editing the body", () => {
  const session = {...exportSession,id:"child\r\n# forged",backendId:"local\n- fake",
    branch:{...exportSession.branch,parentId:"parent\u2028## injected"}};
  const md = formatSessionMarkdown(session,[{...history[1]!,backendId:"source\r# bad",model:"model\u2029- extra",
    content:"body\n# legitimate"}]);
  for (const field of ["Session ID: child # forged","Backend: local - fake","Branch: parent ## injected",
    "source # bad · model - extra"]) expect(md).toContain(field);
  expect(md.endsWith("body\n# legitimate")).toBe(true);
});

test("Markdown isolates throwing trace and usage getters without dropping healthy fields", () => {
  const fail = (): never => { throw new Error("broken getter"); };
  const md = formatSessionMarkdown(exportSession,[
    {...history[1]!,meta:{
      get thinking() { return fail(); }, get durationMs() { return fail(); }, get error() { return fail(); },
      finishReason:"aborted",
      usage:{get inputTokens() { return fail(); },outputTokens:7,get contextTokens() { return fail(); },contextWindow:64},
      toolCalls:[
        {id:"a",name:"kept",status:"ok",input:"good input",get output() { return fail(); }},
        {id:"b",get name() { return fail(); },status:"ok",input:"invalid tool"},
        {id:"c",name:"next",status:"ok",input:"other input",output:"good output"},
      ],
    }},
    {...history[3]!,meta:{get usage() { return fail(); }, get toolCalls() { return fail(); },
      get finishReason() { return fail(); },thinking:"other thought",durationMs:42,error:true}},
  ]);
  for (const field of ["msg-1","中断","输出 7 Token","/ 64","kept","good input","other input","good output",
    "other thought","42 ms","错误","msg-3"]) expect(md).toContain(field);
  expect(md).not.toContain("invalid tool");
});

test("Markdown isolates a throwing tool input getter and keeps outputs, later traces and body", () => {
  const md = formatSessionMarkdown(exportSession,[{...history[1]!,content:"original body",meta:{toolCalls:[
    {id:"bad",name:"read",status:"error",get input() { throw new Error("unreadable"); },output:"preserved output"},
    {id:"ok",name:"write",status:"ok",input:"next input",output:"next output"},
  ]}}]);
  expect(md).toContain("[Unserializable input]");
  expect(md).toContain("preserved output");
  expect(md).toContain("next input");
  expect(md).toContain("next output");
  expect(md.endsWith("original body")).toBe(true);
});

test("Markdown distinguishes window capacity from current usage when only the limit is known", () => {
  const md = formatSessionMarkdown(exportSession,[{...history[1]!,meta:{usage:{contextWindow:4096}}}]);
  expect(md).toContain("/ 4096");
  expect(md).not.toContain("上下文 4096");
});

test("attachment names remove header injection and traversal, encode RFC 5987 and truncate by code point", () => {
  const id = "/\nabc-1_34567";
  const header = buildExportDisposition({id,title:"../中\r\n文\u0000\u007f\\\"';<>:?*|  😀!()"});
  expect(header).toBe('attachment; filename="videcy-session-abc-1_34.md"; filename*=UTF-8\'\'%E4%B8%AD%E6%96%87%20%F0%9F%98%80%21%28%29-abc-1_34.md');
  expect(buildExportDisposition({id:"..",title:"../"})).toBe(
    'attachment; filename="videcy-session-session.md"; filename*=UTF-8\'\'videcy-session-session.md');
  const encoded = buildExportDisposition({id,title:"😀".repeat(61)}).split("UTF-8''")[1]!;
  expect(decodeURIComponent(encoded)).toBe("😀".repeat(60)+"-abc-1_34.md");
});

test("palette search matches all four fields and preserves order within fixed groups", () => {
  const items: Omit<CommandPaletteItem, "onSelect">[] = [
    {id:"p",group:"preset",label:"评审",keywords:"Code Review"},
    {id:"b",group:"backend",label:"Offline",badge:"Code"},
    {id:"s",group:"session",label:"Codes"},
    {id:"x",group:"action",label:"New"},
    {id:"s2",group:"session",label:"second",description:"encode"},
    {id:"c",group:"command",label:"/help"},
  ];
  const actions = items.map(item => ({...item,onSelect:()=>{}}));
  const ids = (query:string) => filterPaletteItems(actions,query).map(i=>i.id);
  expect(ids("  ")).toEqual(["x","s","s2","c","b","p"]);
  expect(ids("  cOdE ")).toEqual(["s","s2","b","p"]);
  expect(ids("nothing here")).toEqual([]);
  expect(actions.map(i=>i.id)).toEqual(["p","b","s","x","s2","c"]);
});

test("offline compaction preserves goals, paths and conclusions, resets projections and pins CLI summary", () => {
  const messages = history.map(m => ({...m, content: (m.role === "user"
    ? '修复流式输出 <referenced_files><file path="src/server/app.ts">secret body</file></referenced_files>'
    : '结论：已修复。\n```ts\nexample\n```') + "x".repeat(2000),
    meta:{usage:{contextTokens:900}, toolCalls:[{id:"t",name:"read",input:{path:"tests/server.test.ts"},status:"ok" as const}]}}));
  const input = {sessionId:"child", backendId:"api:test",systemPrompt:"",hasBeforeRunHooks:false};
  const plan = planSessionCompaction(messages, {focus:"SSE"});
  if (!plan.canCompact) throw Error("expected summary");
  for (const text of ["修复流式输出","src/server/app.ts","tests/server.test.ts","已修复","SSE"]) expect(plan.summary).toContain(text);
  expect(plan.summary).not.toContain("secret body");
  expect(plan.summary).not.toContain("example");
  expect(plan.summary.length).toBeLessThanOrEqual(2400);
  const summary:MessageRecord = {...history[0]!,id:"summary",role:"system",content:plan.summary,meta:{compaction:plan.meta}};
  const full = [...messages,summary];
  const active = resolveCompactedHistory(full);
  expect(active).toEqual([summary,...messages.slice(-4)]);
  expect(resolveCompactedHistory(active)).toEqual(active);
  expect(resolveCompactedHistory(full.map(m=>({...m,id:"new"+m.id}))).map(m=>m.content)).toEqual(active.map(m=>m.content));
  const after = buildSessionContext({...input,messages:full});
  expect(after.estimatedTokens).toBeLessThan(buildSessionContext({...input,messages}).estimatedTokens / 2);
  expect(after.lastContextAnchor).toBeNull();
  expect(after.compaction).toMatchObject({coveredCount:8,keptRecentCount:4,canCompact:false});
  expect(after.messages.filter(m=>m.included)).toHaveLength(5);
  for (const id of ["cli:agy","cli:codex"]) expect(contextHistory(id,[...full,...history])).toEqual([summary,...history.slice(-9)]);
  expect(parseCompactArgs("keep=0  focus here")).toEqual({ok:true,keepRecent:0,focus:"focus here"});
  for (const bad of ["keep=foo","keep=-1","keep=51","keep=2.5","x".repeat(501)]) expect(parseCompactArgs(bad).ok).toBe(false);
  expect(buildSideChatSystemPrompt("name",messages,300)).toHaveLength(300);
});

test("compaction extracts paths from prose and keeps new conclusions on repeated folds", () => {
  const first = planSessionCompaction(history, {keepRecent:0});
  if (!first.canCompact) throw Error("expected summary");
  const summary: MessageRecord = {...history[0]!, id:"summary", role:"system", content:first.summary, meta:{compaction:first.meta}};
  const more: MessageRecord[] = [
    {...history[0]!,id:"goal",content:"修改：src/core/store.ts，参见 /tmp/example.ts"},
    {...history[1]!,id:"result",content:"结论：执行完成",meta:{finishReason:"aborted"}},
  ];
  const result = planSessionCompaction([...history,summary,...more], {keepRecent:0});
  if (!result.canCompact) throw Error("expected second summary");
  expect(result.summary).toContain("执行完成");
  expect(result.summary).toContain("运行已中断");
  expect(result.summary).toContain("### 涉及文件与代码路径\n- src/core/store.ts\n- /tmp/example.ts");
});
