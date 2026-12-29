import { test, expect } from "bun:test";
import { fixture } from "./phase4-fixture";
const f = fixture(),
  { call } = f;
import plugin from "../plugins/command-compactor";
import type { CommandCompactorService } from "../src/core/types";
test("real compactor keeps failure traces and stores only masked prefixes", async () => {
  await f.app.kernel.mountPlugin(plugin);
  const service = f.app.kernel.getService<CommandCompactorService>("command-compactor")!;
  const path = "/ext/command-compactor/stats",
    stack = "FAIL suite\nError: failure\n    at src/index.ts:42";
  await call("/settings/secrets/PRIVATE", "PUT", { value: f.secret });
  for (const enabled of [false, true]) {
    await call("/settings/tools", "PUT", { compressCommandOutput: enabled });
    for (const line of ["(pass) example", "[50%] Building CXX object", " create mode 100644 a"]) {
      const raw = (line + "\n").repeat(250) + stack + "\n" + (line + "\n").repeat(250);
      const result = service.compact("bun test " + f.secret, raw);
      expect(result.output).toContain(stack);
      if (enabled) expect(result.compactChars).toBeLessThan(raw.length / 2);
      else expect(result.output).toBe(raw);
    }
    expect((await call(path)).totals.runs).toBe(enabled ? 3 : 0);
  }
  expect((await call(path + "/clear", "POST", {})).cleared).toBe(3);
});
import runner from "../plugins/workspace-runner";
test("workspace_run_command compacts only its tool return and accounts for it", async () => {
  const { kernel, store } = f.app;
  await kernel.mountPlugin(plugin);
  await kernel.mountPlugin(runner, undefined, { config: { enableTool: true, toolAllowedPrefixes: ["cat"] } });
  const session = store.createSession({ cwd: f.dir, backendId: "local:harness" });
  const raw = "PASS a\n".repeat(500) + "FAIL b\n    at fn (b.ts:12)";
  await Bun.write(f.dir + "/log.txt", raw);
  for (const enabled of [false, true]) {
    await call("/settings/tools", "PUT", { compressCommandOutput: enabled });
    const result = await kernel.callTool(
      "workspace_run_command",
      { command: "cat log.txt" },
      { cwd: f.dir, sessionId: session.id, signal: new AbortController().signal },
    );
    expect(result.isError).toBe(false);
    const { output } = JSON.parse(result.output);
    expect(output.includes("FAIL b\n    at fn (b.ts:12)")).toBe(true);
    expect(output === raw).toBe(!enabled);
    const stats = await call("/ext/command-compactor/stats");
    expect(stats.totals.runs).toBe(enabled ? 1 : 0);
    if (enabled) {
      expect(stats.totals.savedChars).toBe(raw.length - output.length);
      expect(stats.totals.avgSavingsRatio).toBeCloseTo(1 - output.length / raw.length);
    }
  }
});

test("ordinary prose resembling git status is preserved", async () => {
  await f.app.kernel.mountPlugin(plugin);
  await call("/settings/tools", "PUT", { compressCommandOutput: true });
  const service = f.app.kernel.getService<CommandCompactorService>("command-compactor")!;
  const raw = Array.from({ length: 30 }, (_, i) => "a detail for issue " + i).join("\n");
  expect(service.compact("cat report", raw).output).toBe(raw);
});
