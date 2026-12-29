import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createVidecyApp, type VidecyApp } from "../src/server/app";
import skills from "../plugins/local-skills";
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
test("unpicked skills start a missing system prompt without an undefined prefix", async () => {
  await Bun.write(join(dir, ".videcy/skills/demo/SKILL.md"), "demo instructions");
  await api("settings/chat", "PUT", { defaultSkillSelection: "auto", listUnpickedSkills: true });
  await app.kernel.mountPlugin(skills);
  await app.kernel.mountPlugin({
    name: "test:prompt",
    setup(ctx) {
      // A JavaScript plugin can remove a field even though RunRequest requires it.
      ctx.onBeforeRun(({ request }) => {
        Reflect.deleteProperty(request, "systemPrompt");
      }, 59);
      ctx.onBeforeRun((turn) => {
        turn.shortCircuitResponse = turn.request.systemPrompt;
      }, 61);
    },
  });
  const { assistantText } = await app.kernel.runTurn(
    {
      sessionId: "test",
      backendId: "local:harness",
      prompt: "unrelated",
      systemPrompt: "",
      cwd: dir,
      history: [],
      signal: new AbortController().signal,
    },
    () => {},
  );
  expect(assistantText).toBe("<available_skills>\ndemo\n</available_skills>");
});

test("skills POST routes reject malformed JSON before any filesystem action", async () => {
  await app.kernel.mountPlugin(skills);
  for (const action of ["delete", "open-folder", "sync-external"]) {
    const res = await app.fetch(
      new Request("http://localhost/api/ext/local-skills/" + action, {
        method: "POST",
        body: "{",
      }),
    );
    expect(res.status, action).toBe(400);
    expect(await res.json()).toEqual({ error: "参数无效" });
  }
});

test("skills scan, four selection modes, model routing, config reload and guarded sync/delete", async () => {
  await Bun.write(join(dir, "plugins/local-skills.ts"), Bun.file("plugins/local-skills.ts"));
  await app.close();
  app = await start();
  const base = "ext/local-skills/";
  const local = join(dir, ".videcy/skills/demo/SKILL.md");
  await Bun.write(local, "demo instructions");
  await Bun.write(join(dir, "extra/other/SKILL.md"), "second");
  const config = (disabledSkills: string[], dirs = ["extra"]) =>
    api("plugins/user%3Alocal-skills/config", "PUT", { config: { dirs, disabledSkills } });
  await config([]);
  expect((await api(base + "list")).skills).toHaveLength(2);
  expect((await api(base + "list?q=demo")).skills).toHaveLength(1);
  expect((await api(base + "detail?name=demo")).body).toContain("demo instructions");
  expect((await api(base + "open-folder", "POST", { dryRun: true })).path).toBe(join(dir, ".videcy/skills"));
  const calls: string[] = [];
  await app.kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerBackend({
        id: "test:skill",
        name: "test",
        kind: "local",
        description: "test",
        available: () => true,
        async run(req, emit) {
          calls.push(req.systemPrompt);
          emit({ type: "text_delta", text: '["other"]' });
          emit({ type: "done", finishReason: "stop" });
        },
      });
    },
  });
  const session = app.store.createSession({ backendId: "test:skill", cwd: dir });
  async function run(mode: string, prompt: string, patch = {}) {
    await api("settings/chat", "PUT", { defaultSkillSelection: mode, ...patch });
    const result = app.runManager.submit({ sessionId: session.id, prompt });
    if (result.kind !== "stream") throw Error(result.kind);
    await new Response(result.stream).text();
    return calls.at(-1)!;
  }
  expect(await run("explicit", "demo")).not.toContain("<skill ");
  expect(await run("explicit", "$demo")).toContain("demo instructions");
  expect(await run("none", "$demo")).not.toContain("<skill ");
  expect(await run("all", "hello")).toContain("second");
  expect(await run("auto", "demo")).toContain("<available_skills>");
  expect(await run("auto", "demo", { listUnpickedSkills: false })).toContain("demo instructions");
  expect(calls.at(-1)).not.toContain("other");
  expect(await run("auto", "hello", { skillModel: "test:skill" })).toContain("second");
  const key = crypto.randomUUID();
  await api("settings/secrets/SKILL_KEY", "PUT", { value: key });
  await api("settings/chat", "PUT", { skillModel: "test:skill::" + key }, 400);
  await config(["demo"]);
  expect(await run("explicit", "$demo")).not.toContain("<skill ");
  await config([]);
  expect(await run("explicit", "$demo")).toContain("<skill ");
  const sync = (target: string, status = 200) => api(base + "sync-external", "POST", { target }, status);
  await sync("export");
  expect(readFileSync(join(dir, "export/demo/SKILL.md"), "utf8")).toBe("demo instructions");
  symlinkSync(tmpdir(), join(dir, "escape"));
  for (const path of ["escape/demo", "../bad", "/"]) await sync(path, 403);
  await api(base + "delete", "POST", { name: "other" }, 403);
  await config([], []);
  expect((await api(base + "list")).skills).toHaveLength(1);
  await api(base + "delete", "POST", { name: "demo" });
  expect(existsSync(local)).toBe(false);
});
