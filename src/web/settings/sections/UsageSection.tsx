import { useEffect, useState } from "react";
import type { DetailedUsageStats, ProviderStatusView } from "../../../core/types";
import { resource, SettingGroup } from "../controls";

export function UsageSection({
  providers,
  open,
}: {
  providers: ProviderStatusView[];
  open: (id: string, model: string) => void;
}) {
  const [range, setRange] = useState("30d"),
    [model, setModel] = useState("");
  const [data, setData] = useState<DetailedUsageStats>(),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    resource<DetailedUsageStats>("stats?" + new URLSearchParams({ range, model })).then(
      (d) => {
        if (active) setData(d);
      },
      (e) => {
        if (active) setError(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [range, model]);
  const totals = data?.totals,
    days = data?.daily ?? [];
  const end = Math.floor(Date.now() / 86400000),
    start = days.length ? Date.parse(days[0].date) / 86400000 : end;
  const offset = (date: string) => Date.parse(date) / 86400000 - start;
  const columns = Math.max(1, Math.ceil((end - start + 1) / 7));
  const maxReplies = Math.max(1, ...days.map((d) => d.replies)),
    maxCost = Math.max(0.0000001, ...days.map((d) => d.costUsd));
  const usd = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
  return (
    <div className="usage-panel">
      <div className="settings-toolbar">
        <select name="range" aria-label="时间范围" value={range} onChange={(e) => setRange(e.target.value)}>
          {Object.entries({
            today: "今天",
            "7d": "近 7 天",
            "30d": "近 30 天",
            week: "本周",
            month: "本月",
            year: "今年",
            all: "全部",
          }).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select name="modelFilter" aria-label="筛选模型" value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">全部模型</option>
          {[...new Set([...(data?.availableModels ?? []), model])].filter(Boolean).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <div role="alert">{error}</div>
      ) : (
        data &&
        totals && (
          <>
            <div className="usage-summary">
              {Object.entries({
                回复: totals.replies,
                "输入 Token": totals.inputTokens,
                "输出 Token": totals.outputTokens,
                缓存命中: (100 * data.cacheHitRate).toFixed(1) + "%",
                费用: usd(totals.costUsd),
              }).map(([k, v]) => (
                <div key={k}>
                  <small>{k}</small>
                  <strong>{v.toLocaleString()}</strong>
                </div>
              ))}
            </div>
            <div className="usage-charts">
              <SettingGroup title="每日回复 · UTC">
                <svg aria-label="日活热力图" viewBox={"0 0 " + Math.max(columns * 12, 84) + " 84"}>
                  {days.map((d) => (
                    <rect
                      key={d.date}
                      x={12 * Math.floor(offset(d.date) / 7)}
                      y={12 * (offset(d.date) % 7)}
                      width="10"
                      height="10"
                      rx="2"
                      opacity={0.15 + (0.85 * d.replies) / maxReplies}
                    >
                      <title>{d.date + " · " + d.replies}</title>
                    </rect>
                  ))}
                </svg>
              </SettingGroup>
              <SettingGroup title="每日费用 · USD">
                <svg aria-label="费用趋势" viewBox="0 0 240 84">
                  {days.map((d) => {
                    const w = 240 / (end - start + 1),
                      h = (d.costUsd / maxCost) * 82;
                    return (
                      <rect key={d.date} x={offset(d.date) * w} y={84 - h} width={Math.min(w * 0.85, 22)} height={h}>
                        <title>{d.date + " · " + usd(d.costUsd)}</title>
                      </rect>
                    );
                  })}
                </svg>
              </SettingGroup>
            </div>
            {!days.length && <p className="settings-empty">该范围内没有回复</p>}
            {data.unpricedModels.length > 0 && (
              <SettingGroup title="未定价">
                {data.unpricedModels.map((m) => (
                  <div key={m.backendId + m.model} className="setting-row">
                    <code className="settings-mono">
                      {m.backendId} · {m.model}
                    </code>
                    {providers.some((p) => p.id === m.backendId) && (
                      <button className="btn" data-action="price-model" onClick={() => open(m.backendId, m.model)}>
                        设置单价
                      </button>
                    )}
                  </div>
                ))}
              </SettingGroup>
            )}
            {[data.byBackend, data.byModel].map((list, i) => (
              <SettingGroup key={i} title={i ? "按模型" : "按提供商"}>
                <table>
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>回复</th>
                      <th>输入</th>
                      <th>输出</th>
                      <th>费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((m) => (
                      <tr key={m.backendId + ("model" in m ? m.model : "")}>
                        <td>
                          {m.backendId} {"model" in m ? String(m.model) : ""}
                        </td>
                        <td>{m.replies}</td>
                        <td>{m.inputTokens}</td>
                        <td>{m.outputTokens}</td>
                        <td>{usd(m.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </SettingGroup>
            ))}
          </>
        )
      )}
    </div>
  );
}
