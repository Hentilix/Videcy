import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import leadMode from "../plugins/lead-mode";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompactionSummary,
  buildSessionContext,
  buildSideChatSystemPrompt,
  formatSessionMarkdown,
  normalizeImageAttachments,
  redactMessage,
  validateSessionImportPayload,
} from "../src/core/context";
import { createVidecyApp, type VidecyApp } from "../src/server/app";
import { createOpenAiCompatBackend } from "../src/backends/api-openai";
import { createAcpBackend } from "../src/backends/acp-backend";
import type { ImageAttachment, MessageRecord, RunRequest } from "../src/core/types";

const png: ImageAttachment = {
  id: "img",
  name: "old.png",
  mimeType: "image/png",
  size: 68,
  dataUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
const message: MessageRecord = {
  id: "m",
  sessionId: "s",
  role: "user",
  content: "",
  createdAt: 1,
  meta: { attachments: [png] },
};
const request: RunRequest = {
  sessionId: "s",
  backendId: "local:harness",
  prompt: "new",
  systemPrompt: "",
  history: [message],
  attachments: [{ ...png, name: "new.png" }],
  cwd: ".",
  signal: new AbortController().signal,
};
let app: VidecyApp;
let dir: string;
async function setup() {
  dir = mkdtempSync(join(tmpdir(), "videcy-images-"));
  app = await createVidecyApp({ cwd: dir, pluginsDir: join(dir, "plugins"), dbPath: ":memory:", watchPlugins: false });
  return app.store.createSession({ cwd: dir, backendId: "local:harness" });
}
afterEach(async () => {
  if (app) await app.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const post = (id: string, body: unknown) =>
  app.fetch(
    new Request("http://localhost/api/sessions/" + id + "/run", { method: "POST", body: JSON.stringify(body) }),
  );

test("checks canonical base64, bytes, signatures, safe names and plain records", () => {
  for (const dataUrl of [
    "data:image/svg+xml;base64,iVBORw0KGgo=",
    "data:text/plain;base64,iVBORw0KGgo=",
    "data:image/png;base64,AAAA",
    png.dataUrl + "!",
    png.dataUrl.slice(0, -1),
    png.dataUrl + "A".repeat(2800000),
    "data:image/png;base64," + Buffer.alloc(2097153).fill(Buffer.from("89504e470d0a1a0a", "hex")).toString("base64"),
  ])
    expect(normalizeImageAttachments([{ ...png, dataUrl }]).ok).toBe(false);
  for (const raw of [
    [{ ...png, mimeType: "image/jpeg" }],
    [{ ...png, constructor: {} }],
    [Object.create(png)],
    Array(5).fill(png),
    null,
  ])
    expect(normalizeImageAttachments(raw).ok).toBe(false);
  const normalized = normalizeImageAttachments([{ ...png, size: 99, name: "../a\\<private>\x00.png" }], ["private"]);
  expect(normalized).toEqual({ ok: true, attachments: [{ ...png, name: "[REDACTED].png" }] });
  const safe = redactMessage({ ...message, meta: { attachments: [{ ...png, id: "iVB", name: "iVB.png" }] } }, ["iVB"]);
  expect(safe.meta?.attachments).toEqual([{ ...png, id: "[REDACTED]", name: "[REDACTED].png" }]);
});

test("complete PNG, GIF, JPEG and WebP pass, removing one base64 group fails", () => {
  for (const [mimeType, data] of [
    ["image/png", png.dataUrl.split(",")[1]],
    ["image/gif", "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="],
    [
      "image/jpeg",
      "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z",
    ],
    ["image/webp", "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA="],
  ]) {
    const dataUrl = "data:" + mimeType + ";base64," + data;
    expect(normalizeImageAttachments([{ ...png, mimeType, dataUrl }]).ok).toBe(true);
    expect(normalizeImageAttachments([{ ...png, mimeType, dataUrl: dataUrl.slice(0, -4) }]).ok).toBe(false);
  }
});

test("import exempts only validated attachments from meta size", () => {
  // Insert a valid tEXt chunk just before IEND to exceed the 512 KiB metadata limit.
  const bytes = Buffer.from(png.dataUrl.split(",")[1], "base64");
  const chunk = Buffer.alloc(450012, 65);
  chunk.writeUInt32BE(450000);
  chunk.write("tEXtNote\0", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const image = {
    ...png,
    dataUrl:
      "data:image/png;base64," + Buffer.concat([bytes.subarray(0, -12), chunk, bytes.subarray(-12)]).toString("base64"),
  };
  const payload = (item: unknown, other = "") => ({
    schemaVersion: 1,
    session: { title: "t", backendId: "local:harness" },
    messages: [{ ...message, meta: { attachments: [item], other } }],
  });
  const result = validateSessionImportPayload(payload(image));
  expect(result.ok && result.data.messages[0].meta?.attachments).toEqual([{ ...image, size: 450080 }]);
  expect(validateSessionImportPayload(payload({ ...png, dataUrl: "invalid" })).ok).toBe(false);
  expect(validateSessionImportPayload(payload(image, "x".repeat(530000))).ok).toBe(false);
});

test("image-only HTTP run persists, previews, compacts and exports without encoding the pixels as tokens", async () => {
  const { id } = await setup();
  for (const input of [null, [], { prompt: "" }, { prompt: "bad", attachments: [{ ...png, dataUrl: "bad" }] }])
    expect((await post(id, input)).status).toBe(400);
  expect((await post(id, { prompt: "a".repeat(12 * 1024 * 1024) })).status).toBe(413);
  const res = await post(id, { prompt: "", attachments: [png] });
  expect(res.status).toBe(200);
  await res.text();
  const session = app.store.getSession(id)!;
  expect(session.title).toBe("图片 · old.png");
  const messages = app.store.listMessages(id);
  expect(messages[0].meta?.attachments).toEqual([png]);
  const snapshot = buildSessionContext({
    sessionId: id,
    backendId: session.backendId,
    systemPrompt: "",
    messages,
    hasBeforeRunHooks: false,
  });
  expect(snapshot.messages[0].estimatedTokens).toBe(256);
  for (const text of [
    JSON.stringify(snapshot),
    snapshot.messages[0].preview,
    messages[1].content,
    buildCompactionSummary(messages),
    formatSessionMarkdown(session, messages),
    buildSideChatSystemPrompt(session.title, messages),
  ]) {
    expect(text).toContain("old.png");
    expect(text).not.toContain("base64");
  }
});

test("Steer and enqueue retain the image privately and publish only metadata", async () => {
  const { id } = await setup();
  const seen: RunRequest[] = [],
    updates: unknown[] = [];
  app.runManager.on("queue:updated", (event) => {
    updates.push(event);
  });
  await app.kernel.mountPlugin({
    name: "record",
    setup(ctx) {
      ctx.onBeforeRun(({ request }) => {
        seen.push(request);
      });
    },
  });
  const events = await app.fetch(new Request("http://localhost/api/events"));
  const reader = events.body!.getReader();
  const first = await post(id, { prompt: "first" });
  const ids = new Map<string, string>();
  for (const flag of ["enqueue", "steer"]) {
    const response = await post(id, { [flag]: true, attachments: [{ ...png, id: png.dataUrl, name: flag + ".png" }] });
    expect(response.status).toBe(202);
    const body = await response.text();
    expect(body).not.toContain("dataUrl");
    expect(body).not.toContain(png.dataUrl);
    const imageId = JSON.parse(body).item.attachments[0].id;
    expect(imageId).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    ids.set(flag, imageId);
    expect(JSON.parse(body).item.attachments[0].name).toBe(flag + ".png");
    if (flag === "enqueue") {
      const runs = await (await app.fetch(new Request("http://localhost/api/runs"))).text();
      expect(runs).toContain("enqueue.png");
      expect(runs).not.toContain("dataUrl");
      expect(runs).not.toContain(png.dataUrl);
    }
  }
  await first.text();
  for (let i = 0; i < 200 && app.runManager.isRunning(id); i++) await Bun.sleep(10);
  expect(app.runManager.isRunning(id)).toBe(false);
  const frames = [];
  for (let i = 0; i < updates.length;) {
    const { done, value } = await reader.read();
    if (done) break;
    const frame = new TextDecoder().decode(value);
    frames.push(frame);
    if (frame.includes("queue:updated")) i++;
  }
  await reader.cancel();
  expect(frames.join("")).toContain("steer.png");
  expect(frames.join("")).not.toContain("dataUrl");
  expect(frames.join("")).not.toContain(png.dataUrl);
  expect(JSON.stringify(updates)).not.toContain(png.dataUrl);
  expect(JSON.stringify(updates)).not.toContain("dataUrl");
  expect(JSON.stringify(updates)).toContain("steer.png");
  const expected = ["steer", "enqueue"].map((flag) => [{ ...png, id: ids.get(flag)!, name: flag + ".png" }]);
  expect(seen.filter((req) => req.attachments).map((req) => req.attachments)).toEqual(expected);
  expect(
    app.store
      .listMessages(id)
      .filter((m) => m.role === "user")
      .slice(1)
      .map((m) => m.meta?.attachments),
  ).toEqual(expected);
});

test("Vision preserves images across a real tool round while redacting text", async () => {
  await setup();
  await app.kernel.mountPlugin({
    name: "test",
    setup(ctx) {
      ctx.registerTool({ name: "echo", description: "echo", parameters: { type: "object" }, execute: () => "called" });
    },
  });
  const backend = createOpenAiCompatBackend({
    id: "vision",
    name: "Vision",
    description: "test",
    defaultModel: "test",
    defaultBaseUrl: "https://example.invalid",
    apiKeyEnv: "TEST_VISION",
    baseUrlEnv: "TEST_VISION_URL",
    resolveOverride: () => ({ apiKey: "iVB" }),
    kernel: app.kernel,
  });
  const bodies: Array<{ messages: Array<{ content: unknown }> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const delta =
      bodies.length === 1
        ? { tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "echo", arguments: "{}" } }] }
        : { content: "done" };
    return new Response("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n\n");
  }) as typeof fetch;
  try {
    await backend.run(
      {
        ...request,
        prompt: "new iVB",
        history: [
          { ...message, content: "plain", meta: undefined },
          { ...message, content: "old" },
        ],
      },
      () => {},
    );
  } finally {
    globalThis.fetch = original;
  }
  expect(bodies).toHaveLength(2);
  expect(bodies[1].messages.at(-1)?.content).toBe("called");
  for (const { messages } of bodies) {
    expect(messages[0].content).toBe("plain");
    for (const [i, text] of ["old", "new [REDACTED]"].entries())
      expect(messages[i + 1].content).toEqual([
        { type: "text", text },
        { type: "image_url", image_url: { url: png.dataUrl } },
      ]);
  }
});

test("CLI and ACP processes receive history and current metadata without data URLs", async () => {
  await setup();
  const file = join(dir, "received");
  for (const name of ["codex", "agy"])
    writeFileSync(join(dir, name), '#!/bin/sh\nprintf "%s" "$*" > received\n', { mode: 0o755 });
  const acp = createAcpBackend({
    id: "acp",
    name: "test",
    description: "test",
    command: process.execPath,
    args: [
      "-e",
      `
    for await (const line of require("node:readline").createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line);
      if(method==="session/prompt") await Bun.write("received",JSON.stringify(params));
      console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,sessionId:"s",stopReason:"end_turn"}}));
    }`,
    ],
  });
  for (const name of ["codex", "agy", "acp"]) {
    writeFileSync(file, "");
    if (name === "acp") await acp.run({ ...request, cwd: dir, backendId: acp.id }, () => {});
    else {
      // Bun.which reads the startup PATH. Isolate the process before importing either adapter.
      const source = `
        import {createCodexBackend} from "./src/backends/cli-codex";
        import {createAgyBackend} from "./src/backends/cli-agy";
        if (Bun.which("${name}") !== ${JSON.stringify(join(dir, name))}) throw Error("Unexpected CLI path");
        const backend = ${name === "codex" ? "createCodexBackend" : "createAgyBackend"}();
        await backend.run({...${JSON.stringify({ ...request, cwd: dir })},backendId:backend.id,signal:new AbortController().signal},()=>{});
      `;
      const result = Bun.spawnSync([process.execPath, "-e", source], { env: { PATH: dir }, timeout: 3000 });
      expect(result.exitCode).toBe(0);
    }
    const text = await Bun.file(file).text();
    expect(text).toContain("old.png");
    expect(text).toContain("new.png");
    expect(text).not.toContain("base64");
  }
});

test("legacy attachment metadata never forwards malformed or remote images, even without secrets", async () => {
  const { id } = await setup();
  const remote = { ...png, dataUrl: "https://example.invalid/must-not-load" };
  for (const [index, attachments] of [{ bad: true }, [remote], [null, png, remote]].entries()) {
    const meta = { attachments, other: "kept" } as MessageRecord["meta"];
    const raw = { ...message, sessionId: id, meta };
    app.store.appendMessage({ sessionId: id, role: "user", content: "", meta });
    for (const safe of [app.store.listMessages(id).at(-1)!, redactMessage(raw, []), redactMessage(raw, ["private"])]) {
      expect(safe.meta?.other).toBe("kept");
      expect(safe.meta?.attachments).toEqual(index === 2 ? [png] : undefined);
      expect(JSON.stringify(safe)).not.toContain(remote.dataUrl);
    }
  }
});

test("Vision transport and HTTP errors and global run:end omit echoed image URLs", async () => {
  const { id } = await setup();
  const backend = createOpenAiCompatBackend({
    id: "vision-error",
    name: "Vision",
    description: "test",
    defaultModel: "test",
    defaultBaseUrl: "https://example.invalid",
    apiKeyEnv: "TEST_VISION",
    baseUrlEnv: "TEST_VISION_URL",
    resolveOverride: () => ({ apiKey: "fixture-key" }),
  });
  await app.kernel.mountPlugin({
    name: "errors",
    setup(ctx) {
      ctx.registerBackend(backend);
      ctx.registerBackend({
        ...backend,
        id: "echo-error",
        async run() {
          throw new Error("echo " + png.dataUrl);
        },
      });
    },
  });
  const original = globalThis.fetch;
  const events = await app.fetch(new Request("http://localhost/api/events"));
  const reader = events.body!.getReader();
  const errors: string[] = [];
  app.runManager.on("run:end", (event) => {
    errors.push(event.error!);
  });
  try {
    for (const mode of ["http", "transport", "other"]) {
      globalThis.fetch = Object.assign(
        async () => {
          if (mode === "transport") throw new Error("network " + png.dataUrl);
          return new Response("invalid image: " + png.dataUrl, { status: 400 });
        },
        { preconnect: original.preconnect },
      );
      if (mode !== "other") await expect(backend.run(request, () => {})).rejects.toThrow("[IMAGE_DATA_OMITTED]");
      const response = await post(id, { backendId: mode === "other" ? "echo-error" : backend.id, attachments: [png] });
      const lines = (await response.text()).split("\n").filter((line) => line.includes('"type":"error"'));
      expect(lines.join("")).toContain("[IMAGE_DATA_OMITTED]");
      expect(lines.join("")).not.toContain(png.dataUrl);
      let frame = "";
      do {
        const result = await reader.read();
        if (result.done) throw new Error("missing run:end");
        frame = new TextDecoder().decode(result.value);
        expect(frame).not.toContain(png.dataUrl);
      } while (!frame.includes("run:end"));
      expect(frame).toContain("[IMAGE_DATA_OMITTED]");
      expect(errors.at(-1)).toContain("[IMAGE_DATA_OMITTED]");
    }
  } finally {
    globalThis.fetch = original;
    await reader.cancel();
  }
});

test("lead_read gives the model image metadata only and leaves the Worker image intact", async () => {
  const parent = await setup();
  await app.kernel.mountPlugin(leadMode);
  const worker = app.store.createSession({ parentSessionId: parent.id, backendId: "local:harness", cwd: dir });
  app.store.appendMessage({ sessionId: worker.id, role: "user", content: "see", meta: { attachments: [png] } });
  const result = await app.kernel.callTool(
    "lead_read",
    { workerId: worker.id },
    { sessionId: parent.id, cwd: dir, signal: request.signal },
  );
  expect(result.isError).toBe(false);
  expect(result.output).not.toContain(png.dataUrl);
  expect(JSON.parse(result.output).messages[0].meta.attachments).toEqual([
    { id: "img", type: "image", mimeType: "image/png", name: "old.png", size: 68 },
  ]);
  expect(app.store.listMessages(worker.id)[0].meta?.attachments).toEqual([png]);
  const backend = createOpenAiCompatBackend({
    id: "lead-vision",
    name: "Vision",
    description: "test",
    defaultModel: "test",
    defaultBaseUrl: "https://example.invalid",
    apiKeyEnv: "TEST_VISION",
    baseUrlEnv: "TEST_VISION_URL",
    resolveOverride: () => ({ apiKey: "fixture-key" }),
    kernel: app.kernel,
  });
  const original = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const delta =
        bodies.length === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "read",
                  type: "function",
                  function: {
                    name: "lead_read",
                    arguments: JSON.stringify({ workerId: worker.id }),
                  },
                },
              ],
            }
          : { content: "done" };
      return new Response("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n\n");
    },
    { preconnect: original.preconnect },
  );
  try {
    await backend.run({ ...request, sessionId: parent.id, history: [], attachments: undefined }, () => {});
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain(png.name);
    expect(bodies[1]).not.toContain(png.dataUrl);
  } finally {
    globalThis.fetch = original;
  }
});
