package main

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

func TestDesktopWindowOptions(t *testing.T) {
	const url = "http://127.0.0.1:49152"
	opts := desktopWindowOptions(url)
	if opts.TitleBarStyle != mygo.TitleBarHidden || !opts.HideWindowButtons || opts.Frameless {
		t.Errorf("unexpected window chrome: style=%v hideButtons=%t frameless=%t",
			opts.TitleBarStyle, opts.HideWindowButtons, opts.Frameless)
	}
	if opts.URL != url || !slices.Equal(opts.Page.TrustedOrigins, []string{url}) {
		t.Errorf("expected only daemon origin %q, got URL=%q trusted=%v", url, opts.URL, opts.Page.TrustedOrigins)
	}
	for _, fragment := range []string{
		"__VIDECY_DESKTOP__", "window.mygo.window", "w.minimize()", "w.toggleMaximize()", "w.close()",
	} {
		if !strings.Contains(opts.Page.PreloadScript, fragment) {
			t.Errorf("preload script missing %q", fragment)
		}
	}
}

func TestDesktopPreflight(t *testing.T) {
	if err := preflightWebView("windows", func() bool { return false }); err == nil || !strings.Contains(err.Error(), "WebView2 Runtime") {
		t.Fatalf("missing runtime guidance: %v", err)
	}
	if err := preflightWebView("windows", func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	if err := preflightWebView("linux", nil); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopPort(t *testing.T) {
	for raw, want := range map[string]int{"": 0, " 0 ": 0, "1": 1, " 65535 ": 65535, "abc": -1, "65536": -1, "-1": -1} {
		t.Setenv("VIDECY_PORT", raw)
		got, err := parseEnvPort()
		if (want < 0) != (err != nil) || err == nil && got != want {
			t.Errorf("port %q: %d %v", raw, got, err)
		}
	}
}

func TestDesktopPaths(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := resolveExplicitWorkDir(".."); err != nil || got != root {
		t.Fatalf("cwd: %q %v", got, err)
	}
	if _, err := resolveExplicitWorkDir(t.TempDir()); err == nil {
		t.Fatal("accepted missing server entry")
	}
	for raw, want := range map[string]string{"": ".videcy", "  ": ".videcy", " :memory: ": ".videcy", ":memory:": ".videcy", " data/test.db ": "data", filepath.Join(root, "custom", "test.db"): "custom"} {
		if got := resolveDataDir(root, raw); got != filepath.Join(root, want) {
			t.Errorf("db %q: %q", raw, got)
		}
	}
}

func TestDesktopRejectsExplicitBlankWorkDir(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("VIDECY_CWD", root)
	t.Setenv("VIDECY_PORT", "0")
	t.Setenv("VIDECY_DB_PATH", filepath.Join(t.TempDir(), "test.db"))
	t.Setenv("VIDECY_BUN", filepath.Join(t.TempDir(), "missing-bun"))
	for _, arg := range []string{"-cwd=", "-cwd=   "} {
		if err := run([]string{arg}); err == nil || !strings.Contains(err.Error(), "-cwd") {
			t.Errorf("%q: expected explicit -cwd error, got %v", arg, err)
		}
	}
}
