# Videcy 增量架构地图

> 基线分支：`chore/settings-ux-font-gov-20270101`（基线 `30f0775`，覆盖 Batch 1–3）。全部行号与路径均以当前仓库代码实证为准。

## 1. 五条核心业务链路索引

| 链路 | UI / 入口 | HTTP / 协议编排 | 内核 / 领域逻辑 | 持久化 / 外部运行时 | 关键回归测试 |
| --- | --- | --- | --- | --- | --- |
| **1. 会话、分支与执行** | `src/web/Composer.tsx:171,405-410,503`<br>`src/web/App.tsx:1623,1996-2005,2100` | `src/server/app.ts:1947-1958,1964,1999-2037,2343-2351` | `src/core/run-manager.ts:321,372,427,511,534,659,744`<br>`src/core/context.ts:598`<br>`src/core/kernel.ts:881,944`<br>`src/backends/builtin-plugin.ts:44-53,72,99` | `src/core/store.ts:1279-1304,1515`（SQLite 事务分叉、前缀复制、切后端清 model） | `tests/branch-tree.test.ts:36,46,329,349`<br>`tests/context.test.ts:16`<br>`tests/server.test.ts:1797` |
| **2. 微核与插件生命周期** | `src/web/PluginStudio.tsx:232,261,295,325,389` | `src/server/app.ts:2381,2408,2429,2453` | `src/core/plugin-host.ts:17,268,464,687,690,975-1006`<br>`src/core/kernel.ts:182-205,255,497-583,615-638`<br>`src/core/types.ts:858-867` | `plugins/*.ts`（23 个受保护内置插件，如 `workspace-tools.ts:237`、`workspace-widget.ts:14`） | `tests/kernel.test.ts:345,387,423,489,537,561,609`<br>`tests/plugin-host.test.ts:18`<br>`tests/plugins-settings.test.ts:56-63` |
| **3. 本机与远程工作区** | `src/web/App.tsx:200-208,921`<br>`src/web/ArtifactPanel.tsx:426-435,722`<br>`src/web/CommandPalette.tsx:148` | `src/server/app.ts:2641`（隔离本机插件对远程会话访问） | `plugins/workspace-artifacts.ts:510,588-589`<br>`plugins/workspace-runner.ts:658,740,849,880`<br>`plugins/remote-hosts.ts:565,1061`<br>`src/backends/remote-ssh.ts:247,281-283` | `src/core/store.ts:815-840,1461` + 本机 Git / PTY / 系统原生 `ssh` | `tests/remote-hosts.test.ts:44,308,390`<br>`tests/remote-hosts-runner-agent.test.ts:123,141,282` |
| **4. 设置中心与数据迁移** | `src/web/settings/controls.tsx:50`<br>`src/web/settings/SettingsShell.tsx:425`<br>`src/web/App.tsx:1054-1060,3383` | `src/server/app.ts:1088-1093,1553-1567` | `src/core/settings.ts:524-537,835,992`<br>`src/core/settings-schema.ts:226-270`<br>`src/core/theme-registry.ts:15`<br>`src/core/keybinding-registry.ts:50-56`<br>`src/core/data-transfer.ts:244-258,379-420` | `src/core/store.ts:1747` + 脱敏导出 / 本地同步目录 / AES-256-GCM 密钥存储 | `tests/settings-schema.test.ts:36,61,116`<br>`tests/data-backup.test.ts:27,136,169` |
| **5. 桌面壳与 Windows 发布** | `desktop/main.go:101,156`<br>`desktop/daemon.go:160-219,261,290-302` | `src/server/index.ts:38,50,69,84` | `vite.config.ts:12-18`（`dist/web` + `vendor-react` 分包）<br>`scripts/package-windows.ts:80-110,208-226` | `dist/release/videcy-win-x64{,.zip,.zip.sha256}`<br>`.github/workflows/ci.yml:28-37` | `desktop/daemon_test.go:33,48`<br>`tests/package-windows.test.ts:9,40,48,66,119,152` |

## 2. 跨模块依赖与边界守卫

图例：实线箭头（`-->`）表示**运行时依赖**，虚线箭头（`-.->`）表示**仅类型引用**，带叉实线（`--x`）表示**受守卫禁止的运行时依赖**。

```mermaid
flowchart LR
  subgraph Desktop["桌面与发布层"]
    Go["desktop/*.go (Windows 壳与守护)"]
    Pkg["scripts/package-windows.ts"]
  end

  subgraph Web["前端层 (src/web)"]
    App["App / Composer / ArtifactPanel / PluginStudio"]
    SettingsUI["src/web/settings/* (29 分区)"]
  end

  subgraph Server["HTTP / SSE 组装层 (src/server)"]
    SrvIndex["src/server/index.ts"]
    SrvApp["src/server/app.ts"]
  end

  subgraph Core["微核与领域层 (src/core)"]
    Kernel["kernel.ts / plugin-host.ts"]
    Runtime["run-manager.ts / context.ts / store.ts"]
    Cfg["settings.ts / settings-schema.ts / data-transfer.ts"]
    Types["types.ts"]
  end

  subgraph Ext["扩展与后端实现"]
    Backends["src/backends/* (builtin-plugin, remote-ssh)"]
    Plugins["plugins/*.ts (23 受保护内置插件)"]
  end

  Go -->|"拉起 Bun + /health 探活"| SrvIndex
  Pkg -->|"复用 BUILTIN_PLUGIN_FILES"| Kernel
  App -->|"HTTP / SSE"| SrvApp
  SettingsUI -->|"复用 schema / registry"| Cfg
  SettingsUI -.->|"type import"| Types
  App -.->|"type import"| Types

  SrvIndex --> SrvApp
  SrvApp --> Kernel
  SrvApp --> Runtime
  SrvApp --> Cfg
  SrvApp -->|"组装核心插件"| Backends
  SrvApp -->|"挂载本地插件目录"| Plugins

  Kernel --> Runtime
  Runtime --> Cfg
  Backends --> Kernel
  Plugins -.->|"PluginContext / types"| Types
  Plugins -->|"经 ctx 注册路由/工具/挂件"| Kernel

  Core --x|"禁止运行时导入 (core-boundaries)"| Web
  Core --x|"禁止运行时导入 (core-boundaries)"| Plugins
```

### 边界守卫说明（`tests/core-boundaries.test.ts`）

- **强约束**：使用 `Bun.Transpiler({ loader: "ts" }).scanImports()` 扫描 `src/core/**/*.ts` 的全部运行时导入，按文件所在目录解析目标路径，禁止任何 `src/core` 文件在运行时导入 `src/web/` 或 `plugins/`。
- **已知边界**：该扫描只覆盖静态相对路径运行时导入，未覆盖路径别名、动态拼接路径或反向依赖（如 `src/web` → `src/server`）；`src/server/app.ts` 作为应用组装层允许直接引用 `src/backends/*` 与装配插件。
- **权威清单单点源**：受保护内置插件文件名集合以 `src/core/plugin-host.ts` 的 `BUILTIN_PLUGIN_FILES` 为唯一真相源，`tests/plugins-settings.test.ts` 校验源码目录与之精确一致，`scripts/package-windows.ts` 的 `checkContents` 校验发布清单与之精确一致。
