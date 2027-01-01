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
	if _, err := png.Decode(bytes.NewReader(trayIconPNG())); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"default", "slate"} {
		appImg, err := png.Decode(bytes.NewReader(appIconPNG(v)))
		if err != nil {
			t.Fatal(err)
		}
		if b := appImg.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
			t.Fatalf("%s app icon bounds = %v, want 256x256", v, b)
		}
		if _, _, _, a := appImg.At(0, 0).RGBA(); a != 0 {
			t.Fatalf("%s app icon corner not transparent: alpha=%d", v, a)
		}
		for _, style := range []string{"original", "monochrome"} {
			icon, template := trayIconPNGFor(v, style)
			if template != (style == "monochrome") {
				t.Fatal("wrong template")
			}
			trayImg, err := png.Decode(bytes.NewReader(icon))
			if err != nil {
				t.Fatal(err)
			}
			if b := trayImg.Bounds(); b.Dx() != 64 || b.Dy() != 64 {
				t.Fatalf("%s/%s tray icon bounds = %v, want 64x64", v, style, b)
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
