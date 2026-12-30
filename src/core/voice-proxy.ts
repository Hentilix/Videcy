import type { GuardedFetch } from "./network";
import { validateWebUrl } from "./web-guard";
import { redactText } from "./redaction";
import type { VoiceSettings, SecretsService } from "./types";
import { SettingsError, validateVoicePatch } from "./settings-schema";

const mib = 1024 * 1024;
export async function validateVoiceEndpointUrl(raw: string, local = false, port = 3840, preferIpv4=false) {
  const url = URL.parse(raw);
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\s\\]/.test(raw)
  )
    throw new SettingsError("无效语音服务地址");
  if (local && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw)) {
    const n = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (n === port || n === Number(process.env.PORT || process.env.VIDECY_PORT || 3840))
      throw new SettingsError("禁止请求 Videcy 服务自身");
    return { url, ip: url.hostname === "[::1]" ? "::1" : "127.0.0.1" };
  }
  const checked = await validateWebUrl(raw,{preferIpv4});
  if (!checked.ok) throw new SettingsError("语音服务地址被阻止");
  return { url, ip: checked.resolvedIps[0] };
}
async function bytes(source: Request | Response, max: number) {
  const reader = source.body?.getReader();
  if (!reader) throw new SettingsError("缺少数据");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new SettingsError("语音数据超过上限");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}
type Context = {
  guardedFetch:GuardedFetch;
  preferIpv4:boolean;
  settings: VoiceSettings;
  secrets: SecretsService;
  port: number;
  signal: AbortSignal;
  values: Set<string>;
};
function sensitive(ctx: Context) {
  for (const value of ctx.secrets.getRedactionValues()) ctx.values.add(value);
  return [...ctx.values];
}
async function post(ctx: Context, kind: "asr" | "tts", body: FormData | string) {
  const { settings: s, secrets, port, signal } = ctx;
  const key = s[kind === "tts" ? "ttsApiKeySecret" : "asrApiKeySecret"];
  const headers = new Headers();
  if (key) {
    const token = secrets.resolveEnv([key])[key];
    if (!token?.trim()) throw new SettingsError("未找到语音服务密钥");
    ctx.values.add(token);
    headers.set("Authorization", "Bearer " + token);
  }
  const { url, ip } = await validateVoiceEndpointUrl(
    s[kind === "tts" ? "ttsBaseUrl" : "asrBaseUrl"],
    s.allowLocalEndpoint,
    port,ctx.preferIpv4,
  );
  url.pathname = url.pathname.replace(/\/+$/, "") + (kind === "tts" ? "/audio/speech" : "/audio/transcriptions");
  if (typeof body === "string") headers.set("Content-Type", "application/json");
  const res = await ctx.guardedFetch(url, { method: "POST", body, headers, redirect: "error", signal },{ip,redactions:ctx.values});
  if (!res.ok) {
    await res.body?.cancel();
    throw Error("语音服务请求失败");
  }
  return res;
}
export async function proxyVoiceTranscribe(req: Request, ctx: Context) {
  const s = ctx.settings;
  if (!s.inputEnabled || s.asrProvider !== "openai") throw new SettingsError("未启用兼容听写");
  let file: Blob, language: unknown;
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data")) {
    const data = await new Response(await bytes(req, 26 * mib), { headers: { "Content-Type": type } }).formData();
    const item = data.get("file");
    if (!(item instanceof Blob)) throw new SettingsError("缺少录音");
    file = item;
    language = data.get("language") ?? s.language;
  } else {
    const input = JSON.parse((await bytes(req, 35 * mib)).toString());
    if (
      typeof input?.audioBase64 !== "string" ||
      !/^([A-Za-z0-9+/]+)={0,2}$/.test(input.audioBase64) ||
      input.audioBase64.length % 4 !== 0
    )
      throw new SettingsError("录音编码无效");
    file = new Blob([Buffer.from(input.audioBase64, "base64")], { type: input.mimeType });
    language = input.language ?? s.language;
  }
  if (!file.size || file.size > 25 * mib || !/^audio\/[\w.+-]+(?:;|$)/i.test(file.type))
    throw new SettingsError("录音格式或大小无效");
  const data = new FormData();
  data.append("file", file, "audio." + file.type.split(/[\/;]/)[1]);
  data.append("model", s.asrModel);
  const lang = validateVoicePatch({ language }).language!;
  if (lang !== "auto") data.append("language", lang);
  const result = JSON.parse((await bytes(await post(ctx, "asr", data), mib)).toString());
  if (typeof result?.text !== "string") throw Error("语音识别格式错误");
  return Response.json({ text: redactText(result.text, sensitive(ctx)) });
}
export async function proxyVoiceTts(req: Request, ctx: Context, test: boolean) {
  const start = Date.now(),
    s = ctx.settings;
  if (s.ttsProvider !== "openai") throw new SettingsError("未启用兼容朗读");
  const input = JSON.parse((await bytes(req, 65536)).toString());
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new SettingsError("请求无效");
  const { text = test ? "Videcy 语音测试" : "", voice = s.ttsCloudVoice, rate = s.ttsRate, style = s.ttsStyle } = input;
  if (typeof text !== "string" || !text.trim() || text.length > 4096) throw new SettingsError("朗读文本限 1–4096 字符");
  validateVoicePatch({ ttsCloudVoice: voice, ttsRate: rate, ttsStyle: style });
  const res = await post(
    ctx,
    "tts",
    JSON.stringify({
      input: redactText(text, sensitive(ctx)),
      model: s.ttsModel,
      voice,
      speed: rate,
      ...(style && { instructions: style }),
    }),
  );
  const contentType = res.headers.get("content-type")?.split(";")[0] ?? "";
  if (!/^audio\/[\w.+-]+$/i.test(contentType)) {
    await res.body?.cancel();
    throw Error("无效音频");
  }
  const audio = await bytes(res, 10 * mib);
  if (!audio.length || sensitive(ctx).some((v) => audio.includes(v) || contentType.includes(v)))
    throw Error("无效音频");
  return test
    ? Response.json({
        ok: true,
        latencyMs: Date.now() - start,
        contentType,
        bytes: audio.length,
        audioBase64: audio.toString("base64"),
      })
    : new Response(audio, {
        headers: { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
}
