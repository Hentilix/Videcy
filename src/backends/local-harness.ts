import { contextHistory, formatAttachmentsSummary } from "../core/context";
import type { AgentBackend, RunRequest, UnifiedEvent } from "../core/types";

/**
 * Zero-cost local harness backend for offline testing, plugin hook verification,
 * and demonstrating the unified streaming event contract without consuming tokens.
 */
export function createLocalHarnessBackend(): AgentBackend {
  return {
    id: "local:harness",
    name: "Local Harness (Zero-Token)",
    kind: "local",
    description:
      "Built-in zero-token diagnostic backend for verifying plugin hooks, hot-reload, and cross-backend session handoff.",
    defaultModel: "videcy-local-v0",
    available() {
      return true;
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      emit({ type: "status", message: "Running local diagnostic harness..." });

      const lines = [
        `**[Videcy Local Harness]** 已收到请求，未消耗外部 Token。\n\n`,
        `- **Workspace**: \`${req.cwd}\`\n`,
        `- **History turns**: ${contextHistory(req.backendId, req.history).length}\n`,
        `- **System prompt length**: ${req.systemPrompt.length} chars\n`,
        ...(req.reasoningEffort ? [`- **Reasoning effort**: ${req.reasoningEffort}\n`] : []),
        ...(req.attachments?.length ? [`- **Attachments**: ${formatAttachmentsSummary(req.attachments)}\n`] : []),
        `- **Your prompt**: ${req.prompt}\n\n`,
        `> 提示：你可以在输入框下方切换已检测到的官方 CLI（如 \`cli:codex\` / \`cli:agy\`）或配置 API Key 使用 \`api:deepseek\` / \`api:openai\`，且当前会话历史会自动无缝接力。也可以输入 \`/help\` 测试热重载插件命令。`,
      ];

      for (const chunk of lines) {
        if (req.signal.aborted) {
          emit({ type: "done", finishReason: "aborted" });
          return;
        }
        emit({ type: "text_delta", text: chunk });
        await Bun.sleep(15);
      }

      emit({ type: "done", finishReason: "stop" });
    },
  };
}
