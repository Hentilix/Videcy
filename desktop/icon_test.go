package main

import (
	"bytes"
	"image/png"
	"testing"
)

func TestDesktopIcons(t *testing.T) {
	if bytes.Equal(appIconPNG("default"), appIconPNG("slate")) {
		t.Fatal("identical variants")
	}
	for _, v := range []string{"default", "slate"} {
		for _, style := range []string{"original", "monochrome"} {
			icon, template := trayIconPNGFor(v, style)
			if template != (style == "monochrome") {
				t.Fatal("wrong template")
			}
			if _, err := png.Decode(bytes.NewReader(icon)); err != nil {
				t.Fatal(err)
			}
		}
	}
}
