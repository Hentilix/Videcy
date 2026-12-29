// Run with DOMINO_PATH pointing at @mixmark-io/domino. No server or external subscriptions needed.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createVidecyApp } from "../src/server/app";

const domino = require(process.env.DOMINO_PATH || "@mixmark-io/domino");
const window = domino.createWindow('<div id="root"></div>', "http://localhost/");
const {document} = window;
window.HTMLElement.prototype.scrollIntoView = () => {};
const storage = new Map<string,string>();
Object.assign(globalThis, { window, document, HTMLElement:window.HTMLElement,
  sessionStorage: { getItem:(k:string)=>storage.get(k)??null, setItem:(k:string,v:string)=>storage.set(k,v), removeItem:(k:string)=>storage.delete(k) },
  EventSource: class {close(){}},
});
const app = await createVidecyApp({cwd:process.cwd(), pluginsDir:resolve("plugins"),dbPath:":memory:",watchPlugins:false});
let runs=0;
globalThis.fetch = (async (url:string, init:RequestInit)=>{
  if(url.endsWith("/run")) {
    assert.equal(JSON.parse(String(init.body)).backendId,"local:harness");
    runs++;
  }
  return app.fetch(new Request("http://localhost"+url, init));
}) as typeof fetch;

const {createRoot} = await import("react-dom/client");
const {createElement} = await import("react");
const {App} = await import("../src/web/App");
const mount = ()=>{
  const root=createRoot(document.getElementById("root"));
  root.render(createElement(App));
  return root;
};
const query = (s:string)=>document.querySelector(s);
const all = (s:string)=>Array.from(document.querySelectorAll(s)) as HTMLElement[];
const button = (text:string)=>all("button").find(b=>b.textContent?.trim()===text);
async function wait(predicate:()=>unknown, name:string) {
  for(let n=0;n<150;n++){if(predicate())return; await Bun.sleep(10);}
  throw new Error("Timeout: "+name+"\n"+document.body.textContent.slice(-650));
}
function type(text:string) {
  const area=query(".composer textarea");
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,"value")!.set!.call(area,text);
  area.dispatchEvent(new window.Event("input",{bubbles:true}));
}
async function send(text:string){
  type(text);
  await Bun.sleep(15);
  const previous=runs;
  query(".composer .btn-primary").click();
  await wait(()=>runs===previous+1 && query(".composer .btn-primary") && !query(".msg-streaming"),"send");
}
let root=mount();
try {
  await wait(()=>query(".session-item") && !query(".composer textarea").disabled,"bootstrap");
  await send("original");
  await wait(()=>button("从这里分支"),"branch action");
  type("保留这段草稿");
  await Bun.sleep(15);
  button("从这里分支")!.click();
  await wait(()=>button("创建分支"),"branch panel");
  button("创建分支")!.click();
  await wait(()=>query(".branch-origin") && !query(".composer textarea").disabled,"child");
  assert.equal(runs,1);
  assert.equal(query(".composer textarea").value,"");
  assert.equal(button("带回原会话"),undefined);
  await send("second opinion");
  await wait(()=>button("带回原会话"),"return action");
  button("带回原会话")!.click();
  await wait(()=>!query(".branch-origin") && query(".composer textarea").value.includes("second opinion"),"quoted draft");
  assert.ok(query(".composer textarea").value.startsWith("保留这段草稿"));
  assert.equal(runs,2);
  assert.equal(app.store.listSessions().length,2);
  root.unmount();
  root=mount();
  await wait(()=>all(".session-item").length===2,"reload");
  const child = app.store.listSessions().find(s=>s.branch)!;
  all(".session-item")[app.store.listSessions().findIndex(s=>s.id===child.id)]?.click();
  await wait(()=>query(".branch-origin") && all(".msg").length===4,"restored child");
  assert.equal(runs,2);
  console.log("PASS · two explicit sends · isolated branch · preserved draft · remount");
} finally {
  root.unmount();
  await app.close();
}
