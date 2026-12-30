package main

import "testing"

type fakeWindow struct{ visible, focused, restored bool }

func (w *fakeWindow) IsVisible() bool      { return w.visible }
func (w *fakeWindow) Restore()             { w.restored = true }
func (w *fakeWindow) Show()                { w.visible = true }
func (w *fakeWindow) Focus()               { w.focused = true }
func (w *fakeWindow) SetIcon([]byte) error { return nil }

type fakeTray struct{ visible, template bool }

func (t *fakeTray) SetVisible(v bool)              { t.visible = v }
func (t *fakeTray) SetIcon(_ []byte, v bool) error { t.template = v; return nil }
func TestDesktopController(t *testing.T) {
	w, tr := &fakeWindow{}, &fakeTray{}
	active, login := 0, false
	c := DesktopController{window: w, tray: tr, keepAwake: func() func() { active++; return func() { active-- } }, login: func(v bool) error { login = v; return nil }}
	s := DesktopSettings{KeepAwakeWhileRunning: true, LaunchAtLogin: true, StartMinimized: true, CloseToTray: true, MinimizeToTray: true, TrayIconStyle: "monochrome"}
	if err := c.Apply(s); err != nil || !c.StartHidden(false) || !c.ShouldCloseToTray() || !c.ShouldMinimizeToTray() || !tr.visible || !tr.template || !login {
		t.Fatal("tray or login", err)
	}
	c.Run("1", true)
	c.Run("2", true)
	c.Run("1", false)
	if active != 1 {
		t.Fatal("released too early")
	}
	c.Run("2", false)
	if active != 0 {
		t.Fatal("awake after last run")
	}
	c.Run("3", true)
	c.Stop()
	if active != 0 {
		t.Fatal("awake after stop")
	}
	s.HideTrayIcon = true
	s.LaunchAtLogin = false
	if err := c.Apply(s); err != nil || c.StartHidden(true) || c.ShouldCloseToTray() || c.ShouldMinimizeToTray() || !w.visible || !w.focused || !w.restored || tr.visible || login {
		t.Fatal("inaccessible window", err)
	}
	s.HideTrayIcon = false
	s.StartMinimized = false
	if err := c.Apply(s); err != nil || !c.StartHidden(true) || c.StartHidden(false) {
		t.Fatal("minimized flag", err)
	}
	c.tray = nil
	if c.ShouldCloseToTray() || c.StartHidden(true) || c.ShouldMinimizeToTray() {
		t.Fatal("missing tray")
	}
}
