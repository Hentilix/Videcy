import { test, expect } from "bun:test";
import { fixture } from "./phase4-fixture";
const f = fixture(),
  { call } = f;
import { validateVoiceEndpointUrl } from "../src/core/voice-proxy";
test("literal loopback opt-in only, no private LAN or service recursion", async () => {
  for (const host of [
    "10.0.0.1",
    "169.254.169.254",
    "172.16.1.1",
    "192.168.0.1",
    "100.64.0.3",
    "[fc00::1]",
    "[fe80::1]",
    "127.1",
    "2130706433",
    "[::ffff:7f00:1]",
  ])
    await expect(validateVoiceEndpointUrl("http://" + host + ":8800", true, 3840)).rejects.toThrow();
  await expect(validateVoiceEndpointUrl("http://localhost:3840", true, 3840)).rejects.toThrow();
  await expect(validateVoiceEndpointUrl("http://127.0.0.1:8800", false, 3840)).rejects.toThrow();
  expect((await validateVoiceEndpointUrl("http://localhost:8800", true, 3840)).ip).toBe("127.0.0.1");
});
test("ASR and TTS pinned requests, secret masking, redirect and media rejection", async () => {
  const url = "http://localhost:8800/v1";
  await call("/settings/secrets/VOICE", "PUT", { value: f.secret });
  await call("/settings/voice", "PUT", {
    allowLocalEndpoint: true,
    asrProvider: "openai",
    asrBaseUrl: url,
    asrApiKeySecret: "VOICE",
    ttsBaseUrl: url,
    ttsApiKeySecret: "VOICE",
    ttsProvider: "openai",
    ttsStyle: "calm",
  });
  const original = globalThis.fetch;
  let status = 200;
  const seen: Request[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    seen.push(r);
    if (status === 302) return new Response(null, { status, headers: { location: "http://10.0.0.1/" } });
    if (status === 400) return new Response(f.secret, { status });
    if (status === 201) return new Response("bad", { headers: { "content-type": "text/html" } });
    if (r.url.endsWith("transcriptions")) return Response.json({ text: "ok " + f.secret });
    return new Response("audio", { headers: { "content-type": "audio/mpeg" } });
  }, original) as typeof fetch;
  try {
    const asr = await call("/voice/transcribe", "POST", {
      audioBase64: "YWJj",
      mimeType: "audio/webm",
      language: "ja",
    });
    expect(asr.text).toContain("ok");
    expect((await seen[0].formData()).get("language")).toBe("ja");
    expect((await call("/voice/tts/test", "POST", {})).bytes).toBe(5);
    expect(await seen[1].json()).toMatchObject({ instructions: "calm", voice: "alloy", model: "tts-1" });
    for (const r of seen) {
      expect(r.redirect).toBe("error");
      expect(r.headers.get("Authorization") === "Bearer " + f.secret).toBe(true);
      expect(new URL(r.url).hostname).toBe("127.0.0.1");
    }
    for (status of [302, 400, 201]) expect((await call("/voice/tts/test", "POST", {})).ok).toBe(false);
    await call("/voice/tts", "POST", { text: "" }, 400);
  } finally {
    globalThis.fetch = original;
  }
});
test("newly protected values disappear from settings and in-flight ASR output", async () => {
  await call("/settings/voice", "PUT", {
    asrProvider: "openai",
    asrBaseUrl: "http://127.0.0.1:8800",
    allowLocalEndpoint: true,
    asrApiKeySecret: "ROTATE",
    ttsStyle: "private-phrase",
  });
  await call("/settings/secrets/STYLE", "PUT", { value: "private-phrase" });
  expect(JSON.stringify(await call("/settings"))).not.toContain("private-phrase");
  await call("/settings/secrets/ROTATE", "PUT", { value: f.secret });
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => {
    await call("/settings/secrets/ROTATE", "DELETE", {});
    return Response.json({ text: "spoken " + f.secret });
  }, original);
  try {
    expect((await call("/voice/transcribe", "POST", { mimeType: "audio/wav", audioBase64: "YWJj" })).text).toBe(
      "spoken [REDACTED]",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("missing, deleted or blank voice credentials stop ASR and TTS before transport", async () => {
  const url = "http://localhost:8800/v1";
  await call("/settings/voice", "PUT", {
    allowLocalEndpoint: true,
    asrProvider: "openai",
    asrBaseUrl: url,
    asrApiKeySecret: "VOICE_ASR",
    ttsProvider: "openai",
    ttsBaseUrl: url,
    ttsApiKeySecret: "VOICE_TTS",
  });
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = Object.assign(async () => {
    requests++;
    throw new Error("unexpected voice request");
  }, original);
  async function rejectBoth() {
    for (const [path, body] of [
      ["/voice/transcribe", { audioBase64: "YWJj", mimeType: "audio/webm" }],
      ["/voice/tts", { text: "test" }],
    ] as const) {
      const response = await call(path, "POST", body, 400);
      expect(response.error).toContain("密钥");
      expect(requests).toBe(0);
    }
  }
  try {
    await rejectBoth();
    for (const key of ["VOICE_ASR", "VOICE_TTS"]) {
      await call("/settings/secrets/" + key, "PUT", { value: f.secret });
      await call("/settings/secrets/" + key, "DELETE", {});
    }
    await rejectBoth();
    for (const key of ["VOICE_ASR", "VOICE_TTS"]) await call("/settings/secrets/" + key, "PUT", { value: "   " });
    await rejectBoth();
  } finally {
    globalThis.fetch = original;
  }
});
