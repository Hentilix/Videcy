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

func TestMonochromeForeground(t *testing.T) {
	for _, variant := range []string{"default", "slate"} {
		data, _ := trayIconPNGFor(variant, "monochrome")
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		visible := 0
		for p := range img.Bounds().Dy() {
			for q := range img.Bounds().Dx() {
				r, g, b, a := img.At(q, p).RGBA()
				if a > 0 {
					visible++
					if r != 0 || g != 0 || b != 0 {
						t.Fatalf("%s: nonblack template at %d,%d", variant, q, p)
					}
				}
			}
		}
		if visible == 0 {
			t.Fatal("empty template")
		}
	}
}
