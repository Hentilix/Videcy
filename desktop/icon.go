package main

import _ "embed"

var (
	//go:embed assets/icon-default-256.png
	iconDefault256 []byte
	//go:embed assets/icon-default-64.png
	iconDefault64 []byte
	//go:embed assets/icon-slate-256.png
	iconSlate256 []byte
	//go:embed assets/icon-slate-64.png
	iconSlate64 []byte
	//go:embed assets/icon-tray-mono-64.png
	iconTrayMono64 []byte
)

func trayIconPNG() []byte {
	icon, _ := trayIconPNGFor("default", "original")
	return icon
}

func appIconPNG(variant string) []byte {
	if variant == "slate" {
		return iconSlate256
	}
	return iconDefault256
}

func trayIconPNGFor(variant, style string) ([]byte, bool) {
	if style == "monochrome" {
		return iconTrayMono64, true
	}
	if variant == "slate" {
		return iconSlate64, false
	}
	return iconDefault64, false
}
