import { test, expect } from "bun:test";
import { fixture } from "./phase4-fixture";
const f = fixture(),
  { call } = f;
import tools from "../plugins/workspace-tools";
test("hashline stale edits fail atomically", async () => {
  const kernel = f.app.kernel;
  await kernel.mountPlugin(tools, undefined, { config: { allowWrite: true } });
  const path = "example.txt";
  const invoke = (name: string, args = {}) =>
    kernel.callTool(
      "workspace_" + name,
      { path, ...args },
      { cwd: f.dir, sessionId: "test", signal: new AbortController().signal },
    );
  expect((await invoke("write_file", { content: "one\ntwo" })).output).toBe("Wrote example.txt (7 bytes)");
  expect((await invoke("read_file")).output).toBe("one\ntwo");
  expect((await invoke("hashline_edit", { edits: [] })).isError).toBe(true);
  await call("/settings/tools", "PUT", { hashlineEdit: true });
  const lines = (await invoke("read_file")).output.split("\n");
  expect(lines[0]).toMatch(/^1:[a-f0-9]{4}\|one$/);
  const edits = lines.map((line) => ({ anchor: line.split("|")[0], content: "changed" }));
  expect((await invoke("hashline_edit", { edits: [edits[1]] })).isError).toBe(false);
  expect((await invoke("hashline_edit", { edits })).isError).toBe(true);
  expect(await Bun.file(f.dir + "/" + path).text()).toBe("one\nchanged");
  expect((await invoke("write_file", { content: "new" })).output).toContain("-changed");
});
