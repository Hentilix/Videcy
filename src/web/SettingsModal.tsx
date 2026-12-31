import type { PublicSettingsSnapshot, RemoteHostRecord, SettingsNamespace, SettingsResetRequest } from "../core/types";
import { createLazy, LazyPanelBoundary } from "./LazyPanel";

const LazySettingsShell = createLazy(async () => ({ default: (await import("./settings/SettingsShell")).SettingsShell }));

export interface SettingsModalProps {
  onRemoteHostsChanged?: (saved?: RemoteHostRecord, deletedId?: string) => void;
  plugins: import("../core/types").PluginStatus[];
  refreshPlugins:()=>Promise<void>;
  initialTab?:import("../core/settings-schema").SettingsTab;
  refreshGroups:()=>void;
  activeSessionId?: string | null;
  activeWorkspace?: string;
  resourceVersions: { memories: number; hooks: number };
  onResourceWrite: (section: "memories" | "hooks", method: string, id?: string, body?: object) => Promise<void>;
  onJump:(id:string)=>void;
  onOpenPlugins:()=>void;
  open: boolean;
  settings: PublicSettingsSnapshot | null;
  loadError: string;
  savingProviders: readonly string[];
  onRetry: () => void;
  backends: Array<{ id: string; name: string; kind: string; available: boolean }>;
  activeSessionReady: boolean;
  onClose: () => void;
  onNamespaceChange: (ns: SettingsNamespace, patch: object) => Promise<void>;
  onResetSettings: (req: SettingsResetRequest) => Promise<void>;
  escapeHandlerRef: React.RefObject<(() => boolean) | null>;
  onSectionChange: (section:"custom-themes" | "providers" | "prompts" | "secrets", method: "PUT" | "POST" | "DELETE",
    id?: string, body?: object) => Promise<void>;
  onInsertPrompt: (content: string) => void;
}

export function SettingsModal(props: SettingsModalProps) {
  if (!props.open) return null;
  return (
    <LazyPanelBoundary variant="modal" backdropClass="settings-backdrop" label="正在加载设置中心…"
      onClose={props.onClose} onRetry={LazySettingsShell.reset}>
      <LazySettingsShell.Component {...props} />
    </LazyPanelBoundary>
  );
}
