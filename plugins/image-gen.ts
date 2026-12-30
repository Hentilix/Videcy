import type { ImageEndpoint, RuntimeService, SecretsService, VidecyPlugin } from "../src/core/types";

const official: ImageEndpoint[] = [
  {
    id: "gpt-image-1",
    protocol: "openai",
    model: "gpt-image-1",
    baseUrl: "https://api.openai.com/v1",
    apiKeySecret: "OPENAI_API_KEY",
    allowLocalEndpoint: false,
  },
  {
    id: "gemini-2.5-flash-image",
    protocol: "gemini",
    model: "gemini-2.5-flash-image",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKeySecret: "GEMINI_API_KEY",
    allowLocalEndpoint: false,
  },
];
const ratios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5", "21:9"];
export function imageRequest(endpoint: ImageEndpoint, ratio: string, prompt: string) {
  const [w, h] = ratio.split(":").map(Number);
  const gpt = endpoint.model.startsWith("gpt-image-");
  const size = w === h ? "1024x1024" : w > h ? (gpt ? "1536x1024" : "1792x1024") : gpt ? "1024x1536" : "1024x1792";
  return endpoint.protocol === "gemini"
    ? {
        path: "/models/" + encodeURIComponent(endpoint.model) + ":generateContent",
        body: {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: ratio } },
        },
      }
    : {
        path: "/images/generations",
        body: { model: endpoint.model, prompt, size, ...(!gpt && { response_format: "b64_json" }) },
      };
}

export default {
  name: "user:image-gen",
  description: "使用 OpenAI 或 Gemini 生成图像",
  defaultDisabled: true,
  setup(ctx) {
    const runtime = ctx.getService<RuntimeService>("runtime")!;
    const secrets = ctx.getService<SecretsService>("secrets")!;
    const models = () => [...official, ...runtime.settings!.getImageGen().customEndpoints];
    const results = new Map<string, string>();
    async function generate(args: Record<string, unknown>, signal: AbortSignal) {
      const settings = runtime.settings!.getImageGen();
      const endpoint = models().find((m) => m.id === (args?.model ?? settings.defaultModel));
      if (!endpoint) throw Error("请选择生图模型");
      const ratio = String(args.aspectRatio ?? settings.aspectRatio);
      if (
        !ratios.includes(ratio) ||
        typeof args.prompt !== "string" ||
        !args.prompt.trim() ||
        args.prompt.length > 8000
      )
        throw Error("提示词或画幅无效");
      const { path, body } = imageRequest(endpoint, ratio, runtime.redact(args.prompt));
      const url = endpoint.baseUrl.replace(/\/+$/, "") + path;
      if (runtime.redact(url) !== url) throw Error("地址包含密钥");
      const target = await runtime.validateOutboundEndpointUrl(url, {
        ownPort: runtime.ownPort,
        allowLocalEndpoint: endpoint.allowLocalEndpoint,
        preferIpv4: runtime.settings!.getNetwork().preferIpv4,
      });
      if (!target.ok) throw Error("生图地址被阻止");
      const key = endpoint.apiKeySecret ? secrets.resolveEnv([endpoint.apiKeySecret])[endpoint.apiKeySecret] : "";
      const auth: Record<string, string> = {};
      if (key) {
        if (endpoint.protocol === "openai") auth.Authorization = "Bearer " + key;
        else auth["x-goog-api-key"] = key;
      }
      const res = await runtime.guardedFetch(
        target.url,
        {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json", ...auth },
          body: JSON.stringify(body),
        },
        { ip: target.resolvedIps[0], providerHeaders: auth },
      );
      if (!res.ok) throw Error("生图失败 HTTP " + res.status);
      const data = (await res.json()) as {
        data?: { b64_json?: string }[];
        candidates?: { content?: { parts?: { inlineData?: { data: string; mimeType: string } }[] } }[];
      };
      const inline = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData;
      const bytes = endpoint.protocol === "gemini" ? inline?.data : data.data?.[0]?.b64_json;
      const mime = inline?.mimeType ?? "image/png";
      if (
        typeof bytes !== "string" ||
        !bytes ||
        bytes.length > 24000000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(bytes) ||
        !/^image\/(png|jpeg|webp)$/.test(mime) ||
        runtime.redact(bytes) !== bytes ||
        (key && bytes.includes(key))
      )
        throw Error("生图响应无效");
      return "data:" + mime + ";base64," + bytes;
    }
    ctx.registerRoute({
      method: "GET",
      path: "/models",
      handler: () =>
        Response.json({
          models: models().map(({ id, model, protocol, apiKeySecret }) => ({
            id: runtime.redact(id),
            model: runtime.redact(model),
            protocol,
            apiKeySecret: runtime.redact(apiKeySecret),
          })),
          ratios,
        }),
    });
    for (const path of ["/generate", "/test"])
      ctx.registerRoute({
        method: "POST",
        path,
        async handler({ req }) {
          try {
            const args = (await req.json()) as Record<string, unknown>;
            return Response.json({ image: await generate(args, req.signal) });
          } catch (error) {
            return Response.json(
              { error: error instanceof SyntaxError ? "无效的 JSON" : runtime.redact(String(error)) },
              { status: 400 },
            );
          }
        },
      });
    // Tool output is capped. Keep only the most recent images for local retrieval.
    ctx.registerRoute({
      method: "GET",
      path: "/result",
      handler({ url }) {
        const image = results.get(url.searchParams.get("id") ?? "");
        if (!image) return new Response(null, { status: 404 });
        const [header, data] = image.split(",");
        return new Response(Buffer.from(data, "base64"), {
          headers: {
            "Content-Type": header.slice(5, -7),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    });
    ctx.registerTool({
      name: "image_generate",
      description: "生成图像，返回本机图像链接",
      parameters: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string" },
          aspectRatio: { type: "string", enum: ratios },
          model: { type: "string" },
        },
      },
      async execute(args, { signal }) {
        const image = await generate(args, signal);
        const id = crypto.randomUUID();
        if (results.size >= 5) results.delete(results.keys().next().value!);
        results.set(id, image);
        return JSON.stringify({ url: "/api/ext/image-gen/result?id=" + id });
      },
    });
  },
} satisfies VidecyPlugin;
