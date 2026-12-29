# Videcy Desktop Shell (`egoist/mygo`)

Thin pure-Go (`CGO_ENABLED=0`) desktop shell around the existing Videcy Bun/TypeScript daemon and React/Vite Web UI.

## What It Does
- Resolves the Videcy workspace (`-cwd` / `VIDECY_CWD` / current or parent directory containing `src/server/index.ts`).
- Starts the local Bun daemon (`bun run src/server/index.ts`) on a free `127.0.0.1` port (or `-port` / `VIDECY_PORT`) with `VIDECY_EXIT_ON_STDIN_EOF=1`.
- Waits for `GET /api/health` (HTTP 200) and opens a native `mygo` window (Edge WebView2 on Windows) pointed directly at `http://127.0.0.1:<port>`.
- Provides a system tray icon (`显示 Videcy` / `退出 Videcy`), hides to tray on window close, and cleanly shuts down the Bun daemon on quit.

## Prerequisites
- **Runtime (Windows)**: [Bun](https://bun.sh) on `PATH` and Microsoft Edge WebView2 Runtime (pre-installed on Windows 10/11). Build the Web UI once in the repo root with `bun run build`.
- **Build**: Go 1.27.3+.

## Build & Verify
```bash
# Run Go unit tests and static analysis
cd desktop
go test -v ./...
go vet ./...

# Cross-compile Windows x64 GUI binary (hides console window)
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-s -w -H=windowsgui" -o videcy-desktop.exe .
```

## Run
Place `videcy-desktop.exe` in the Videcy repo root or `desktop/` (or pass `-cwd <path-to-videcy>`), then launch it:
```powershell
.\videcy-desktop.exe
```
