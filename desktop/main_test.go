package main

import (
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
