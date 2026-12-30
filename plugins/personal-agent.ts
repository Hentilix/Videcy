import type {
  AgentAbility,
  BackgroundRun,
  BackgroundGuardService,
  ChannelName,
  ChannelRouterService,
  RuntimeService,
  SecretsService,
  VidecyPlugin,
} from "../src/core/types";

function classifyTool(name: string): AgentAbility {
  if (/^web_(search|fetch)$/.test(name)) return "web";
  if (/^(channel_|email_send|telegram_send|discord_send|send_message)/.test(name)) return "channelSend";
  if (/^(image_generate|spend|purchase|pay_)/.test(name)) return "spend";
  if (name !== "workspace_run_command" && /^(workspace_|memory_|people_|file_)/.test(name)) return "files";
  return "command";
}
export default {
  name: "user:personal-agent",
  defaultDisabled: true,
  description: "个人代理 · 后台审批、预算与运行审计",
  setup(ctx) {
    const rt = ctx.getService<RuntimeService>("runtime")!,
      secrets = ctx.getService<SecretsService>("secrets")!;
    const db = rt.store.background,
      settings = () => rt.settings!.getPersonalAgent();
    const runs = new Map<string, { run: BackgroundRun; cost: number }>();
    const pending = new Map<string, (approved: boolean) => void>();
    const routeDecisions = new Map<(approved: boolean) => void, string>();
    const life = new AbortController();
    const enabled = () => !life.signal.aborted && secrets.isReady?.() !== false && settings().enabled;
    // The maximum configured budget in pico-USD exceeds Number.MAX_SAFE_INTEGER.
    const picos = (usd: number) => BigInt(usd.toFixed(12).replace(".", ""));
    const budgetPicos = () => picos(settings().dailyBudgetUsd);
    const checkBudget = () => db.todayPicos() < budgetPicos();
    const safe = (s: string) => rt.redact(s).slice(0, 500);
    const dollars = new Intl.NumberFormat("en-US", {
      useGrouping: false,
      minimumFractionDigits: 4,
      maximumFractionDigits: 12,
    });
    const report = (source: string, status: string, cost: number, detail: string) =>
      safe(`后台运行 · ${source} · ${status} · $${dollars.format(cost)}\n${detail}`);
    function ask(
      source: string,
      sessionId: string,
      kind: string,
      name: string,
      summary: string,
      signal: AbortSignal,
    ) {
      if (signal.aborted || !enabled()) return Promise.resolve(false);
      const id = db.createApproval(source, sessionId, kind, safe(name), safe(summary));
      return new Promise<boolean>((resolve) => {
        const reject = () => decide(false);
        function decide(approved: boolean) {
          if (!pending.has(id)) return;
          const ok = db.resolveApproval(id, approved);
          pending.delete(id);
          routeDecisions.delete(decide);
          signal.removeEventListener("abort", reject);
          rt.approvalUpdated({ id, status: approved && ok ? "approved" : "rejected" });
          resolve(ok && approved);
        }
        pending.set(id, decide);
        if (source === "channel-route") routeDecisions.set(decide, sessionId);
        signal.addEventListener("abort", reject, { once: true });
        rt.approvalUpdated({ id, status: "pending" });
      });
    }
    function enforce() {
      const policy = !enabled(),
        over = !checkBudget();
      if (policy) rt.revokeQueuedBackground("all");
      if (policy || over) {
        for (const { run } of runs.values()) run.block(over ? "blocked_budget" : "blocked_policy");
        for (const decide of pending.values()) decide(false);
      }
    }
    ctx.effect(() => {
      // Continuations live only in memory. Never replay stale actions after a restart.
      for (const a of db.listApprovals()) db.resolveApproval(a.id, false, "运行已结束");
      return () => {
        life.abort();
        enforce();
      };
    });
    function revokeRoutes(channel?: ChannelName) {
      const affected = (sessionId: string) =>
        !channel || rt.getSession(sessionId)?.channelSource?.startsWith(channel + ":");
      for (const [decide, sessionId] of routeDecisions) if (affected(sessionId)) decide(false);
      rt.revokeQueuedBackground("channel-route", channel);
      for (const { run } of runs.values())
        if (run.source === "channel-route" && affected(run.sessionId)) run.block("blocked_policy");
    }
    ctx.on("settings:updated", enforce);
    ctx.on("plugin:unloaded", (event) => {
      if (event.name === "user:channel-bridge") revokeRoutes();
    });
    const guard: BackgroundGuardService = {
      enabled,
      checkBudget,
      classifyTool,
      start(run, label) {
        db.recordRun(run.id, run.source, run.sessionId, safe(label));
        runs.set(run.id, { run, cost: 0 });
      },
      removed(item, source, status) {
        db.recordRemoved(item.id, source, item.sessionId, safe(item.prompt), item.enqueuedAt, status);
      },
      usage(id, cost) {
        const entry = runs.get(id);
        if (!Number.isFinite(cost) || cost < 0 || cost >= 1e21) {
          entry?.run.block("blocked_budget");
          return;
        }
        const result = db.charge(id, picos(cost), budgetPicos(), report);
        if (entry) entry.cost = result.cost;
        if (result.reportSession) rt.reportUpdated(result.reportSession);
        enforce();
      },
      async authorizeAction(run, name, summary) {
        if (!runs.has(run.id) || !enabled() || run.signal.aborted) return false;
        if (!checkBudget()) {
          run.block("blocked_budget");
          return false;
        }
        const type = classifyTool(name),
          mode = settings().permissions[type];
        if (mode === "deny") return false;
        if (mode === "ask" && !(await ask(run.source, run.sessionId, type, name, summary, run.signal)))
          return false;
        if (!checkBudget()) {
          run.block("blocked_budget");
          return false;
        }
        return runs.has(run.id) && enabled() && settings().permissions[type] !== "deny" && !run.signal.aborted;
      },
      finish(id, status, summary, error) {
        const entry = runs.get(id);
        if (!entry) return;
        runs.delete(id);
        db.updateRun(id, status, entry.cost, safe(summary), error && safe(error));
        const s = settings();
        const main = s.mainSessionId
          ? rt.getSession(s.mainSessionId)
          : rt
              .listSessions()
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .find(
                (row) =>
                  row.id !== entry.run.sessionId && !row.channelSource && !row.parentSessionId && !row.workerRole,
              );
        if (enabled() && s.reportToMainChat && main && !main.channelSource && main.id !== entry.run.sessionId) {
          const message = rt.store.appendMessage({
            role: "assistant",
            sessionId: main.id,
            content: report(entry.run.source, status, entry.cost, error || summary),
          });
          db.linkReport(id, message.id);
        }
      },
    };
    ctx.provideService("background-guard", guard);
    function bridge() {
      return ctx.kernel.getService<{ routeTest: (m: unknown) => Promise<unknown> }>("channel-bridge");
    }
    const router: ChannelRouterService = {
      revokeRoutes,
      matches: (channel, chatId) =>
        !!bridge() &&
        enabled() &&
        settings().routes.some((r) => r.channel === channel && (!r.chatId || r.chatId === chatId)),
      routeInbound(channel, chatId, input) {
        const route = settings().routes.find((r) => r.channel === channel && (!r.chatId || r.chatId === chatId));
        if (!route || !enabled() || !bridge()) throw Error("未启用渠道路由");
        const audit = (status: "error" | "blocked_policy", error?: string) => {
          const id = crypto.randomUUID();
          db.recordRun(id, "channel-route", input.sessionId, safe(input.prompt));
          db.updateRun(id, status, 0, "", error && safe(error));
        };
        const start = () => {
          if (!router.matches(channel, chatId) || !rt.settings!.getChannels()[channel].enabled)
            return audit("blocked_policy");
          try {
            const result = rt.submitTurn({
              ...input,
              background: true,
              backgroundSource: "channel-route",
              enqueue: true,
            });
            if (result.kind === "error") audit("error", result.error);
          } catch (error) {
            audit("error", String(error));
          }
        };
        if (route.allowAutoStart || !checkBudget()) start();
        else
          void ask("channel-route", input.sessionId, "route", channel, input.prompt, life.signal)
            .then((approved) => {
              if (approved) start();
              else if (!life.signal.aborted) audit("blocked_policy");
            })
            .catch((error) => console.error("渠道路由失败", safe(String(error))));
      },
    };
    ctx.provideService("personal-agent-router", router);
    ctx.registerRoute({
      method: "GET",
      path: "/status",
      handler: () =>
        Response.json({
          enabled: enabled(),
          spent: db.sumTodayCostUsd(),
          blocked: !checkBudget(),
          bridge: !!bridge(),
        }),
    });
    ctx.registerRoute({
      method: "GET",
      path: "/approvals",
      handler: () => Response.json(rt.redactData({ approvals: db.listApprovals() })),
    });
    ctx.registerRoute({
      method: "POST",
      path: "/approvals/resolve",
      async handler({ req }) {
        const body = (await req.json()) as { id: string; approved: boolean };
        const decide = pending.get(body?.id);
        if (!decide || typeof body.approved !== "boolean")
          return Response.json({ error: "无有效待审批操作" }, { status: 409 });
        decide(body.approved);
        return Response.json({ ok: true });
      },
    });
    ctx.registerRoute({
      method: "POST",
      path: "/route-test",
      async handler({ req }) {
        const result = await bridge()?.routeTest(await req.json());
        return result
          ? Response.json(result)
          : Response.json({ error: "未启用或未匹配白名单路由" }, { status: 403 });
      },
    });
    ctx.registerRoute({
      method: "GET",
      path: "/runs",
      handler() {
        const hooks = db.hookLogs().map((h) => ({
          id: h.id,
          source: "hook",
          sessionId: h.sessionId,
          status: h.status,
          startedAt: h.createdAt,
          triggerLabel: h.hookName,
          summary: h.event,
        }));
        const workers = rt
          .listSessions()
          .filter((s) => s.parentSessionId || s.workerRole)
          .map((s) => {
            const latest = rt.store.listMessages(s.id, 1)[0];
            const reason = latest?.meta?.finishReason;
            const status = rt.isRunning(s.id)
              ? "running"
              : typeof reason === "string" &&
                  ["aborted", "error", "blocked_budget", "blocked_policy", "time_limit", "cost_limit"].includes(
                    reason,
                  )
                ? reason
                : latest?.meta?.error
                  ? "error"
                  : latest?.role === "assistant"
                    ? "completed"
                    : "pending";
            return {
              id: s.id,
              source: "worker",
              sessionId: s.id,
              status,
              startedAt: s.updatedAt,
              triggerLabel: s.workerRole ?? s.title,
              summary: latest?.content.slice(0, 500),
              costUsd: latest?.meta?.usage?.costUsd,
            };
          });
        return Response.json(
          rt.redactData({
            runs: [...db.listRuns(), ...hooks, ...workers].sort((a, b) => b.startedAt - a.startedAt).slice(0, 200),
          }),
        );
      },
    });
  },
} satisfies VidecyPlugin;
