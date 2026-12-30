package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

type DesktopSettings struct {
	KeepAwakeWhileRunning bool   `json:"keepAwakeWhileRunning"`
	LaunchAtLogin         bool   `json:"launchAtLogin"`
	StartMinimized        bool   `json:"startMinimized"`
	MinimizeToTray        bool   `json:"minimizeToTray"`
	CloseToTray           bool   `json:"closeToTray"`
	HideTrayIcon          bool   `json:"hideTrayIcon"`
	AppIcon               string `json:"appIcon"`
	TrayIconStyle         string `json:"trayIconStyle"`
}
type desktopWindow interface {
	IsVisible() bool
	Restore()
	Show()
	Focus()
	SetIcon([]byte) error
}
type desktopTray interface {
	SetVisible(bool)
	SetIcon([]byte, bool) error
}

// Native callbacks and controller transitions all run on MyGo's main thread.
type DesktopController struct {
	window      desktopWindow
	tray        desktopTray
	settings    DesktopSettings
	initialized bool
	login       func(bool) error
	keepAwake   func() func()
	release     func()
	runs        map[string]bool
}

func (c *DesktopController) accessible() bool { return c.tray != nil && !c.settings.HideTrayIcon }
func (c *DesktopController) StartHidden(flag bool) bool {
	return c.accessible() && (flag || c.settings.StartMinimized)
}
func (c *DesktopController) ShouldCloseToTray() bool { return c.accessible() && c.settings.CloseToTray }
func (c *DesktopController) ShouldMinimizeToTray() bool {
	return c.accessible() && c.settings.MinimizeToTray
}
func (c *DesktopController) show() { c.window.Restore(); c.window.Show(); c.window.Focus() }
func (c *DesktopController) Apply(s DesktopSettings) error {
	if s.HideTrayIcon || c.tray == nil {
		s.CloseToTray = false
		s.MinimizeToTray = false
		s.StartMinimized = false
		if !c.window.IsVisible() {
			c.show()
		}
	}
	old := c.settings
	c.settings = s
	c.power()
	if c.tray != nil {
		c.tray.SetVisible(!s.HideTrayIcon)
	}
	var err error
	if !c.initialized || old.LaunchAtLogin != s.LaunchAtLogin {
		err = c.login(s.LaunchAtLogin)
	}
	if !c.initialized || old.AppIcon != s.AppIcon {
		err = errors.Join(err, c.window.SetIcon(appIconPNG(s.AppIcon)))
	}
	if c.tray != nil && (!c.initialized || old.AppIcon != s.AppIcon || old.TrayIconStyle != s.TrayIconStyle) {
		png, template := trayIconPNGFor(s.AppIcon, s.TrayIconStyle)
		err = errors.Join(err, c.tray.SetIcon(png, template))
	}
	c.initialized = err == nil
	return err
}
func (c *DesktopController) power() {
	if c.settings.KeepAwakeWhileRunning && len(c.runs) > 0 {
		if c.release == nil {
			c.release = c.keepAwake()
		}
	} else if c.release != nil {
		c.release()
		c.release = nil
	}
}
func (c *DesktopController) Run(id string, start bool) {
	if c.runs == nil {
		c.runs = map[string]bool{}
	}
	if start {
		c.runs[id] = true
	} else {
		delete(c.runs, id)
	}
	c.power()
}
func (c *DesktopController) Stop() { clear(c.runs); c.power() }

type DesktopBridge struct {
	controller *DesktopController
	logDir     string
}

func (b *DesktopBridge) GetCapabilities() map[string]bool {
	var tray bool
	mygo.RunOnMain(func() { tray = b.controller.tray != nil })
	return map[string]bool{"tray": tray}
}
func (b *DesktopBridge) SyncSettings(settings DesktopSettings) error {
	var err error
	mygo.RunOnMain(func() {
		if b.controller.window == nil {
			err = errors.New("desktop not ready")
			return
		}
		err = b.controller.Apply(settings)
	})
	return err
}
func (b *DesktopBridge) OpenPath(path string) error {
	if !strings.EqualFold(filepath.Clean(path), b.logDir) {
		return errors.New("only the log directory can be opened")
	}
	return mygo.Shell.OpenPath(b.logDir)
}
func (b *DesktopBridge) PickDirectory() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{Directory: true, Title: "选择同步目录"})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

func fetchDesktopSettings(ctx context.Context, url string) (DesktopSettings, error) {
	var body struct {
		Desktop *DesktopSettings `json:"desktop"`
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/api/settings", nil)
	if err != nil {
		return DesktopSettings{}, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return DesktopSettings{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return DesktopSettings{}, fmt.Errorf("settings status %d", res.StatusCode)
	}
	if err = json.NewDecoder(res.Body).Decode(&body); err != nil {
		return DesktopSettings{}, err
	}
	if body.Desktop == nil {
		return DesktopSettings{}, errors.New("missing desktop settings")
	}
	return *body.Desktop, nil
}
func (b *DesktopBridge) watch(ctx context.Context, url string) {
	for ctx.Err() == nil {
		if err := b.subscribe(ctx, url); err != nil && ctx.Err() == nil {
			log.Printf("desktop event stream: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}
func (b *DesktopBridge) subscribe(ctx context.Context, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/api/events?desktop=1", nil)
	if err != nil {
		return err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("events status %d", res.StatusCode)
	}
	scanner := bufio.NewScanner(res.Body)
	for scanner.Scan() {
		line, ok := strings.CutPrefix(scanner.Text(), "data: ")
		if !ok {
			continue
		}
		var frame struct {
			Event   string
			Payload struct {
				RunID      string
				RunIDs     []string
				Namespaces []string
			}
		}
		if err := json.Unmarshal([]byte(line), &frame); err != nil {
			return err
		}
		switch frame.Event {
		case "connected":
			mygo.RunOnMain(func() {
				c := b.controller
				c.runs = map[string]bool{}
				for _, id := range frame.Payload.RunIDs {
					c.runs[id] = true
				}
				c.power()
			})
		case "run:start", "run:end":
			mygo.RunOnMain(func() { b.controller.Run(frame.Payload.RunID, frame.Event == "run:start") })
			continue
		case "settings:updated":
			changed := false
			for _, ns := range frame.Payload.Namespaces {
				if ns == "desktop" {
					changed = true
				}
			}
			if !changed {
				continue
			}
		default:
			continue
		}
		settings, err := fetchDesktopSettings(ctx, url)
		if err != nil {
			return err
		}
		if err = b.SyncSettings(settings); err != nil {
			log.Printf("desktop settings: %v", err)
		}
	}
	return scanner.Err()
}
