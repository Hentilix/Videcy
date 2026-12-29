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
  return (
    <>
      <SettingGroup title="新对话">
        <SettingRow id="chat.newChatModel" hint="留空跟随默认后端，lastUsed 沿用上次。可指定 后端::模型。">
          <ModelInput />
          <datalist id="chat-models">
            <option value="lastUsed">沿用上次</option>
            {backends.map((b) => (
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
        <SettingToggle id="chat.showTokenUsage" />
        <SettingToggle id="chat.autoCollapseReasoning" />
        <SettingSelect id="chat.followUpBehavior" options={{ queue: "加入队列", steer: "立即插队" }} />
        <SendShortcutSelect />
      </SettingGroup>
    </>
  );
}
