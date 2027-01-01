import { useState } from "react";
import type { ScheduledJob } from "../../../../plugins/scheduler";
import { resource, useResource, SettingGroup, type SectionProps } from "../controls";
const base = "ext/scheduler/";
const modes = { interval: "间隔", daily: "每天", weekdays: "工作日", once: "一次", cron: "Cron" };
export function SchedulerSection({
  path,
  open,
  ask,
  submit,
  sessionId,
  jump,
}: SectionProps & { jump: (id: string) => void }) {
  const { data, reload, error } = useResource<{ jobs: ScheduledJob[] }>(base + "jobs");
  const [job, set] = useState<Partial<ScheduledJob>>({});
  function write(action: string, body: object, method = "POST") {
    submit(async () => {
      await resource(base + action, { method, body: JSON.stringify(body) });
      reload();
      open();
    });
  }
  if (path.length) {
    const mode = job.scheduleMode ?? "interval";
    return (
      <SettingGroup title="调度配置">
        {(["name", "sessionId", "prompt", "backendId", "model", "presetId"] as const).map((k, i) => (
          <label key={k} className="setting-row">
            {["名称", "来源会话 ID", "任务内容", "后端", "模型", "专家 ID"][i]}
            <textarea
              rows={k === "prompt" ? 5 : 1}
              value={job[k] ?? ""}
              onChange={(e) => set({ ...job, [k]: e.target.value })}
            />
          </label>
        ))}
        <label className="setting-row">
          调度模式
          <select
            value={mode}
            onChange={(e) =>
              set({
                ...job,
                scheduleMode: e.target.value as ScheduledJob["scheduleMode"],
                intervalSeconds: undefined,
                cron: undefined,
                runAt: undefined,
              })
            }
          >
            {Object.entries(modes).map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          {mode === "interval" ? "间隔秒数" : mode === "cron" ? "五段表达式" : "执行时间"}
          {mode === "interval" ? (
            <input
              type="number"
              value={job.intervalSeconds ?? ""}
              onChange={(e) => set({ ...job, intervalSeconds: e.target.valueAsNumber })}
            />
          ) : mode === "cron" ? (
            <input className="settings-mono" value={job.cron ?? ""} onChange={(e) => set({ ...job, cron: e.target.value })} />
          ) : (
            <input
              type={mode === "once" ? "datetime-local" : "time"}
              value={
                typeof job.runAt === "number"
                  ? new Date(job.runAt - new Date(job.runAt).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
                  : (job.runAt ?? "")
              }
              onChange={(e) => set({ ...job, runAt: e.target.value })}
            />
          )}
        </label>
        <label className="setting-row">
          会话策略
          <select
            value={job.sessionStrategy ?? "fixed"}
            onChange={(e) => set({ ...job, sessionStrategy: e.target.value as ScheduledJob["sessionStrategy"] })}
          >
            <option value="fixed">固定</option>
            <option value="new">每次新建</option>
          </select>
        </label>
        <label className="setting-row">
          推理强度
          <select
            value={job.reasoningEffort ?? ""}
            onChange={(e) =>
              set({ ...job, reasoningEffort: (e.target.value || undefined) as ScheduledJob["reasoningEffort"] })
            }
          >
            <option value="">继承</option>
            {["low", "medium", "high"].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          MCP 白名单 · * 表示全部，空白禁用
          <input
            value={job.mcpServers?.join(",") ?? "*"}
            onChange={(e) =>
              set({ ...job, mcpServers: e.target.value === "*" ? undefined : e.target.value.split(",") })
            }
          />
        </label>
        <button
          className="btn"
          onClick={() =>
            write(
              "jobs",
              {
                ...job,
                scheduleMode: mode,
                reasoningEffort: job.reasoningEffort ?? null,
                mcpServers: job.mcpServers?.map((v) => v.trim()).filter(Boolean) ?? null,
              },
              job.id ? "PUT" : "POST",
            )
          }
        >
          保存任务
        </button>
        {job.history?.map((r, i) => (
          <p key={i}>
            {new Date(r.at).toLocaleString()} · {r.status} {r.error}
          </p>
        ))}
      </SettingGroup>
    );
  }
  return (
    <SettingGroup title="定时任务">
      {error}
      <div className="settings-row">
        <button
          className="btn"
          onClick={() => {
            set({ sessionId: sessionId ?? "", intervalSeconds: 3600 });
            open("新建任务");
          }}
        >
          新建任务
        </button>
        <button className="btn" onClick={reload}>
          刷新
        </button>
      </div>
      {data && !data.jobs.length && <p className="settings-empty">暂无定时任务</p>}
      {data?.jobs.map((j) => (
        <div className="setting-row" key={j.id}>
          <button
            className="btn btn-ghost row-title-btn"
            onClick={() => {
              set(j);
              open(j.name);
            }}
          >
            {j.name}
          </button>
          <small>
            {j.lastError ?? j.lastRunStatus} · {j.runCount} 次 {j.nextRunAt && new Date(j.nextRunAt).toLocaleString()}
          </small>
          <button className="btn" onClick={() => write("toggle", { id: j.id, enabled: !j.enabled })}>
            {j.enabled ? "暂停" : "启用"}
          </button>
          <button className="btn" onClick={() => write("trigger", { id: j.id })}>
            立即运行
          </button>
          <button className="btn" onClick={() => jump(j.lastSessionId ?? j.sessionId)}>
            对话
          </button>
          <button className="btn" onClick={() => ask("删除任务？", () => write("delete", { id: j.id }))}>
            删除
          </button>
        </div>
      ))}
    </SettingGroup>
  );
}
