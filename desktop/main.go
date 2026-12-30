package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/egoist/mygo"
)

const desktopPreloadScript = `(() => {
  const w = window.mygo && window.mygo.window;
  if (!w || window.__VIDECY_DESKTOP__) return;
  Object.defineProperty(window, "__VIDECY_DESKTOP__", {
    value: Object.freeze({
      isDesktop: true,
      platform: "windows",
      getCapabilities: () => window.mygo.call("DesktopBridge.GetCapabilities"),
      syncSettings: settings => window.mygo.call("DesktopBridge.SyncSettings",settings),
      openPath: path => window.mygo.call("DesktopBridge.OpenPath",path),
      pickDirectory: () => window.mygo.call("DesktopBridge.PickDirectory"),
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
	minimized := flag.Bool("minimized", false, "Start hidden in the system tray")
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

	dataDir := filepath.Join(workDir, ".videcy")
	if db := os.Getenv("VIDECY_DB_PATH"); db != "" {
		if !filepath.IsAbs(db) {
			db = filepath.Join(workDir, db)
		}
		dataDir = filepath.Dir(db)
	}
	dataDir, err := filepath.Abs(dataDir)
	if err != nil {
		fatalStartup(err.Error())
	}
	var master *MasterKeyBootstrap
	if runtime.GOOS == "windows" {
		master, err = EnsureMasterKey(dataDir, systemProtector{})
		if err != nil {
			fatalStartup(err.Error())
		}
	}
	daemon, err := StartDaemon(DaemonConfig{
		MasterKey: master,
		WorkDir:   workDir,
		BunBin:    *bunFlag,
		Port:      *portFlag,
	})
	if master != nil {
		clear(master.Key)
	}
	if err != nil {
		fatalStartup(fmt.Sprintf("failed to start daemon: %v", err))
	}
	defer daemon.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	initial, err := fetchDesktopSettings(ctx, daemon.URL())
	if err != nil {
		daemon.Stop()
		fatalStartup(err.Error())
	}
	controller := &DesktopController{settings: initial, login: mygo.App.SetOpenAtLogin, keepAwake: func() func() { return mygo.Power.KeepAwake("Videcy 正在运行任务", false) }}
	bridge := &DesktopBridge{controller: controller, logDir: filepath.Join(dataDir, "logs")}
	if runtime.GOOS == "windows" {
		mygo.Bind(bridge)
	}
	mygo.App.SetName("Videcy")
	mygo.App.OnWindowAllClosed(func() { mygo.App.Quit() })
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		cancel()
		controller.Stop()
		daemon.Stop()
	})

	mygo.App.WhenReady(func() {
		var win *mygo.Window

		menu := mygo.NewMenu([]*mygo.MenuItem{
			{
				ID:    "show",
				Label: "显示 Videcy",
				Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
					if win != nil {
						controller.show()
					}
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

		icon, template := trayIconPNGFor(initial.AppIcon, initial.TrayIconStyle)
		if tray, err := mygo.NewTray(mygo.TrayOptions{
			ID:   "videcy",
			Icon: icon, IconIsTemplate: template,
			Title:   "Videcy",
			ToolTip: "Videcy Personal ADE",
			Menu:    menu,
		}); err != nil {
			log.Printf("videcy-desktop: tray unavailable (%v); closing window will quit", err)
		} else {
			controller.tray = tray
			tray.OnClick(func() {
				if win != nil {
					controller.show()
				}
			})
		}
		opts := desktopWindowOptions(daemon.URL())
		opts.Hidden = controller.StartHidden(*minimized)
		if runtime.GOOS != "windows" {
			opts.Page.PreloadScript = strings.Replace(desktopPreloadScript, "isDesktop: true", "isDesktop: false", 1)
		}
		win = mygo.NewWindow(opts)
		controller.window = win
		if runtime.GOOS == "windows" {
			if err := controller.Apply(initial); err != nil {
				log.Printf("desktop settings: %v", err)
			}
			go bridge.watch(ctx, daemon.URL())
		}
		win.OnMinimize(func() {
			if controller.ShouldMinimizeToTray() {
				win.Hide()
			}
		})
		win.OnClose(func(e *mygo.CloseEvent) {
			if !e.Quitting && controller.ShouldCloseToTray() {
				e.PreventDefault()
				win.Hide()
			}
		})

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
