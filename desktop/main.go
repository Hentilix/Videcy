package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"

	"github.com/egoist/mygo"
)

const desktopPreloadScript = `(() => {
  const w = window.mygo && window.mygo.window;
  if (!w || window.__VIDECY_DESKTOP__) return;
  Object.defineProperty(window, "__VIDECY_DESKTOP__", {
    value: Object.freeze({
      minimize: () => w.minimize(),
      toggleMaximize: () => w.toggleMaximize(),
      close: () => w.close(),
    }),
    configurable: true,
  });
})();`

func desktopWindowOptions(url string) mygo.WindowOptions {
	return mygo.WindowOptions{
		Title:             "Videcy",
		URL:               url,
		Width:             1360,
		Height:            860,
		MinWidth:          960,
		MinHeight:         640,
		TitleBarStyle:     mygo.TitleBarHidden,
		HideWindowButtons: true,
		Page: mygo.PageOptions{
			TrustedOrigins: []string{url},
			PreloadScript:  desktopPreloadScript,
		},
	}
}

func fatalStartup(msg string) {
	log.Printf("videcy-desktop: %s", msg)
	showErrorDialog("Videcy 启动失败", msg)
	os.Exit(1)
}

func parseEnvPort() int {
	raw := strings.TrimSpace(os.Getenv("VIDECY_PORT"))
	if raw == "" {
		return 0
	}
	p, err := strconv.Atoi(raw)
	if err != nil {
		return 0
	}
	return p
}

func main() {
	cwdFlag := flag.String("cwd", "", "Videcy workspace directory containing src/server/index.ts")
	portFlag := flag.Int("port", parseEnvPort(), "Local HTTP port for the Videcy Bun daemon (0 = auto)")
	bunFlag := flag.String("bun", os.Getenv("VIDECY_BUN"), "Path to the bun executable")
	flag.Parse()

	workDir := strings.TrimSpace(*cwdFlag)
	if workDir == "" {
		exePath, _ := os.Executable()
		resolved, err := ResolveWorkDir(exePath)
		if err != nil {
			fatalStartup(err.Error())
		}
		workDir = resolved
	}

	daemon, err := StartDaemon(DaemonConfig{
		WorkDir: workDir,
		BunBin:  *bunFlag,
		Port:    *portFlag,
	})
	if err != nil {
		fatalStartup(fmt.Sprintf("failed to start daemon: %v", err))
	}
	defer daemon.Stop()

	mygo.App.SetName("Videcy")
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		daemon.Stop()
	})

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(desktopWindowOptions(daemon.URL()))

		menu := mygo.NewMenu([]*mygo.MenuItem{
			{
				ID:    "show",
				Label: "显示 Videcy",
				Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
					win.Show()
					win.Focus()
				},
			},
			mygo.Separator(),
			{
				ID:    "quit",
				Label: "退出 Videcy",
				Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
					mygo.App.Quit()
				},
			},
		})

		if tray, err := mygo.NewTray(mygo.TrayOptions{
			ID:      "videcy",
			Icon:    trayIconPNG(),
			Title:   "Videcy",
			ToolTip: "Videcy Personal ADE",
			Menu:    menu,
		}); err != nil {
			log.Printf("videcy-desktop: tray unavailable (%v); closing window will quit", err)
		} else {
			tray.OnClick(func() {
				win.Show()
				win.Focus()
			})
			win.OnClose(func(e *mygo.CloseEvent) {
				if !e.Quitting {
					e.PreventDefault()
					win.Hide()
				}
			})
		}

		go func() {
			<-daemon.Done()
			if daemon.Stopping() {
				return
			}
			msg := fmt.Sprintf("Videcy 后端进程意外退出：%v", daemon.Err())
			log.Printf("videcy-desktop: %s", msg)
			showErrorDialog("Videcy 后端异常退出", msg)
			mygo.App.Quit()
		}()
	})

	if err := mygo.App.Run(); err != nil {
		fatalStartup(err.Error())
	}
}
