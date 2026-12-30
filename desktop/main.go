package main

import (
	"context"
	"errors"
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

var webViewAvailable = mygo.WebViewAvailable

func preflightWebView(goos string, avail func() bool) error {
	if goos == "windows" && !avail() {
		return errors.New("未检测到 Microsoft Edge WebView2 Runtime。请安装 Evergreen Runtime 后重试。\nhttps://developer.microsoft.com/microsoft-edge/webview2/")
	}
	return nil
}

func parseEnvPort() (int, error) {
	raw := strings.TrimSpace(os.Getenv("VIDECY_PORT"))
	if raw == "" {
		return 0, nil
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 0 || port > 65535 {
		return 0, fmt.Errorf("invalid VIDECY_PORT %q (expected 0..65535)", raw)
	}
	return port, nil
}

func resolveExplicitWorkDir(cwd string) (string, error) {
	cwd = strings.TrimSpace(cwd)
	if cwd == "" {
		return "", errors.New("-cwd must not be blank")
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return "", fmt.Errorf("resolve -cwd: %w", err)
	}
	if !hasServerEntry(abs) {
		return "", fmt.Errorf("-cwd %q does not contain %s", abs, serverEntryRelPath)
	}
	return abs, nil
}

func resolveDataDir(workDir, dbEnv string) string {
	db := strings.TrimSpace(dbEnv)
	if db == "" || db == ":memory:" {
		return filepath.Join(workDir, ".videcy")
	}
	if !filepath.IsAbs(db) {
		db = filepath.Join(workDir, db)
	}
	return filepath.Dir(db)
}

func main() {
	if err := run(os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		log.Printf("videcy-desktop: %v", err)
		showErrorDialog("Videcy 启动失败", err.Error())
		os.Exit(1)
	}
}

func run(args []string) error {
	port, err := parseEnvPort()
	if err != nil {
		return err
	}
	flags := flag.NewFlagSet("Videcy", flag.ContinueOnError)
	cwdFlag := flags.String("cwd", "", "Videcy workspace directory containing src/server/index.ts")
	portFlag := flags.Int("port", port, "Local HTTP port for the Videcy Bun daemon (0 = auto)")
	bunFlag := flags.String("bun", os.Getenv("VIDECY_BUN"), "Path to the bun executable")
	minimized := flags.Bool("minimized", false, "Start hidden in the system tray")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *portFlag < 0 || *portFlag > 65535 {
		return fmt.Errorf("invalid port: %d", *portFlag)
	}
	var explicitCwd bool
	flags.Visit(func(f *flag.Flag) {
		if f.Name == "cwd" {
			explicitCwd = true
		}
	})
	var workDir string
	if explicitCwd {
		workDir, err = resolveExplicitWorkDir(*cwdFlag)
	} else {
		exePath, exeErr := os.Executable()
		if exeErr != nil {
			return exeErr
		}
		workDir, err = ResolveWorkDir(exePath)
	}
	if err != nil {
		return err
	}
	if err := preflightWebView(runtime.GOOS, webViewAvailable); err != nil {
		return err
	}

	dataDir := resolveDataDir(workDir, os.Getenv("VIDECY_DB_PATH"))
	var master *MasterKeyBootstrap
	if runtime.GOOS == "windows" {
		master, err = EnsureMasterKey(dataDir, systemProtector{})
		if err != nil {
			return err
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
		return fmt.Errorf("failed to start daemon: %w", err)
	}
	defer daemon.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge := &DesktopBridge{logDir: filepath.Join(dataDir, "logs")}
	initial, err := bridge.fetchDesktopSettings(ctx, daemon.URL())
	if err != nil {
		return err
	}
	controller := &DesktopController{settings: initial, login: mygo.App.SetOpenAtLogin, keepAwake: func() func() { return mygo.Power.KeepAwake("Videcy 正在运行任务", false) }}
	bridge.controller = controller
	if runtime.GOOS == "windows" {
		mygo.Bind(bridge)
	}
	mygo.App.SetName("Videcy")
	mygo.App.OnWindowAllClosed(func() { mygo.App.Quit() })
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		cancel()
		controller.Stop()
	})
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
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
			if tail := daemon.StderrTail(); tail != "" {
				msg += "\nstderr:\n" + tail
			}
			log.Printf("videcy-desktop: %s", msg)
			showErrorDialog("Videcy 后端异常退出", msg)
			mygo.App.Quit()
		}()
	})

	return mygo.App.Run()
}
