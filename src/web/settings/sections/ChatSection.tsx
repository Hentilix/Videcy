import {useContext} from "react";
import {PreferenceContext} from "../controls";
import {playSound} from "../../sound";
import type { SettingsModalProps } from "../../SettingsModal";
import {
  ModelInput,
  SettingText,
  SettingGroup,
  SettingNumber,
  SettingRow,
  SettingSelect,
  SettingToggle,
  SendShortcutSelect,
} from "../controls";

export function ChatSection({ backends }: Pick<SettingsModalProps, "backends">) {
  const {settings:{chat},change}=useContext(PreferenceContext)!;
  return (
    <>
      <SettingGroup title="新对话">
        <SettingRow id="chat.newChatModel" hint="留空跟随默认后端，lastUsed 沿用上次。可指定 后端::模型。">
          <ModelInput />
          <datalist id="chat-models">
            <option value="lastUsed">沿用上次</option>
            {backends.filter(b => !b.id.startsWith("ssh:")).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </datalist>
        </SettingRow>
        <SettingSelect
          id="chat.defaultReasoningEffort"
          options={{ default: "模型默认", lastUsed: "沿用上次", low: "低", medium: "中", high: "高" }}
        />
        <SettingToggle id="chat.isolatedByDefault" />
        <SettingToggle id="chat.showSuggestionsOnEmpty" />
      </SettingGroup>
      <SettingGroup title="回复参数 · OpenAI 兼容接口">
        <SettingNumber id="chat.temperature" min={0} max={2} step="any" />
        <SettingNumber id="chat.maxTokens" min={1} max={1000000} step={1} />
        <SettingToggle id="chat.streamResponse" />
      </SettingGroup>
      <SettingGroup title="故障切换与工具">
        <SettingText id="chat.fallbackModels" hint="依次尝试，最多五个，用逗号分隔" />
        <SettingSelect id="chat.defaultToolSelection" options={{ all: "全部", auto: "自动选择", none: "关闭" }} />
        <SettingNumber id="chat.autoSelectWaitSeconds" min={1} max={30} step={1} />
      </SettingGroup>
      <SettingGroup title="技能">
        <SettingSelect
          id="chat.defaultSkillSelection"
          options={{ explicit: "仅显式引用", auto: "自动", all: "全部", none: "关闭" }}
        />
        <SettingToggle id="chat.listUnpickedSkills" hint="自动模式中列出未选技能" />
        <SettingText id="chat.skillModel" hint="留空使用工具模型或关键词" />
      </SettingGroup>
      <SettingGroup title="上下文">
        <SettingToggle id="chat.autoCompactEnabled" />
        <SettingNumber id="chat.autoCompactThreshold" min={60} max={95} step={1} />
        <SettingNumber id="chat.autoCompactKeepRecent" min={2} max={20} step={1} />
        <SettingText id="chat.autoCompactSummaryModel" hint="留空使用工具模型，未配置则本地摘要" />
      </SettingGroup>
      <SettingGroup title="ACP 会话">
        <SettingNumber id="chat.acpIdleTimeoutMinutes" min={1} max={1440} step={1} />
        <SettingNumber id="chat.acpMaxIdleSessions" min={1} max={32} step={1} />
        <SettingToggle id="chat.codexEphemeralChats" />
        <SettingToggle id="chat.codexEphemeralScheduled" />
      </SettingGroup>
      <SettingGroup title="显示与交互">
        <SettingToggle id="chat.enableMarkdown" />
        <SettingToggle id="chat.infographicEnabled" />
        <SettingToggle id="chat.showTokenUsage" />
        <SettingToggle id="chat.autoCollapseReasoning" />
        <SettingSelect id="chat.followUpBehavior" options={{ queue: "加入队列", steer: "立即插队" }} />
        <SendShortcutSelect />
        <SettingToggle id="chat.singleDollarMath" />
        <SettingToggle id="chat.quickReplySuggestions" />
        <SettingRow id="chat.selectionActions" hint="{{selection}} 代表选区，{{targetLanguage}} 代表翻译目标">
          <button
            className="btn"
            disabled={chat.selectionActions.length >= 12}
            onClick={() =>
              change("chat", {
                selectionActions: [
                  ...chat.selectionActions,
                  { id: crypto.randomUUID().slice(0, 12), label: "新动作", prompt: "{{selection}}" },
                ],
              })
            }
          >
            添加动作
          </button>
        </SettingRow>
        {chat.selectionActions.map((a, i) => (
          <div key={a.id + a.label + a.prompt} className="setting-row">
            {(["label", "prompt"] as const).map((k) => (
              <input
                key={k}
                aria-label={k}
                defaultValue={a[k]}
                maxLength={k === "label" ? 32 : 2000}
                onBlur={(e) => {
                  const value = e.target.value.trim();
                  if (value !== a[k])
                    change("chat", {
                      selectionActions: chat.selectionActions.map((x) => (x === a ? { ...a, [k]: value } : x)),
                    });
                }}
              />
            ))}
            <button
              className="btn"
              onClick={() => change("chat", { selectionActions: chat.selectionActions.filter((_, j) => j !== i) })}
            >
              移除
            </button>
          </div>
        ))}
      </SettingGroup>
      <SettingGroup title="限制与工具 · 0 表示关闭限制">
        <SettingNumber id="chat.maxTurnMinutes" min={0} max={1440} step={1} />
        <SettingNumber id="chat.maxTurnCostUsd" min={0} max={1000} step="any" />
        <SettingNumber id="chat.imageOffloadAt" min={0} max={50} step={1} />
        <SettingNumber id="chat.historyRetentionDays" min={0} max={3650} step={1}/>
        <small>0 表示永久保留。启用后自动清理超期归档，保留置顶、收藏和运行中的会话。</small>
        <SettingNumber id="chat.autoArchiveInactiveDays" min={0} max={3650} step={1} />
        <SettingToggle id="tools.hashlineEdit" hint="实验性 · 编辑前校验行号和哈希" />
      </SettingGroup>
      <SettingGroup title="流式音效">
        <SettingToggle id="chat.soundEffectsEnabled" />
        <SettingSelect
          id="chat.soundPreset"
          options={{ classic: "经典", ethereal: "空灵", digital: "数字", retro: "复古", off: "关闭" }}
        />
        <SettingNumber id="chat.soundVolume" min={0} max={1} step={0.05} />
        <button
          className="btn"
          disabled={chat.soundPreset === "off" || typeof AudioContext === "undefined"}
          onClick={() => playSound(true, chat.soundPreset, chat.soundVolume)}
        >
          试听
        </button>
      </SettingGroup>
    </>
  );
}
