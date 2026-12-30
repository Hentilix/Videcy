package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPickFreePort(t *testing.T) {
	port, err := PickFreePort()
	if err != nil {
		t.Fatalf("PickFreePort failed: %v", err)
	}
	if port < 1 || port > 65535 {
		t.Fatalf("unexpected port: %d", port)
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatalf("could not bind returned port %d: %v", port, err)
	}
	_ = ln.Close()
}

func TestDefaultDaemonPortPrefers3840(t *testing.T) {
	port, err := pickDefaultPort()
	if err != nil {
		t.Fatal(err)
	}
	if port != 3840 {
		t.Fatalf("default port = %d, want 3840", port)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:3840")
	if err != nil {
		t.Fatalf("preferred port was not released: %v", err)
	}
	_ = ln.Close()
}

func TestDefaultDaemonPortFallsBackWhenOccupied(t *testing.T) {
	occupied, err := net.Listen("tcp", "127.0.0.1:3840")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	port, err := pickDefaultPort()
	if err != nil {
		t.Fatal(err)
	}
	if port == 3840 || port == 0 {
		t.Fatalf("invalid fallback port: %d", port)
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatalf("fallback port was not available: %v", err)
	}
	_ = ln.Close()
}

func TestResolveWorkDir(t *testing.T) {
	root := t.TempDir()
	entry := filepath.Join(root, "src", "server", "index.ts")
	if err := os.MkdirAll(filepath.Dir(entry), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("export {};"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Run("VIDECY_CWD valid", func(t *testing.T) {
		t.Setenv("VIDECY_CWD", root)
		got, err := ResolveWorkDir("")
		if err != nil {
			t.Fatalf("ResolveWorkDir failed: %v", err)
		}
		if got != root {
			t.Fatalf("got %q, want %q", got, root)
		}
	})

	t.Run("VIDECY_CWD invalid returns error", func(t *testing.T) {
		t.Setenv("VIDECY_CWD", t.TempDir())
		if _, err := ResolveWorkDir(""); err == nil {
			t.Fatal("expected error for invalid VIDECY_CWD")
		}
	})

	t.Run("exePath parent discovery", func(t *testing.T) {
		t.Setenv("VIDECY_CWD", "")
		origWD, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		emptyWD := t.TempDir()
		if err := os.Chdir(emptyWD); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chdir(origWD) })

		exePath := filepath.Join(root, "desktop", "videcy-desktop.exe")
		got, err := ResolveWorkDir(exePath)
		if err != nil {
			t.Fatalf("ResolveWorkDir from exePath failed: %v", err)
		}
		if got != root {
			t.Fatalf("got %q, want %q", got, root)
		}
	})
}

func TestWaitForHealth(t *testing.T) {
	t.Run("succeeds after transient 503 with matching token", func(t *testing.T) {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/health" {
				http.NotFound(w, r)
				return
			}
			if calls.Add(1) < 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"instanceToken":"expected-tok"}`))
		}))
		defer srv.Close()

		done := make(chan struct{})
		if err := waitForHealth(srv.URL, "expected-tok", 3*time.Second, done, func() error { return nil }); err != nil {
			t.Fatalf("waitForHealth failed: %v", err)
		}
	})

	t.Run("rejects stale instance with mismatched token", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"instanceToken":"stale-other-tok"}`))
		}))
		defer srv.Close()

		done := make(chan struct{})
		err := waitForHealth(srv.URL, "expected-tok", 300*time.Millisecond, done, func() error { return nil })
		if err == nil || !strings.Contains(err.Error(), "timed out") {
			t.Fatalf("expected timeout when token mismatches, got: %v", err)
		}
	})

	t.Run("times out when unhealthy", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()

		done := make(chan struct{})
		err := waitForHealth(srv.URL, "tok", 300*time.Millisecond, done, func() error { return nil })
		if err == nil || !strings.Contains(err.Error(), "timed out") {
			t.Fatalf("expected timeout error, got: %v", err)
		}
	})

	t.Run("fails fast on early process exit even if stale server returns 200", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"instanceToken":"expected-tok"}`))
		}))
		defer srv.Close()

		done := make(chan struct{})
		close(done)

		err := waitForHealth(srv.URL, "expected-tok", 5*time.Second, done, func() error {
			return fmt.Errorf("exit status 1")
		})
		if err == nil || !strings.Contains(err.Error(), "exited before becoming healthy") {
			t.Fatalf("expected early exit error, got: %v", err)
		}
	})
}

func TestStartDaemonAndStop(t *testing.T) {
	if _, err := exec.LookPath("bun"); err != nil {
		t.Skip("bun not found on PATH")
	}

	mockScript := `
const port = Number(process.env.PORT);
const token = process.env.VIDECY_INSTANCE_TOKEN;
const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req) {
    if (new URL(req.url).pathname === "/api/health") {
      return Response.json({ ok: true, instanceToken: token });
    }
    return new Response("not found", { status: 404 });
  },
});
if (process.env.VIDECY_EXIT_ON_STDIN_EOF === "1") {
  process.stdin.resume();
  process.stdin.once("end", () => { server.stop(); process.exit(0); });
  process.stdin.once("close", () => { server.stop(); process.exit(0); });
}
`
	d, err := StartDaemon(DaemonConfig{
		WorkDir:       t.TempDir(),
		HealthTimeout: 5 * time.Second,
		EntryArgs:     []string{"-e", mockScript},
	})
	if err != nil {
		t.Fatalf("StartDaemon failed: %v", err)
	}

	resp, err := http.Get(d.URL() + "/api/health")
	if err != nil {
		d.Stop()
		t.Fatalf("GET /api/health failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		d.Stop()
		t.Fatalf("unexpected health status: %d", resp.StatusCode)
	}

	if d.Stopping() {
		d.Stop()
		t.Fatal("expected Stopping() to be false before Stop()")
	}

	d.Stop()
	// Calling Stop a second time must be idempotent.
	d.Stop()

	if !d.Stopping() {
		t.Fatal("expected Stopping() to be true after Stop()")
	}
	select {
	case <-d.Done():
	default:
		t.Fatal("expected Done() channel to be closed after Stop()")
	}

	if _, err := http.Get(d.URL() + "/api/health"); err == nil {
		t.Fatal("expected daemon to be unreachable after Stop()")
	}
}

func TestStartDaemonRejectsOccupiedPortWithStaleHealth(t *testing.T) {
	if _, err := exec.LookPath("bun"); err != nil {
		t.Skip("bun not found on PATH")
	}

	stale := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"instanceToken":"stale-existing-instance"}`))
	}))
	defer stale.Close()

	occupiedPort := stale.Listener.Addr().(*net.TCPAddr).Port
	mockScript := `
const port = Number(process.env.PORT);
Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch() { return Response.json({ ok: true, instanceToken: process.env.VIDECY_INSTANCE_TOKEN }); },
});
`
	d, err := StartDaemon(DaemonConfig{
		WorkDir:       t.TempDir(),
		Port:          occupiedPort,
		HealthTimeout: 3 * time.Second,
		EntryArgs:     []string{"-e", mockScript},
	})
	if err == nil {
		d.Stop()
		t.Fatalf("expected StartDaemon to fail on occupied port %d, but it succeeded", occupiedPort)
	}
}

func TestDaemonRuntimeCrashClosesDoneWithoutStopping(t *testing.T) {
	if _, err := exec.LookPath("bun"); err != nil {
		t.Skip("bun not found on PATH")
	}

	mockScript := `
const port = Number(process.env.PORT);
const token = process.env.VIDECY_INSTANCE_TOKEN;
const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req) {
    if (new URL(req.url).pathname === "/api/health") {
      setTimeout(() => {
        server.stop();
        console.error("RUNTIME_CRASH");
        process.exit(3);
      }, 150);
      return Response.json({ ok: true, instanceToken: token });
    }
    return new Response("not found", { status: 404 });
  },
});

`
	d, err := StartDaemon(DaemonConfig{
		WorkDir:       t.TempDir(),
		HealthTimeout: 5 * time.Second,
		EntryArgs:     []string{"-e", mockScript},
	})
	if err != nil {
		t.Fatalf("StartDaemon failed: %v", err)
	}
	defer d.Stop()

	select {
	case <-d.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for crashed daemon Done() notification")
	}

	if d.Stopping() {
		t.Fatal("expected Stopping() to be false after unexpected crash")
	}
	if d.Err() == nil {
		t.Fatal("expected non-nil Err() after exit(3)")
	}
	if !strings.Contains(d.StderrTail(), "RUNTIME_CRASH") {
		t.Fatal("missing runtime stderr")
	}
}

func TestStartDaemonSurfacesStderrOnCrash(t *testing.T) {
	if _, err := exec.LookPath("bun"); err != nil {
		t.Skip("bun not found on PATH")
	}

	_, err := StartDaemon(DaemonConfig{
		WorkDir:       t.TempDir(),
		HealthTimeout: 3 * time.Second,
		EntryArgs:     []string{"-e", `console.error("BOOM_DIAGNOSTIC"); process.exit(2);`},
	})
	if err == nil {
		t.Fatal("expected StartDaemon to fail on crashing child")
	}
	if !strings.Contains(err.Error(), "BOOM_DIAGNOSTIC") {
		t.Fatalf("expected stderr diagnostic in error, got: %v", err)
	}
}

func TestEnsureWebBuiltSkipsWhenPresent(t *testing.T) {
	root := t.TempDir()
	indexPath := filepath.Join(root, "dist", "web", "index.html")
	if err := os.MkdirAll(filepath.Dir(indexPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, []byte("<!doctype html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Should succeed without invoking bun when dist/web/index.html already exists.
	if err := ensureWebBuilt(root, "/nonexistent-bun-binary"); err != nil {
		t.Fatalf("expected ensureWebBuilt to skip when bundle exists, got: %v", err)
	}
}

func TestLoopbackClient(t *testing.T) {
	client := newLoopbackHTTPClient(time.Second)
	tr, ok := client.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil || client.Timeout != time.Second {
		t.Fatal("loopback transport must bypass proxies and honor timeout")
	}
}

func TestDaemonBootstrapAndEOF(t *testing.T) {
	dir := t.TempDir()
	entry, err := filepath.Abs("../src/server/index.ts")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("VIDECY_DB_PATH", filepath.Join(dir, "test.db"))
	t.Setenv("VIDECY_PLUGINS_DIR", filepath.Join(dir, "plugins"))
	if err := os.Mkdir(filepath.Join(dir, "plugins"), 0700); err != nil {
		t.Fatal(err)
	}
	key, err := EnsureMasterKey(dir, testProtector{})
	if err != nil {
		t.Fatal(err)
	}
	defer clear(key.Key)
	d, err := StartDaemon(DaemonConfig{WorkDir: dir, MasterKey: key, EntryArgs: []string{"run", entry}})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Stop()
	resp, err := newLoopbackHTTPClient(3 * time.Second).Get(d.URL() + "/api/settings")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var settings struct {
		SecretStorage struct {
			Backend string
			Ready   bool
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&settings); err != nil {
		t.Fatal(err)
	}
	if settings.SecretStorage.Backend != "dpapi" || !settings.SecretStorage.Ready {
		t.Fatal("stdin bootstrap failed")
	}
	d.Stop()
	select {
	case <-d.Done():
		if err := d.Err(); err != nil {
			t.Fatalf("EOF shutdown: %v", err)
		}
	default:
		t.Fatal("still running after EOF")
	}
}

func TestDaemonMemoryDatabase(t *testing.T) {
	dir := t.TempDir()
	entry, err := filepath.Abs("../src/server/index.ts")
	if err != nil {
		t.Fatal(err)
	}
	plugins := filepath.Join(dir, "plugins")
	if err := os.Mkdir(plugins, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VIDECY_PLUGINS_DIR", plugins)
	t.Setenv("VIDECY_DB_PATH", " :memory: ")
	d, err := StartDaemon(DaemonConfig{WorkDir: dir, EntryArgs: []string{"run", entry}})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Stop()
	for _, path := range []string{":memory:", ".videcy/videcy.db", "master.key"} {
		if _, err := os.Stat(filepath.Join(dir, path)); !os.IsNotExist(err) {
			t.Fatalf("unexpected disk state for %q: %v", path, err)
		}
	}
	resp, err := newLoopbackHTTPClient(3*time.Second).Post(d.URL()+"/api/system/open-log-folder", "application/json", strings.NewReader(`{"dryRun":true}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result struct {
		OK, Spawned bool
		Path        string
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || !result.OK || result.Spawned || result.Path != filepath.Join(dir, ".videcy", "logs") {
		t.Fatalf("unexpected logs response: %+v", result)
	}
	var opened string
	bridge := DesktopBridge{logDir: filepath.Join(resolveDataDir(dir, os.Getenv("VIDECY_DB_PATH")), "logs"), openPath: func(path string) error { opened = path; return nil }}
	if err := bridge.OpenPath(result.Path); err != nil || opened != result.Path {
		t.Fatalf("bridge rejected daemon logs: %q %v", opened, err)
	}
}
