import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
  normalizeImageAttachments,
} from "../core/context";
import type { ImageAttachment } from "../core/types";

export async function readImageFiles(files: Iterable<File>, existingCount: number) {
  const added: ImageAttachment[] = [];
  const errors: string[] = [];
  for (const file of files) {
    if (existingCount + added.length >= MAX_IMAGE_ATTACHMENTS_PER_MESSAGE) {
      errors.push("每条消息最多添加 4 张图片");
      break;
    }
    if (!ALLOWED_IMAGE_MIME_TYPES.some((type) => type === file.type)) {
      errors.push("仅支持 PNG、JPEG、WebP、GIF 图片");
      continue;
    }
    if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
      errors.push("单张图片不能超过 2 MiB");
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    }
    const result = normalizeImageAttachments([
      {
        id: crypto.randomUUID(),
        name: file.name,
        mimeType: file.type,
        dataUrl: "data:" + file.type + ";base64," + btoa(binary),
      },
    ]);
    if (!result.ok) errors.push(result.error);
    else added.push(...result.attachments!);
  }
  return { added, errors };
}

export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/^\s*(?:```|~~~).*$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: SpeechRecognitionResultList }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void;
  stop(): void;
}
export type SpeechRecognitionCtor = new () => Recognition;

export function getSpeechRecognitionCtor(win: Window | undefined = globalThis.window): SpeechRecognitionCtor | null {
  const w = win as
    | (Window & { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor })
    | undefined;
  return w?.SpeechRecognition ?? w?.webkitSpeechRecognition ?? null;
}

export function getSpeechSynthesisApi(win: Window | undefined = globalThis.window) {
  const Utterance = (win as typeof window | undefined)?.SpeechSynthesisUtterance;
  return win?.speechSynthesis && Utterance ? { synth: win.speechSynthesis, Utterance } : null;
}
