# Videcy Windows 桌面壳

`Videcy.exe` 是纯 Go 的 Windows x64 GUI 启动器，使用 `egoist/mygo` 管理 WebView2 窗口与系统托盘。解压整个便携包，确保 [Bun](https://bun.sh) 在 PATH 中并安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。双击启动器即可使用，无需 Go 或 `node_modules`。

## 启动与退出

- 工作目录须包含 `src/server/index.ts`。依次查找 `-cwd`、`VIDECY_CWD`、当前目录、可执行文件所在目录及其上三层目录。可用 `-bun` 或 `VIDECY_BUN` 指定 Bun 路径。
- Windows 在启动子进程前检查 WebView2。缺少前端资源时，源码目录可运行 `bun run build`，便携版请重新完整解压。
- 桌面壳优先使用 `127.0.0.1:3840`，端口被占用时自动选择空闲端口。`-port` 或 `VIDECY_PORT` 为 0 时自动选择，1–65535 指定固定端口。启动器在 20 秒内检查 `/api/health` 的状态和实例标识，窗口只信任当前守护进程的来源。
- 默认关闭窗口会隐藏到托盘。选择「退出 Videcy」时，桌面壳先取消 SSE 订阅并释放防休眠请求，窗口关闭后向 Bun 发送 stdin EOF。若守护进程意外退出，错误对话框附带 stderr 尾部诊断。

## Phase 5 桌面设置与数据

「通用」页控制登录启动、启动时最小化、最小化或关闭到托盘、托盘可见性、图标和运行期间防休眠。`-minimized` 仅在托盘可访问时生效。单色模板使用透明底黑色前景，深色任务栏由 mygo 自动转白。桌面 SSE 在连接时同步运行列表，在首个任务开始时申请防休眠，最后一个任务结束后释放。

| 项目 | 默认位置或行为 |
| --- | --- |
| SQLite | `<工作目录>\.videcy\videcy.db`。自定义 `VIDECY_DB_PATH` 时，数据目录为数据库的父目录 |
| 日志 | `<数据目录>\logs`。桌面桥仅允许打开此目录，首次打开时创建 |
| 主密钥 | `<数据目录>\master.key.dpapi`，绑定当前 Windows 账户。桌面壳通过私有 stdin 传递 32 字节密钥 |
| WebView2 | `%LOCALAPPDATA%\Videcy\WebView2` |
| 登录启动 | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `Videcy` 值 |

首次迁移会验证旧 `master.key` 与 DPAPI 解密结果一致，再删除明文文件。并发创建时读取已发布的密钥。文件损坏或密钥冲突会中止启动。仅复制便携目录到另一账户无法解锁已保存的凭据。

## 构建和检查

在仓库根目录使用 Bun 和 Go 1.27.3+。Windows 构建固定使用 `CGO_ENABLED=0`、`GOOS=windows`、`GOARCH=amd64`、`-trimpath -buildvcs=false` 和 `-ldflags="-s -w -H=windowsgui"`。

```bash
bun install --frozen-lockfile
(cd desktop && go test -race -v ./... && go vet ./... && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go vet ./...)
bun run build:exe
bun run package:windows
```

前一条构建命令生成 `dist/Videcy.exe` 和 `dist/web/`。后一条重新构建并在 `dist/release/` 组装含全部受保护内置插件（当前 23 个）的便携目录和 ZIP。包结构、校验命令及构建数据见[主 README](../README.md#验证与质量基线verification)。

Windows 真机检查应包括缺少 WebView2 时的提示、深浅色任务栏、登录启动、后台任务防休眠、同账户 DPAPI 重启解锁及退出后的进程清理。
