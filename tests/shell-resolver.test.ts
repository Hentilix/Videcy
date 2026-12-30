import { expect, test } from "bun:test";
import { resolveShellCommand } from "../src/core/process";
import { fixture } from "./phase2-fixture";
import workspaceRunner from "../plugins/workspace-runner";
import { writeFileSync } from "node:fs";

test("shell modes and missing Git Bash", () => {
  const opts = { platform: "win32", which: () => null, fileExists: () => false } as const;
  for (const windowsShell of ["auto", "cmd"] as const)
    expect(resolveShellCommand("x", { ...opts, windowsShell })).toEqual(["cmd", "/c", "x"]);
  expect(resolveShellCommand("x", { ...opts, windowsShell: "powershell" })).toEqual([
    "powershell",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "x",
  ]);
  expect(() => resolveShellCommand("x", { ...opts, windowsShell: "gitbash" })).toThrow();
  expect(resolveShellCommand("x", { ...opts, windowsShell: "gitbash", which: () => "bash.exe" })).toEqual([
    "bash.exe",
    "-lc",
    "x",
  ]);
  expect(resolveShellCommand("x", { terminalShell: "/bin/sh" })).toEqual(["/bin/sh", "-c", "x"]);
});

test("runner invokes selected executable then switches back to the platform shell", async () => {
  await using f = await fixture();
  await f.app.kernel.mountPlugin(workspaceRunner);
  const sessionId = await f.session("local:harness");
  const custom = f.options.cwd + "/interpreter";
  writeFileSync(custom, '#!/bin/sh\necho chosen-shell\nexec /bin/sh "$@"\n', { mode: 0o700 });
  for (const terminalShell of [custom, ""]) {
    await f.call("settings/system", "PUT", { terminalShell });
    const { runId } = await f.call("ext/workspace-runner/run", "POST", { sessionId, command: "echo ok" }, 201);
    const stream = await f.call("ext/workspace-runner/stream?runId=" + runId + "&sessionId=" + sessionId);
    expect(stream).toContain("ok");
    expect(stream.includes("chosen-shell")).toBe(!!terminalShell);
  }
});
