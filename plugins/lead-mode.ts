import type { LeadService, SlashCommand, SpawnWorkerInput, VidecyPlugin } from "../src/core/types";

const plugin: VidecyPlugin = {
  name: "lead-mode",
  description: "创建、追踪与调度当前会话的 Worker",
  setup(ctx) {
    function service() {
      const lead = ctx.kernel.getService<LeadService>("lead");
      if (!lead) throw new Error("Lead service unavailable");
      return lead;
    }

    const string = { type: "string" };
    const boolean = { type: "boolean" };
    function register(
      name: string,
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      invoke: (lead: LeadService, id: string, args: Record<string, unknown>) => unknown,
    ) {
      ctx.registerTool({
        name,
        description,
        parameters: { type: "object", properties, required, additionalProperties: false },
        execute(args, { sessionId }) {
          if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)))
            return { output: "无效的工具参数", isError: true };
          try {
            return JSON.stringify(invoke(service(), sessionId, args));
          } catch (error) {
            if (!(error instanceof Error && error.name === "OrchestrationError")) throw error;
            return { output: error.message, isError: true };
          }
        },
      });
    }
    register(
      "lead_spawn",
      "派发任务给新 Worker，isolated 可隔离长期记忆",
      {
        prompt: string,
        role: string,
        title: string,
        isolated: boolean,
        backendId: string,
        model: string,
        presetId: string,
      },
      ["prompt"],
      (lead, id, args) => lead.spawnWorker(id, args as unknown as SpawnWorkerInput),
    );
    register("lead_status", "列出当前会话的 Worker 状态", {}, [], (lead, id) => lead.listWorkers(id));
    register(
      "lead_send",
      "向 Worker 追加任务，steer 可抢占当前任务",
      { workerId: string, prompt: string, steer: boolean },
      ["workerId", "prompt"],
      (lead, id, { workerId, prompt, steer }) =>
        lead.sendToWorker(id, workerId as string, { prompt: prompt as string, steer: steer as boolean | undefined }),
    );
    register(
      "lead_read",
      "读取 Worker 最近消息",
      { workerId: string, limit: { type: "integer", minimum: 1, maximum: 100 } },
      ["workerId"],
      (lead, id, { workerId, limit }) =>
        lead.readWorker(id, workerId as string, { limit: limit as number | undefined }),
    );

    const usage = "/lead [--role <角色>] [--isolated] [--backend <id>] <任务> | status";
    const command: SlashCommand = {
      name: "lead",
      description: usage,
      run(args, { sessionId }) {
        let prompt = args.trim();
        if (prompt.toLowerCase() === "status") {
          const { workers, maxWorkers } = service().listWorkers(sessionId);
          return [
            `Workers ${workers.length} · maxWorkers ${maxWorkers}`,
            ...workers.map(w => `- ${w.session.id} · ${w.status} · 排队 ${w.queueLength}`),
          ].join("\n");
        }
        const options: Partial<SpawnWorkerInput> = {};
        while (prompt.startsWith("--")) {
          const match = /^--(isolated|role|backend)(?=\s|$)/.exec(prompt);
          if (!match) return "用法：" + usage;
          prompt = prompt.slice(match[0].length).trimStart();
          if (match[1] === "isolated") options.isolated = true;
          else {
            const value = prompt.split(/\s+/, 1)[0];
            if (!value || value.startsWith("--")) return "用法：" + usage;
            if (match[1] === "role") options.role = value;
            else options.backendId = value;
            prompt = prompt.slice(value.length).trimStart();
          }
        }
        if (!prompt) return "用法：" + usage;
        const { worker, run } = service().spawnWorker(sessionId, { ...options, prompt });
        return `Worker ${worker.id} · ${run.kind}`;
      },
    };
    ctx.registerCommand(command);
    ctx.onBeforeRun(async (turn) => {
      const { prompt, sessionId, cwd } = turn.request;
      const match = /^\/lead(?:\s+([\s\S]*))?$/i.exec(prompt.trim());
      if (!match) return;
      try {
        turn.shortCircuitResponse = await command.run(match[1] ?? "", { sessionId, cwd, kernel: ctx.kernel });
      } catch (error) {
        turn.shortCircuitResponse =
          error instanceof Error && error.name === "OrchestrationError" ? error.message : "Lead Mode 执行失败";
      }
    }, 9);
  },
};
export default plugin;
