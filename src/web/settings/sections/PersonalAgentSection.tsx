import { useContext, useEffect, useState } from "react";
import type { AgentAbility, ChannelName, SessionRecord } from "../../../core/types";
import { channelNames } from "../../../core/settings-schema";
import {
  PreferenceContext,
  SettingGroup,
  SettingRow,
  SettingNumber,
  SettingSelect,
  SettingToggle,
  resource,
  useResource,
  type SectionProps,
} from "../controls";
const base = "ext/personal-agent/";
const abilities: Record<AgentAbility, string> = {
  web: "网络检索",
  files: "文件与数据",
  command: "命令与扩展工具",
  channelSend: "渠道发送",
  spend: "付费工具",
};
export default function PersonalAgentSection({ ask, submit }: SectionProps) {
  const {
    settings: { personalAgent: s, channels },
    change,
  } = useContext(PreferenceContext)!;
  const status = useResource<{ spent: number; blocked: boolean; bridge: boolean }>(base + "status");
  const queue = useResource<{ approvals: { id: string; toolName: string; summary: string; source: string }[] }>(
    base + "approvals",
  );
  const audit = useResource<{
    runs: {
      id: string;
      source: string;
      status: string;
      triggerLabel: string;
      costUsd?: number;
      summary: string;
      startedAt: number;
      error?: string;
    }[];
  }>(base + "runs");
  const sessions = useResource<{ sessions: SessionRecord[] }>("sessions");
  const [channel, select] = useState<ChannelName>("telegram"),
    [chatId, setChat] = useState(""),
    [auto, toggle] = useState(false);
  const refresh = () => {
    queue.reload();
    status.reload();
    audit.reload();
  };
  useEffect(() => {
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [queue.reload, status.reload, audit.reload]);
  const resolve = (id: string, approved: boolean) =>
    submit(async () => {
      await resource(base + "approvals/resolve", { method: "POST", body: JSON.stringify({ id, approved }) });
      refresh();
    });
  return (
    <>
      <SettingGroup title="个人代理">
        {status.error || queue.error || audit.error || sessions.error}
        <SettingToggle id="personalAgent.enabled" hint="启用后，定时任务也受后台权限和预算限制。" />
        <SettingNumber id="personalAgent.dailyBudgetUsd" min={0} max={100000} step="any" />
        <div className="setting-row">
          <progress max={s.dailyBudgetUsd || 1} value={status.data?.spent ?? 0} />
          <span>
            今日（UTC） ${status.data?.spent.toFixed(4)} / ${s.dailyBudgetUsd} {status.data?.blocked && "已暂停"}
          </span>
        </div>
        <SettingToggle id="personalAgent.reportToMainChat" />
        <SettingSelect id="personalAgent.mainSessionId">
          <option value="">最近的本地对话</option>
          {sessions.data?.sessions
            .filter((x) => !x.parentSessionId && !x.channelSource && !x.workerRole)
            .map((x) => (
              <option value={x.id} key={x.id}>
                {x.title}
              </option>
            ))}
        </SettingSelect>
      </SettingGroup>
      <SettingGroup title="待审批">
        <SettingRow id="personalAgent.permissions">
          <button className="btn" onClick={refresh}>
            刷新
          </button>
        </SettingRow>
        {queue.data?.approvals.length === 0 && <p className="settings-empty">没有待审批操作</p>}
        {queue.data?.approvals.map((a) => (
          <div className="setting-row settings-entry" key={a.id}>
            <div className="settings-row">
              <strong>
                {a.source} · <code>{a.toolName}</code>
              </strong>
              <button className="btn" onClick={() => resolve(a.id, true)}>
                同意继续
              </button>
              <button className="btn btn-danger" onClick={() => resolve(a.id, false)}>
                拒绝中止
              </button>
            </div>
            <pre>{a.summary}</pre>
          </div>
        ))}
        {(Object.keys(abilities) as AgentAbility[]).map((k) => (
          <label className="setting-row" key={k}>
            {abilities[k]}
            <select
              name={"permission-" + k}
              value={s.permissions[k]}
              onChange={(e) => {
                const mode = e.target.value;
                const save = () => change("personalAgent", { permissions: { ...s.permissions, [k]: mode } });
                if (mode === "allow") ask("允许后台直接执行" + abilities[k] + "？", save);
                else save();
              }}
            >
              <option value="ask">逐次询问</option>
              <option value="allow">允许</option>
              <option value="deny">拒绝</option>
            </select>
          </label>
        ))}
      </SettingGroup>
      <SettingGroup title="渠道路由">
        <SettingRow
          id="personalAgent.routes"
          hint="匹配的消息转为后台任务，结果仅汇报到本地。未匹配的消息仍由渠道桥处理。"
        >
          {!status.data?.bridge && "请先启用渠道桥"}
        </SettingRow>
        {s.routes.map((r, i) => (
          <div key={i} className="setting-row">
            {r.channel} · {r.chatId || "白名单内全部"} · {r.allowAutoStart ? "自动" : "审批"}
            <button
              className="btn"
              onClick={() => change("personalAgent", { routes: s.routes.filter((_, j) => i !== j) })}
            >
              移除
            </button>
          </div>
        ))}
        <label className="setting-row">
          来源
          <select value={channel} onChange={(e) => select(e.target.value as ChannelName)}>
            {channelNames.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          会话 ID
          <input value={chatId} onChange={(e) => setChat(e.target.value)} placeholder="留空匹配整个白名单" />
        </label>
        <label className="setting-row">
          自动启动
          <input type="checkbox" checked={auto} onChange={(e) => toggle(e.target.checked)} />
        </label>
        <button
          className="btn"
          disabled={
            !status.data?.bridge ||
            !channels[channel].enabled ||
            s.routes.some((r) => r.channel === channel && (!r.chatId || r.chatId === chatId.trim()))
          }
          onClick={() => {
            const add = () =>
              change("personalAgent", {
                routes: [...s.routes, { channel, chatId: chatId.trim(), allowAutoStart: auto }],
              });
            if (auto) ask("允许白名单消息自动启动后台任务？", add);
            else add();
          }}
        >
          添加路由
        </button>
      </SettingGroup>
      <SettingGroup title="后台运行审计">
        {audit.data && !audit.data.runs.length && <p className="settings-empty">暂无后台运行记录</p>}
        {audit.data?.runs.map((row) => (
          <details className="settings-details" key={row.id}>
            <summary>
              {new Date(row.startedAt).toLocaleString()} · {row.source} · {row.status}{" "}
              {row.costUsd !== undefined && "$" + row.costUsd.toFixed(4)}
            </summary>
            <p>{row.triggerLabel}</p>
            <pre className="settings-pre">{row.error || row.summary}</pre>
          </details>
        ))}
      </SettingGroup>
    </>
  );
}
