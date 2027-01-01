# Videcy 过夜全自动开发报告（2027-01-01）

## 执行总览

2027-01-01 01:00 – 09:10 UTC+8，Project ID `my7fyfaml82zakcbtli`。按 `/tmp/mmd-videcy-progress.md` 的 09:10 快照，`main` 从 `46ad6e8` 经 `6e46fea` 更新至 `e97dbf7`。S7 在此基础上收尾，本文档与 README、设置路线图均待提交。

2 个功能切片通过发布验收并合入。另 5 个切片达到两轮返工上限后仍有残余缺陷，已分别保存补丁和新增文件，回滚工作树。下表中这些切片的测试数来自回滚前的专项记录，不计入当前主线测试总数。

## 全量 Slice 状态总览

| Slice | 范围 | 状态 | 提交 / CI Run | 规模与结论 |
| --- | --- | --- | --- | --- |
| 1 | 会话级检查点与一键回退 | `BLOCKED` | 无，已回滚 | 专项 40/40，仍有 4 项竞态或补偿问题 |
| 1.5 | 插队优先处理 UI 交互分级 | `RELEASE_PASS` | `6e46fea` / `53031197231` 全绿 | 11 文件，+401/-140，专项 6/6 |
| 2 | Lead Worker × 受管 Git Worktree 自动隔离与合流 | `BLOCKED` | 无，已回滚 | 专项 29/29，余 1 项 P2 路径回退 |
| 3 | 可视化分支树与跨订阅结论合流 | `BLOCKED` | 无，已回滚 | 专项 14/14，余 1 项 P2 草稿丢失 |
| 4 | Artifact 侧边栏的 Hunk 级 Diff 与交互式终端 | `BLOCKED` | 无，已回滚 | 定向 65/65，余 1 项 P1 进程回收问题 |
| 5 | 局域网 / Tailscale 安全配对与移动端适配 | `RELEASE_PASS` | `e97dbf7` / `53057170952` 全绿 | 19 文件，+1161/-41，专项 14/14 |
| 6 | 非图片文档与日志附件、MCP Resources / Prompts 联动 | `BLOCKED` | 无，已回滚 | 专项 31/31，余 1 项 P0 参数化 Data URL 漏检 |
| 7 | 文档、质量基线与过夜报告 | 进行中（09:10 快照） | 未提交，无独立 CI | 仅 3 个 Markdown 文件，验收见下文 |

## 分切片详细记录

### 已合入主线

- **Slice 1.5 · `6e46fea`**（11 文件，+401/-140）。移除宽泛的 `:where(...)` 扫入选择器，仅保留 10 组 11 个显式按钮（8 蓝、3 红）。空闲发送键改用纸飞机圆钮，导航、列表、回到底部、弹窗和审批区改用中性悬停反馈。新增 `tests/hover-curtain-policy.test.ts` 的 6 项测试，覆盖白名单、禁区、回到底部、减少动态效果和对比度等。原始清单和当时的验收数据保留在下一节。
- **Slice 5 · `e97dbf7`**（19 文件，+1161/-41）。默认仅监听 `127.0.0.1`，通过 `VIDECY_HOST` 或 `settings.network` 的 `remoteAccessEnabled`、`bindHost` 选择监听地址。非回环监听要求远端设备配对，支持 128-bit 一次性配对码、摘要恒时比较、429 限流、`HttpOnly; SameSite=Lax` 会话、CSRF 403 和撤销后实时断开 SSE。新增 `PairingGate`、`public/manifest.webmanifest`、iPadOS 元信息、1024px / 768px 抽屉布局与触控热区适配。`tests/lan-pairing-auth.test.ts` 8 项与 `tests/lan-pairing-ui.test.ts` 6 项全部通过。

### 已回滚的阻塞现场

以下路径均已在本机核对。补丁与配套文件保存在 `/tmp/`，未进入 Git，清理临时目录前应先保留副本。

#### Slice 1 · Checkpoint / Rewind

两轮分别修复 8 项、6 项，40 项检查点测试通过。第 3 轮扩展复验仍发现 4 项问题。

1. 嵌套目录检出失败时，补偿流程中断。
2. 在工具前置钩子运行期间删除会话，可能跳过仓库锁。
3. 已暂存文件变为同名目录后，新增文件被误判。
4. 仓库离线时丢弃 ref 清理队列。

归档为 `/tmp/mmd-videcy-slice1-blocked.patch`、`/tmp/mmd-videcy-slice1-checkpoint.ts`、`/tmp/mmd-videcy-slice1-test.ts`。

#### Slice 2 · Lead Worker 与受管工作树

两轮分别修复 11 项、3 项，29/29 通过。第 3 轮为 0 P0、0 P1、1 P2。使用 `--separate-git-dir` 的外部关联工作树中，子项目的 `pinnedRefs` 相对路径回退仍有问题。

归档为 `/tmp/mmd-videcy-slice2-blocked.patch`、`/tmp/mmd-videcy-slice2-worktrees.ts`、`/tmp/mmd-videcy-slice2-WorktreeControls.tsx`、`/tmp/mmd-videcy-slice2-test.ts`。

#### Slice 3 · Branch Tree 与 Merge Back

两轮分别修复 3 项、2 项，14/14 通过。第 3 轮为 0 P0、0 P1、1 P2。预览为空时，提交纯手写草稿若遇无关脱敏配置变更导致的 HTTP 409，草稿会被清空。

归档为 `/tmp/mmd-videcy-slice3-blocked.patch`、`/tmp/mmd-videcy-slice3-BranchTreeModal.tsx`、`/tmp/mmd-videcy-slice3-test.ts`。

#### Slice 4 · Hunk 级 Diff 与交互式 PTY

前两轮修复 P0 Hunk 错位、Python PTY 孤儿进程回收和 `script` 无换行 EOF 问题，65/65 通过。第 3 轮为 0 P0、1 P1。备选 `script` PTY 模式下，如果孙进程清空环境变量且父进程提前退出，基于环境标记的清理逻辑无法回收该孙进程。

归档为 `/tmp/mmd-videcy-slice4-blocked.patch`、`/tmp/mmd-videcy-slice4-git-diff.ts`。

#### Slice 6 · 文档附件与 MCP 联动

两轮分别修复 4 项、2 项，31/31 通过。第 3 轮剩 1 项 P0。严格 MIME 正则漏检带 `; charset=utf-8` 或 `;name*=...` 参数的 Base64 Data URL。

归档为 `/tmp/mmd-videcy-slice6-blocked.patch` 和 `/tmp/mmd-videcy-slice6-files/`。目录含 `src/core/documents.ts`、`src/server/document-extractor.ts`、`tests/document-attachments.test.ts`、`tests/mcp-resources-prompts.test.ts`、`tests/fixtures/mcp-doc-server.ts`。

## S1.5 交互分级判断清单

判断顺序为所在容器、动作后果、按钮形态。弹窗、浮层、确认、审批和建议区优先禁用扫入。其他位置只有具备独立实体表面的核心动作才显式挂载窗帘类。禁用按钮不触发扫入，减少动态效果时直接切换颜色。

### 保留实体表面与扫入的 10 组动作

| # | 位置与动作 | 实体形态 | 扫入色 | 理由 |
|---|---|---|---|---|
| 1 | 主输入框发送，运行时为队列或插队主键 | 空闲时 30×30 圆形、1px 边框、15×15 纸飞机，运行时圆角矩形 | 蓝 | 提交当前对话 |
| 2 | 主输入框运行时的另一操作键 `.btn-steer` | 浅底、强边框圆角矩形 | 蓝 | 立即插队或加入队列 |
| 3 | 主输入框中止 | 浅底、红字、有边框 | 红 | 中断当前运行 |
| 4 | 对话流分支面板创建分支 | 有边框的主按钮 | 蓝 | 从当前上下文创建会话 |
| 5 | 旁聊发送 | 有边框的主按钮 | 蓝 | 发起旁聊推理 |
| 6 | 旁聊停止 | 浅底、红字、有边框 | 红 | 中断旁聊 |
| 7 | Git 提交已暂存的变更 | 有边框的主按钮，新增 `data-action="git-commit"` | 蓝 | 写入提交 |
| 8 | 终端运行 | 有边框的主按钮 | 蓝 | 启动命令 |
| 9 | 终端停止 | 浅底、红字、有边框 | 红 | 请求中止命令，后续行内确认不扫入 |
| 10 | Plugin Studio 保存并热重载、保存配置 | 两个按页签显示的实体主按钮 | 蓝 | 持久化插件代码或配置 |

共 11 个 JSX 按钮，8 个 `.btn-curtain`、3 个 `.btn-curtain-danger`。蓝指默认主题强调色，亮色为 `#0066CC`，暗色及柔暗为 `#2997FF` 按 60% 与黑色混合。预设跟随各自强调色。红色统一为 `#D92D20`。扫入层使用 `scaleX(0 → 1)`，与文字和 SVG 同步过渡 240ms。

### 移除扫入或降级为扁平交互

| 位置 | 原表现 → 实装表现 |
|---|---|
| 侧栏底部设置、归档、看板、Studio、主题 | 透明入口扫蓝 → 无边框灰底悬停，展开或选中使用激活底色 |
| 侧栏折叠、导航、新建、设备、分组、未读、显示更多 | 全局扫蓝 → 扁平中性反馈 |
| 活跃、已归档、收藏筛选 | 选中时有卡片边框且悬停扫蓝 → 无边框 Tab，选中底色独立 |
| 会话列表、收藏、置顶、重命名、分组、归档、删除 | 整行与操作条扫蓝、删除实红 → 行底与操作条融合，图标加深，删除仅浅红底红字 |
| 顶栏、工具栏、窗口控件与恢复入口 | 图标扫蓝 → 扁平中性反馈 |
| 输入框展开、附件、更多、优化、提示、目录、模型、推理强度 | 图标和芯片扫蓝 → 图标扁平，芯片中性底色与边框加深 |
| Artifact 与 Studio 页签 | 扫蓝 → 未选中项浅灰悬停，选中项保持激活底色 |
| 文件树、变更、搜索、Git、终端历史、插件文件、对话目录 | 整行扫蓝、行内文字反白 → 中性行底，引用与行内按钮局部加深 |
| 更多、运行、设备、Worker、输入框菜单及模型浮层 | 菜单和按钮统一扫蓝 → 菜单项扁平，创建、保存等表单动作只加深中性底色 |
| 命令面板、@ 和 / 补全 | 选项扫蓝 → 中性悬停，保留键盘选中态 |
| 思考、工具、设置折叠栏 | summary 扫蓝 → 中性浅灰悬停 |
| 复制、引用、取消、暂存、生成提交信息、预览、重试、清空、关闭、Compact、Studio 模板与校验等 | 辅助入口卡片化或扫蓝 → 行内入口扁平，次要表单保留中性表面，Studio 删除图标仅浅红反馈 |
| 回到底部 | 带边框、实体底色和阴影的悬浮按钮 → 保留绝对定位与 `data-action="scroll-to-bottom"`，复用 `.btn-ghost`，透明底、无边框、无阴影，悬停使用 `--surface-hover`，无扫入 |
| 设置、看板、灯箱、文件选择、行内确认、工具审批、建议问题、快速回复及选区动作 | 主次按钮与危险动作扫蓝或扫红 → 全区禁用扫入，普通按钮中性加深，危险按钮仅浅红底红字 |

### 与规划草案的差异

- 设置、看板、命令面板、灯箱通过 `[role="dialog"]` 统一屏蔽。禁区额外重置前景色，防止误挂白名单时出现浅底白字。会话筛选、辅助按钮独立处理悬停优先级。
- Domino 断言分布在各控件真实挂载的步骤，要求每个选择器至少命中一个元素。主题行验证无扫入，预设扫入对比度由主发送键承担。
- 按 WCAG 相对亮度计算，白字在默认亮色、暗色及柔暗扫入底上分别为 5.57、7.04、7.04 比 1。8 套内置预设最低为 Nord 的 5.11 比 1。红底白字为 **4.83 比 1**，修正规划中的 5.05 比 1。以上为离线计算值。

### S1.5 验收记录

- `bun run typecheck`、`bun run build`、`git diff --check` 通过。入口 JS 169,858 字节，含 modulepreload 为 392,936 字节，最大单包 223,078 字节。全局字体声明与 HEAD 逐字节一致。构建后 CSS 仅白名单绘制窗帘。
- `bun test` 共 789 项，777 通过，12 项既有监听测试因沙箱 `listen EPERM` 失败。新增 6 项全部通过，含回到底部按钮的扁平样式回归测试。指定 Domino 路径下的 `bun run scripts/workbench-verify.ts` 退出码为 0，输出 182 条 PASS。
- `scripts/visual-audit.ts` 独立类型检查通过。实跑时 Chrome 161 在 CDP 就绪前因沙箱 `shutdown EPERM` 退出，真实悬停、截图和减少动态效果的浏览器断言尚未验证。

## 实测验收、CI 与流程纪律

### S7 工作树验收

在 `main @ e97dbf7` 的 Linux x86-64 沙箱中，文档更新前后均执行以下命令。使用 Bun 1.5.0 和 Domino 2.3.0。S1.5 原始清单中的测试数和构建体积对应当时的提交。

```bash
export DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino
bun run typecheck
bun test
bun run build
bun run scripts/workbench-verify.ts
git diff --check
```

| 命令 | 退出码 | 实测结果 |
| --- | ---: | --- |
| `bun run typecheck` | 0 | `tsc --noEmit`，0 个错误 |
| `bun test` | 1 | 67 个文件，共 803 项，791 通过，12 项既有监听测试失败 |
| `bun run build` | 0 | Vite 6.4.6 转换 92 个模块，生成 12 个 JS 包。入口 173,591 字节，最大包 `vendor-react` 223,078 字节，两者合计首屏 396,669 字节。首屏与各单包均 < 500,000 字节 |
| `bun run scripts/workbench-verify.ts` | 0 | 输出 182 条 PASS |
| `git diff --check` | 0 | 无空白告警 |

沙箱禁止本地端口监听，12 项失败均为 `listen EPERM`。其中 `api-tool-loop` 5 项、`channel-bridge` 2 项，`settings`、`network-config`、`image-gen`、`memory-maintenance`、`plugin-forge` 各 1 项。其余测试全部通过。分包原始字节取自 `dist/web/assets/`，gzip kB 取自 Vite 输出，详见 [README 分包表](../README.md#前端分包方向-c)。

### GitHub Actions 与监督记录

按进度文件中的发布记录和仓库 [CI 工作流](../.github/workflows/ci.yml)，以下两次运行全部通过。CI 覆盖类型检查、完整测试、前端构建、`workbench-verify`、`desktop` 的 Go race 测试与 vet、`package:windows` 和便携包校验。S7 未在本地重复执行桌面端与打包步骤。

| 切片 | 提交 | GitHub Actions Run | 结果 |
| --- | --- | --- | --- |
| 1.5 | `6e46fea` | [53031197231](https://github.com/Hentilix/Videcy/actions/runs/53031197231) | 全绿 |
| 5 | `e97dbf7` | [53057170952](https://github.com/Hentilix/Videcy/actions/runs/53057170952) | 全绿 |

进度记录显示，开发线程单轮在 10–15 分钟内完成，无长时卡死。隔离评估（`--isolated`）发现的问题进入定向回归，达到两轮返工上限后仍有缺陷的切片统一归档并回滚。Supervisor 介入 0 次，`pstack /correct` 临时补丁 0 次。

## Token 与 Prompt Cache 命中率统计

S7 启动前的 `audit_cache.py --latest` 快照来自 `/tmp/mmd-videcy-cache-audit.txt`。截至采集时，`kids=26`、`msgs=102`、`in=30.63M`、`hit=96.0%`、`unc=1230.2K`、`out=974.0K`。下列逐线程记录和三张表沿用工具输出的单位与精度，仅移除行尾空格。

```text
=== LEAD RUNS (1) ===
mybswcwomgdwlhw42wa | kids=26 | msgs=102 | in= 30.63M | hit= 96.0% | unc= 1230.2K | out= 974.0K | New Chat
  mybswcwomgdwlhw42wa | Lead (主控)          | msgs=50 | in=19661.5K | hit= 95.7% | unc= 853.7K | New Chat
  mybt88vmep1szjbtg7p | Researcher (研究员)   | msgs= 1 | in=  136.2K | hit= 87.1% | unc=  17.6K | S1-Researcher: Checkpoint & Rewind
  mybtohdrgeyjn7nxsf6 | Planner (规划师)      | msgs= 1 | in=  177.9K | hit= 93.0% | unc=  12.5K | S1-Planner: Checkpoint & Rewind
  mybtyp0y3y04eky06my | Developer (开发)     | msgs= 3 | in=  484.9K | hit= 98.3% | unc=   8.0K | S1-Developer: Checkpoint & Rewind
  mybw7y3mv4n3933r2tm | Evaluator (评估员)    | msgs= 3 | in= 3654.4K | hit= 97.2% | unc= 101.9K | S1-Evaluator: Checkpoint & Rewind
  mybyzou8jqrpxf0knep | Planner (规划师)      | msgs= 1 | in=  281.8K | hit= 90.1% | unc=  27.8K | S1.5-Planner: UI Hover Curtain Gradi
  mybz8k14s0r82o8laos | Developer (开发)     | msgs= 2 | in=  338.3K | hit= 98.9% | unc=   3.7K | S1.5-Developer: UI Hover Curtain Gra
  mybzj6j3jrht3dd3bnv | Evaluator (评估员)    | msgs= 2 | in=  186.3K | hit= 98.5% | unc=   2.9K | S1.5-Evaluator: UI Hover Curtain Gra
  myc01899pilieoglu05 | Audit & Release    | msgs= 1 | in=   75.8K | hit= 87.6% | unc=   9.4K | S1.5-Audit: UI Hover Curtain Grading
  myc06qyqc8c5h2vc49g | Researcher (研究员)   | msgs= 1 | in=  117.8K | hit= 86.8% | unc=  15.5K | S2-Researcher: Lead Worker Git Workt
  myc0a78ac9nl7w3g41f | Planner (规划师)      | msgs= 1 | in=  165.4K | hit= 89.1% | unc=  18.1K | S2-Planner: Lead Worker Git Worktree
  myc0i00jrd4s6y3e343 | Developer (开发)     | msgs= 3 | in=  527.8K | hit= 98.8% | unc=   6.5K | S2-Developer: Lead Worker Git Worktr
  myc0ynwe58fx8rgmnsj | Evaluator (评估员)    | msgs= 3 | in=  478.1K | hit= 98.7% | unc=   6.2K | S2-Evaluator: Lead Worker Git Worktr
  myc2jgo2mmdg7n9o8d7 | Planner (规划师)      | msgs= 1 | in=  183.7K | hit= 91.5% | unc=  15.6K | S3-Planner: Branch Tree & Merge Back
  myc2qan7h8d02gfqegm | Developer (开发)     | msgs= 3 | in=  497.2K | hit= 99.0% | unc=   4.9K | S3-Developer: Branch Tree & Merge Ba
  myc32yxwr50adfzb3zu | Evaluator (评估员)    | msgs= 3 | in=  254.3K | hit= 98.5% | unc=   3.8K | S3-Evaluator: Branch Tree & Merge Ba
  myc43qfqhyuubvglrex | Planner (规划师)      | msgs= 1 | in=  156.8K | hit= 85.1% | unc=  23.3K | S4-Planner: Artifact Diff & Interact
  myc4age77o48d7d0jky | Developer (开发)     | msgs= 3 | in=  542.6K | hit= 98.9% | unc=   6.1K | S4-Developer: Artifact Diff & Intera
  myc4syp4vuo8nm9asrc | Evaluator (评估员)    | msgs= 3 | in=  256.2K | hit= 98.5% | unc=   3.7K | S4-Evaluator: Artifact Diff & Intera
  myc6098ge7cb65rp4l7 | Researcher (研究员)   | msgs= 1 | in=  154.9K | hit= 84.0% | unc=  24.8K | S5-Researcher: LAN Pairing & Mobile
  myc6365qcyx7m1oqj8i | Planner (规划师)      | msgs= 1 | in=  173.1K | hit= 90.7% | unc=  16.1K | S5-Planner: LAN Pairing & Mobile UI
  myc6acg7s4h3e68z9il | Developer (开发)     | msgs= 3 | in=  576.1K | hit= 99.1% | unc=   4.9K | S5-Developer: LAN Pairing & Mobile U
  myc6oc9nxj6q1rsi8k2 | Evaluator (评估员)    | msgs= 3 | in=  408.7K | hit= 98.8% | unc=   4.8K | S5-Evaluator: LAN Pairing & Mobile U
  myc7l3mvv9xi4dnx204 | Audit & Release    | msgs= 1 | in=   81.7K | hit= 86.2% | unc=  11.2K | S5-Audit: LAN Pairing & Mobile UI
  myc7r2wb78rd2gclnel | Planner (规划师)      | msgs= 1 | in=  218.4K | hit= 92.7% | unc=  15.8K | S6-Planner: Doc Attachments & MCP Re
  myc7yxv7o3svgup09kd | Developer (开发)     | msgs= 3 | in=  542.8K | hit= 98.9% | unc=   6.1K | S6-Developer: Doc Attachments & MCP
  myc8xczamc6m7ef7dji | Evaluator (评估员)    | msgs= 3 | in=  299.0K | hit= 98.3% | unc=   5.1K | S6-Evaluator: Doc Attachments & MCP

=== BY ROLE ===
Role                   Thds Msgs  Input(M)   Hit%  Uncach(K) Uncach%   Out(K)
Lead (主控)                 1   50     19.66  95.7%      853.7   69.4%     56.4
Evaluator (评估员)           7   20      5.54  97.7%      128.4   10.4%    122.9
Developer (开发)            7   20      3.51  98.9%       40.2    3.3%    404.8
Planner (规划师)             7    7      1.36  90.5%      129.3   10.5%    323.0
Researcher (研究员)          3    3      0.41  85.8%       57.9    4.7%     54.7
Audit & Release           2    2      0.16  86.9%       20.7    1.7%     12.1

=== BY MODEL ===
Model                              Msgs  Input(M)   Hit%  Uncach(K)   Out(K)
antigravity-acp:gemini-4-neon        60     21.43  95.1%     1040.9    434.1
codex-acp:gpt-6.3-astra              40      9.05  98.1%      168.7    527.8
antigravity-acp:gemini-helium         2      0.16  86.9%       20.7     12.1

=== BY INTER-TURN GAP ===
first_turn  cnt= 27 | in=  7.10M | hit= 94.3% | avg_uncached=  14.9K/msg
2-5m        cnt=  7 | in=  2.66M | hit= 98.0% | avg_uncached=   7.8K/msg
5-10m       cnt= 34 | in= 13.45M | hit= 97.8% | avg_uncached=   8.9K/msg
10-20m      cnt= 26 | in=  5.70M | hit= 98.5% | avg_uncached=   3.3K/msg
>=20m       cnt=  8 | in=  1.72M | hit= 77.6% | avg_uncached=  48.0K/msg
```

## 已知局限与下一步推进建议

沙箱中的 12 项监听用例受 `listen EPERM` 限制。S1.5 实跑 `scripts/visual-audit.ts` 时，Chromium 在 CDP 就绪前因 `shutdown EPERM` 退出，真实悬停截图和减少动态效果断言仍待验证。5 个回滚切片尚未解阻，缓存快照不含 S7 自身用量。

建议按修复范围与预计收益推进，每次恢复补丁后先补齐对应复现用例，再复验整个切片。

1. **Slice 2、3** 各余 1 项 P2，分别覆盖外部工作树路径回退和 409 后手写草稿保留。
2. **Slice 6** 修复 1 项 P0，补全带 MIME 参数的 Base64 Data URL 检测。
3. **Slice 4** 修复 1 项 P1，验证 `script` PTY 在父进程先退出、孙进程清空环境后的回收。
4. **Slice 1** 逐一复验 4 项竞态、文件类型变化和失败补偿问题。
5. 在允许启动 Chromium 的宿主机实跑 `bun run scripts/visual-audit.ts`，再用真机 iPad Safari 联调配对、抽屉、触控与设备撤销。
