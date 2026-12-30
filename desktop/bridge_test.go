package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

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

func TestDesktopControllerNotReady(t *testing.T) {
	c := DesktopController{}
	if err := c.Apply(DesktopSettings{}); err == nil {
		t.Fatal("applied without window")
	}
	c.Run("", true)
	if len(c.runs) != 0 {
		t.Fatal("empty run ID tracked")
	}
}

func TestDesktopOpenPath(t *testing.T) {
	dir := t.TempDir()
	logs := filepath.Join(dir, "logs")
	var opened string
	b := DesktopBridge{logDir: logs + string(os.PathSeparator), openPath: func(path string) error { opened = path; return nil }}
	for _, path := range []string{logs + "/../other", logs + "2", logs + "/child", dir, ""} {
		if err := b.OpenPath(path); err == nil || opened != "" {
			t.Fatalf("allowed %q", path)
		}
	}
	if err := b.OpenPath(strings.ToUpper(logs)); err != nil || opened != logs {
		t.Fatalf("open %q: %v", opened, err)
	}
	if info, err := os.Stat(logs); err != nil || !info.IsDir() {
		t.Fatal("missing logs directory", err)
	}
}

// Exercise the real client and parser with HTTP responses delivered in memory.
type handlerTransport struct{ http.Handler }

func (h handlerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	recorder := httptest.NewRecorder()
	h.ServeHTTP(recorder, req)
	return recorder.Result(), nil
}

func TestDesktopFetchSettings(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
		valid  bool
	}{
		{200, `{"desktop":{"launchAtLogin":true}}`, true}, {503, "", false}, {200, "{", false}, {200, "{}", false},
	} {
		client := &http.Client{Transport: handlerTransport{http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.Path != "/api/settings" {
				t.Fatalf("unexpected request %v", r.URL)
			}
			w.WriteHeader(tc.status)
			if _, err := io.WriteString(w, tc.body); err != nil {
				t.Fatal(err)
			}
		})}}
		b := DesktopBridge{httpClient: client}
		got, err := b.fetchDesktopSettings(t.Context(), "http://127.0.0.1")
		if (err == nil) != tc.valid || got.LaunchAtLogin != tc.valid {
			t.Fatalf("response %q: %+v %v", tc.body, got, err)
		}
	}
}

func TestDesktopSubscribe(t *testing.T) {
	frames := `: ping

data:{"event":"connected","payload":{"runIds":["a",""],"padding":"` + strings.Repeat("x", 70<<10) + `"}}

data: {"event":"run:start","payload":{"runId":"b"}}
data: {"event":"run:end","payload":{"runId":"a"}}
data: {"event":"settings:updated","payload":{"namespaces":["other"]}}
data:{"event":"settings:updated","payload":{"namespaces":["other","desktop"]}}
data: {"event":"run:end","payload":{"runId":"b"}}
`
	calls, active, leases := 0, 0, 0
	c := &DesktopController{
		window: &fakeWindow{},
		runs:   map[string]bool{"stale": true},
		login:  func(bool) error { return nil },
		keepAwake: func() func() {
			leases++
			active++
			return func() { active-- }
		},
	}
	var counts, awake []int
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body string
		switch r.URL.RequestURI() {
		case "/api/events?desktop=1":
			body = frames
		case "/api/settings":
			calls++
			body = `{"desktop":{"keepAwakeWhileRunning":true}}`
			if calls == 2 {
				body = `{"desktop":{"keepAwakeWhileRunning":true,"launchAtLogin":true}}`
			}
		default:
			t.Fatalf("unexpected request %v", r.URL)
		}
		if _, err := io.WriteString(w, body); err != nil {
			t.Fatal(err)
		}
	})
	b := DesktopBridge{
		controller: c,
		httpClient: &http.Client{Transport: handlerTransport{handler}},
		runOnMain: func(f func()) {
			f()
			counts = append(counts, len(c.runs))
			awake = append(awake, active)
		},
	}
	if err := b.subscribe(t.Context(), "http://127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 || !c.settings.LaunchAtLogin || leases != 1 || !slices.Equal(counts, []int{1, 1, 2, 1, 1, 0}) || !slices.Equal(awake, []int{0, 1, 1, 1, 1, 0}) {
		t.Fatalf("settings %d leases %d runs %v awake %v", calls, leases, counts, awake)
	}
}

func TestDesktopSSELineLimit(t *testing.T) {
	const frame = `data:{"event":"run:start","payload":{"runId":"boundary"}}`
	for _, tc := range []struct {
		name, ending string
		size         int
		valid        bool
	}{
		{"LF", "\n", 1 << 20, true},
		{"CRLF", "\r\n", 1 << 20, true},
		{"too long LF", "\n", 1<<20 + 1, false},
		{"too long CRLF", "\r\n", 1<<20 + 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			line := frame + strings.Repeat(" ", tc.size-len(frame)) + tc.ending
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if _, err := io.WriteString(w, line); err != nil {
					t.Fatal(err)
				}
			})
			b := DesktopBridge{
				controller: &DesktopController{},
				runOnMain:  func(f func()) { f() },
				httpClient: &http.Client{Transport: handlerTransport{handler}},
			}
			err := b.subscribe(t.Context(), "http://127.0.0.1")
			if (err == nil) != tc.valid || b.controller.runs["boundary"] != tc.valid {
				t.Fatalf("runs %v, err %v", b.controller.runs, err)
			}
		})
	}
}
