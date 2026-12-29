import { test, expect } from "bun:test";
import { fixture } from "./phase2-fixture";
import memory from "../plugins/memory";
test("memory gates, retrieval budgets, scoped clear and redacted export", async () => {
  await using f = await fixture();
  await f.app.kernel.mountPlugin(memory);
  const id = await f.session("local:harness");
  const { call } = f;
  for (let i = 0; i < 10; i++)
    await call(
      "memories",
      "POST",
      {
        title: "item" + i,
        content: "a".repeat(60),
        pinned: true,
        scope: i ? "global" : "workspace",
        workspacePath: i ? undefined : f.options.cwd,
      },
      201,
    );
  const context = async () => (await call("sessions/" + id + "/context")).memories;
  expect((await context()).count).toBe(8);
  const set = (p: object) => call("settings/memory", "PUT", p);
  await set({ maxRetrievedMemories: 2, maxChars: 200 });
  expect((await context()).count).toBeLessThanOrEqual(2);
  expect((await context()).chars).toBeLessThanOrEqual(200);
  await set({ autoRetrieve: false });
  expect(await context()).toBeUndefined();
  const tools = () => f.app.kernel.listTools().filter((t) => t.name.startsWith("memory_"));
  expect(tools()).toHaveLength(3);
  await set({ enabled: false });
  expect(tools()).toHaveLength(0);
  expect(await f.run(id, "/remember test")).toContain("禁用");
  await call("memories?scope=workspace", "DELETE", undefined, 400);
  expect(
    (await call("memories?scope=workspace&workspacePath=" + encodeURIComponent(f.options.cwd), "DELETE")).deleted,
  ).toBe(1);
  expect((await call("memories/export")).memories).toHaveLength(9);
});
test("hook import validates atomically and tool outcomes are exclusive", async () => {
  await using f = await fixture();
  const { call } = f;
  let calls = 0;
  await f.app.kernel.mountPlugin({
    name: "probe",
    setup(ctx) {
      for (const name of ["workspace_write_file", "workspace_read_file"])
        ctx.registerTool({
          name,
          description: "sample",
          parameters: { type: "object" },
          execute() {
            calls++;
            return "ok";
          },
        });
    },
  });
  const hook = {
    name: "gate",
    event: "tool_before",
    actionType: "command",
    matcher: "^workspace_write",
    command: "exit 2",
  };
  for (const matcher of ["[", "(a+)+"])
    await call("hooks/import", "POST", { hooks: [hook, { ...hook, matcher }] }, 400);
  expect(f.app.store.countHooks()).toBe(0);
  await call(
    "hooks/import",
    "POST",
    {
      hooks: [
        hook,
        ...["tool_after", "tool_error"].map((event) => ({ ...hook, event, matcher: null, command: "exit 1" })),
      ],
    },
    201,
  );
  const run = (name: string) =>
    f.app.kernel.callTool(name, {}, { sessionId: "s", cwd: f.options.cwd, signal: new AbortController().signal });
  expect((await run("workspace_write_file")).isError).toBe(true);
  expect((await run("workspace_read_file")).output).toBe("ok");
  expect(calls).toBe(1);
  expect(
    f.app.store
      .listHookLogs()
      .map((l) => l.event)
      .sort(),
  ).toEqual(["tool_after", "tool_before", "tool_error"]);
  const exported = await call("hooks/export");
  expect(exported.hooks[0].id).toBeUndefined();
  expect(exported.hooks[0].matcher).toBe("^workspace_write");
});
test("pre-matcher SQLite upgrades twice without losing the hook", async () => {
  const { Database } = await import("bun:sqlite");
  const { SessionStore } = await import("../src/core/store");
  await using f = await fixture();
  const path = f.options.cwd + "/old.db";
  const db = new Database(path);
  db.run(
    "CREATE TABLE hooks(id TEXT PRIMARY KEY,name TEXT,event TEXT,action_type TEXT,enabled INTEGER,workspace_filter TEXT,prompt_text TEXT,command TEXT,timeout_ms INTEGER,created_at INTEGER,updated_at INTEGER)",
  );
  db.run("INSERT INTO hooks VALUES('old','legacy','before_run','command',1,null,null,'echo ok',1000,1,1)");
  db.close();
  for (let i = 0; i < 2; i++) {
    const store = new SessionStore(path);
    try {
      expect(store.listHooks()[0]).toMatchObject({ name: "legacy", command: "echo ok", matcher: undefined });
    } finally {
      store.close();
    }
  }
});

for (const matcher of ["^(a+|b)+$", "^(a|aa)+$", "^(?:ab(c{2,})d)*$"]) {
  test("hook import rejects repeated ambiguous or nested groups " + matcher, async () => {
    await using f = await fixture();
    await f.call(
      "hooks/import",
      "POST",
      { hooks: [{ name: "unsafe", event: "tool_before", actionType: "command", command: "exit 0", matcher }] },
      400,
    );
    expect(f.app.store.countHooks()).toBe(0);
  });
}
for (const change of ["disabled", "isolated"]) {
  test("memory access is rechecked after tool_before when " + change, async () => {
    await using f = await fixture();
    await f.app.kernel.mountPlugin(memory);
    const id = await f.session("local:harness");
    const marker = Bun.file(f.options.cwd + "/entered");
    await f.call(
      "hooks/import",
      "POST",
      {
        hooks: [
          {
            name: "slow",
            event: "tool_before",
            actionType: "command",
            matcher: "^memory_save$",
            command: "touch entered && sleep 0.25",
          },
        ],
      },
      201,
    );
    const pending = f.app.kernel.callTool(
      "memory_save",
      { content: "blocked write" },
      { sessionId: id, cwd: f.options.cwd, signal: new AbortController().signal },
    );
    for (let i = 0; i < 100 && !(await marker.exists()); i++) await Bun.sleep(10);
    expect(await marker.exists()).toBe(true);
    if (change === "disabled") await f.call("settings/memory", "PUT", { enabled: false });
    else await f.call("sessions/" + id, "PATCH", { isolated: true });
    expect((await pending).isError).toBe(true);
    expect(f.app.store.listMemories()).toHaveLength(0);
  });
}
