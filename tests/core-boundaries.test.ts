import { expect, test } from "bun:test";
import { dirname, resolve, sep } from "node:path";

test("core has no runtime imports from the web UI or plugins", async () => {
  const scanner = new Bun.Transpiler({ loader: "ts" });
  const forbidden = ["src/web", "plugins"].map((dir) => resolve(dir) + sep);
  const files = await Array.fromAsync(new Bun.Glob("src/core/**/*.ts").scan("."));
  expect(files).toContain("src/core/settings-schema.ts");
  const violations: string[] = [];
  for (const file of files) {
    for (const { path } of scanner.scanImports(await Bun.file(file).text())) {
      const target = resolve(dirname(file), path);
      if (forbidden.some((dir) => target.startsWith(dir))) violations.push(file + " -> " + path);
    }
  }
  expect(violations).toEqual([]);
});
