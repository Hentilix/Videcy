import { Icon } from "../icons";
import { t } from "../i18n";
import { authFetch } from "../PairingGate";
import {
  useReducer,
  useEffect,
  createContext,
  useContext,
  useState,
  type AriaAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { SETTINGS_DEFAULTS, SETTINGS_ITEM_REGISTRY } from "../../core/settings-schema";
import type { UiLanguage, PublicSettingsSnapshot, SettingsNamespace, SettingsResetRequest } from "../../core/types";

type FieldId = { [N in SettingsNamespace]: `${N}.${keyof PublicSettingsSnapshot[N] & string}` }[SettingsNamespace];
export const PreferenceContext = createContext<{
  settings: PublicSettingsSnapshot;
  change: (ns: SettingsNamespace, patch: object) => void;
  reset: (request: SettingsResetRequest) => void;
} | null>(null);

export function SettingGroup({ title, actions, children, ...attrs }: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="setting-group" {...attrs}>
      <div className="setting-group-head">
        <h3>{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

type RowProps = { id: FieldId; hint?: string };
function useField(id: FieldId) {
  const { settings, change, reset } = useContext(PreferenceContext)!;
  const [namespace, field] = id.split(".") as [SettingsNamespace, string];
  const value = Reflect.get(settings[namespace], field);
  return {
    field,
    value,
    changed: JSON.stringify(value)!==JSON.stringify(Reflect.get(SETTINGS_DEFAULTS[namespace], field)),
    label: SETTINGS_ITEM_REGISTRY.find((item) => item.id === id)!.label,
    save: (next: unknown) => change(namespace, { [field]: next }),
    reset: () => reset({ namespace, field }),
  };
}
export function SettingRow({ id, hint, children }: RowProps & { children: ReactNode }) {
  const { field, label, changed, reset } = useField(id);
  return (
    <div className="setting-row" data-setting={id}>
      <div>
        <label htmlFor={"setting-" + field}>{label}</label>
        {hint && <small>{hint}</small>}
      </div>
      {changed && (
        <button className="icon-btn" title={"恢复默认 · " + label} data-action="reset-setting" onClick={reset}>
          <Icon name="reload" />
        </button>
      )}
      {children}
    </div>
  );
}
export function SettingSelect({
  id,
  hint,
  options,
  children,
}: RowProps & { options?: Record<string, string>; children?: ReactNode }) {
  const { field, value, save } = useField(id);
  return (
    <SettingRow id={id} hint={hint}>
      <select id={"setting-" + field} name={field} value={value} onChange={(e) => save(e.target.value)}>
        {options &&
          Object.entries(options).map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
        {children}
      </select>
    </SettingRow>
  );
}
export function SettingToggle({ id, hint }: RowProps) {
  const { field, value, save } = useField(id);
  return (
    <SettingRow id={id} hint={hint}>
      <input
        id={"setting-" + field}
        type="checkbox"
        role="switch"
        name={field}
        checked={value}
        onChange={(e) => save(e.target.checked)}
      />
    </SettingRow>
  );
}
type TextProps = AriaAttributes & {
  className?: string;
  multiline?: boolean;
  placeholder?: string;
  disabled?: boolean;
  rows?: number;
  maxLength?: number;
};

// Keep intermediate text (e.g. "0.") local until the user commits the field.
function DraftInput({
  value,
  commit,
  multiline,
  rows = 3,
  list,
  ...props
}: TextProps & Pick<InputHTMLAttributes<HTMLInputElement>, "name" | "id" | "type" | "min" | "max" | "step" | "list"> & {
  value: string;
  commit: (text: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  function onBlur() {
    if (draft !== value) {
      setDraft(value);
      commit(draft.trim());
    }
  }
  if (multiline) {
    return (
      <textarea rows={rows} maxLength={1000} {...props}
        value={draft} onChange={e => setDraft(e.target.value)} onBlur={onBlur} />
    );
  }
  return (
    <input
      {...props}
      list={list}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
      }}
      onBlur={onBlur}
    />
  );
}
export function SettingNumber({ id, min, max, step }: RowProps & { min: number; max: number; step: number | string }) {
  const { field, value, save } = useField(id);
  return (
    <SettingRow id={id}>
      <DraftInput
        key={String(value)}
        type="number"
        min={min}
        max={max}
        step={step}
        placeholder="模型默认"
        id={"setting-" + field}
        name={field}
        value={String(value ?? "")}
        commit={(text) => save(text === "" ? null : Number(text))}
      />
    </SettingRow>
  );
}
export function SettingText({ id, hint, ...props }: RowProps & TextProps) {
  const { field, value, save } = useField(id);
  const initial = Array.isArray(value) ? value.join(", ") : value;
  return (
    <SettingRow id={id} hint={hint}>
      <DraftInput
        key={initial}
        name={field}
        id={"setting-" + field}
        value={initial}
        {...props}
        list={/Model$|fallbackModels/.test(id) ? "utility-models" : undefined}
        commit={(text) =>
          save(
            Array.isArray(value)
              ? text
                  .split(/[,，]/)
                  .map((v) => v.trim())
                  .filter(Boolean)
              : text,
          )
        }
      />
    </SettingRow>
  );
}
export function ModelInput() {
  const { field, value, save } = useField("chat.newChatModel");
  return (
    <DraftInput
      key={value}
      id={"setting-" + field}
      name={field}
      list="chat-models"
      value={value}
      placeholder="api:openai::gpt-4o"
      commit={save}
    />
  );
}
export function SendShortcutSelect() {
  return <SettingSelect id="chat.sendShortcut" options={{ enter: "Enter", "mod+enter": "⌘ / Ctrl + Enter" }} />;
}
export function InlineConfirm({
  message,
  lang = "zh-CN",
  label = t(lang, "confirmReset"),
  onConfirm,
  onCancel,
}: {
  message: string;
  lang?: UiLanguage;
  label?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="inline-confirm">
      <span>{message}</span>
      <button className="btn" data-action="cancel-reset" onClick={onCancel}>
        {t(lang, "cancel")}
      </button>
      <button className="btn btn-danger" data-action="confirm-reset" onClick={onConfirm}>
        {label}
      </button>
    </div>
  );
}

export async function resource<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await authFetch("/api/" + path, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
export function changedFields<T extends Record<string, string | boolean>>(draft: T, original: T): Partial<T> {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== original[key])) as Partial<T>;
}
export type Ask = (message: string, action: () => void) => void;

export type SectionProps = {
  path: string[];
  open: (...path: string[]) => void;
  ask: Ask;
  submit: import("./SettingsShell").Submit;
  sessionId?: string | null;
};
export function useResource<T>(url: string) {
  const [state, setState] = useState<{ url: string; data?: T; error?: string }>();
  const [revision, reload] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    let active = true;
    resource<T>(url).then(
      (data) => {
        if (active) setState({ url, data });
      },
      (err) => {
        if (active) setState({ url, error: String(err) });
      },
    );
    return () => {
      active = false;
    };
  }, [url, revision]);
  const current = state?.url === url ? state : undefined;
  return { data: current?.data, reload, error: current?.error };
}
