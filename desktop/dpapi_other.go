//go:build !windows

package main

import "errors"

var errDPAPIUnsupported = errors.New("DPAPI requires Windows")

func dpapiProtect([]byte) ([]byte, error)   { return nil, errDPAPIUnsupported }
func dpapiUnprotect([]byte) ([]byte, error) { return nil, errDPAPIUnsupported }
