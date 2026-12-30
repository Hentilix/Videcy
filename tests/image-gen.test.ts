import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { fixture } from "./phase2-fixture";
import { validateOutboundEndpointUrl } from "../src/core/web-guard";
const base = "ext/image-gen/";
async function enable(f: Awaited<ReturnType<typeof fixture>>) {
  const status = await f.app.pluginHost.loadFile(resolve("plugins/image-gen.ts"));
  expect(status.status).toBe("disabled");
  await f.call(base + "models", "GET", undefined, 404);
  await f.call("plugins/user%3Aimage-gen/enabled", "PUT", { enabled: true });
  expect(f.app.kernel.listTools().some((t) => t.name === "image_generate")).toBe(true);
  await f.call("settings/secrets/IMAGE", "PUT", { value: f.secret });
}
const endpoint = {
  id: "custom",
  protocol: "openai",
  model: "test",
  apiKeySecret: "IMAGE",
  allowLocalEndpoint: true,
};
test("official models, secret references only and outbound endpoint restrictions", async () => {
  await using f = await fixture();
  await enable(f);
  expect((await f.call(base + "models")).models.length).toBeGreaterThanOrEqual(2);
  for (const extra of [
    { apiKey: "plain" },
    { baseUrl: "http://user:pass@example.org" },
    { apiKeySecret: "not-a-key" },
    { baseUrl: "https://example.org?token=bad" },
  ])
    await f.call(
      "settings/imageGen",
      "PUT",
      { customEndpoints: [{ ...endpoint, baseUrl: "https://example.org", ...extra }] },
      400,
    );
  for (const host of [
    "10.0.0.1",
    "169.254.169.254",
    "127.0.0.1:3840",
    "localhost:3840",
    "[::1]:3840",
    "192.168.1.1",
    "127.0.0.1:8888",
  ]) {
    const baseUrl = "http://" + host,
      allowLocalEndpoint = !host.endsWith("8888");
    expect((await validateOutboundEndpointUrl(baseUrl, { allowLocalEndpoint, ownPort: 3840 })).ok).toBe(false);
    await f.call("settings/imageGen", "PUT", {
      defaultModel: "custom",
      customEndpoints: [{ ...endpoint, baseUrl, allowLocalEndpoint }],
    });
    await f.call(base + "generate", "POST", { prompt: "test" }, 400);
  }
  expect(JSON.stringify(f.app.store.getSetting("settings:imageGen"))).not.toContain(f.secret);
});
test("OpenAI and Gemini payloads use guarded local http, correct ratios and auth", async () => {
  await using f = await fixture();
  await enable(f);
  const calls: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname,
        openai = path === "/images/generations";
      calls.push({
        path,
        body: await req.json(),
        authorized: openai
          ? req.headers.get("Authorization") === "Bearer " + f.secret
          : req.headers.get("x-goog-api-key") === f.secret,
      });
      return Response.json(
        openai
          ? { data: [{ b64_json: "aW1n" }] }
          : { candidates: [{ content: { parts: [{ inlineData: { data: "aW1n", mimeType: "image/png" } }] } }] },
      );
    },
  });
  try {
    for (const protocol of ["openai", "gemini"]) {
      await f.call("settings/imageGen", "PUT", {
        defaultModel: "custom",
        aspectRatio: "16:9",
        customEndpoints: [{ ...endpoint, protocol, baseUrl: server.url.origin }],
      });
      expect((await f.call(base + "generate", "POST", { prompt: "draw" })).image).toBe(
        "data:image/png;base64,aW1n",
      );
    }
    expect(calls).toMatchObject([
      { path: "/images/generations", authorized: true, body: { size: "1792x1024" } },
      {
        path: "/models/test:generateContent",
        authorized: true,
        body: { generationConfig: { imageConfig: { aspectRatio: "16:9" } } },
      },
    ]);
  } finally {
    server.stop(true);
  }
});

test("request mapping covers landscape, portrait and native Gemini", async () => {
  const { imageRequest } = await import("../plugins/image-gen");
  const model = { ...endpoint, protocol: "openai" as const, baseUrl: "http://localhost" };
  expect(imageRequest(model, "16:9", "draw")).toMatchObject({
    path: "/images/generations",
    body: { size: "1792x1024" },
  });
  expect(imageRequest(model, "9:16", "draw").body).toMatchObject({ size: "1024x1792" });
  expect(imageRequest({ ...model, protocol: "gemini" }, "16:9", "draw")).toMatchObject({
    path: "/models/test:generateContent",
    body: { generationConfig: { imageConfig: { aspectRatio: "16:9" } } },
  });
});
test("generic config cannot bypass image settings, reserved models cannot be shadowed", async () => {
  await using f = await fixture();
  await enable(f);
  await f.call("plugins/user%3Aimage-gen/config", "PUT", { config: { apiKey: "raw" } }, 400);
  await f.call(
    "settings/imageGen",
    "PUT",
    { customEndpoints: [{ ...endpoint, id: "gpt-image-1", baseUrl: "https://example.org" }] },
    400,
  );
});

test("DNS answer set must be entirely public, local exception is narrow", async () => {
  const resolveHost = async () => ["93.184.216.34", "10.1.2.3"];
  expect(
    (await validateOutboundEndpointUrl("https://example.org", { resolveHost, allowLocalEndpoint: true })).ok,
  ).toBe(false);
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    expect((await validateOutboundEndpointUrl("http://" + host + ":5555", { allowLocalEndpoint: true })).ok).toBe(
      true,
    );
    expect((await validateOutboundEndpointUrl("http://" + host + ":5555")).ok).toBe(false);
  }
  for (const url of [
    "file:///tmp/x",
    "http://127.1:9090",
    "http://user:pass@localhost:8080",
    "http://localhost:8080/\t",
  ])
    expect((await validateOutboundEndpointUrl(url, { allowLocalEndpoint: true })).ok).toBe(false);
});

test("updating or resetting endpoints clears only dangling image defaults in storage and API", async () => {
  await using f = await fixture();
  const custom = { ...endpoint, baseUrl: "https://example.org" };
  const save = (patch: object) => f.call("settings/imageGen", "PUT", patch);
  const reset = () => f.call("settings/reset", "POST", { namespace: "imageGen", field: "customEndpoints" });
  const stored = () => f.app.store.getSetting("settings:imageGen");
  for (const action of ["reset", "update"]) {
    await save({ customEndpoints: [custom], defaultModel: custom.id });
    expect(stored()).toMatchObject({ defaultModel: custom.id });
    const result = action === "reset" ? (await reset()).settings : await save({ customEndpoints: [] });
    expect(result.imageGen.defaultModel).toBe("");
    expect(stored()).toMatchObject({ defaultModel: "", customEndpoints: [] });
  }
  for (const defaultModel of ["gpt-image-1", "gemini-2.5-flash-image"]) {
    await save({ customEndpoints: [custom], defaultModel });
    expect((await reset()).settings.imageGen.defaultModel).toBe(defaultModel);
    expect(stored()).toMatchObject({ defaultModel, customEndpoints: [] });
  }
});
