package main

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
)

func trayIconPNG() []byte              { return appIconPNG("default") }
func appIconPNG(variant string) []byte { icon, _ := trayIconPNGFor(variant, "original"); return icon }
func trayIconPNGFor(variant, style string) ([]byte, bool) {
	const size = 32
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	bg := color.NRGBA{R: 18, G: 24, B: 38, A: 255}
	fg := color.NRGBA{R: 56, G: 189, B: 248, A: 255}
	border := color.NRGBA{R: 51, G: 65, B: 85, A: 255}

	if variant == "slate" {
		bg = color.NRGBA{51, 65, 85, 255}
		fg = color.NRGBA{226, 232, 240, 255}
	}
	template := style == "monochrome"
	if template {
		bg = color.NRGBA{}
		border = bg
		fg = color.NRGBA{255, 255, 255, 255}
	}
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			// Rounded corners (cut 2px corners)
			if (x < 2 || x >= size-2) && (y < 2 || y >= size-2) {
				continue
			}
			if x == 0 || x == size-1 || y == 0 || y == size-1 {
				img.SetNRGBA(x, y, border)
			} else {
				img.SetNRGBA(x, y, bg)
			}
		}
	}

	// Draw a crisp geometric "V" glyph
	for y := 7; y <= 24; y++ {
		t := float64(y-7) / 17.0
		leftX := int(7 + t*8.5)
		rightX := int(24 - t*8.5)
		for dx := -1; dx <= 1; dx++ {
			img.SetNRGBA(leftX+dx, y, fg)
			img.SetNRGBA(rightX+dx, y, fg)
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes(), template
}
