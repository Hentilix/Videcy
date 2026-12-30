//go:build windows

package main

import (
	"errors"
	"runtime"
	"syscall"
	"unsafe"
)

var crypt32 = syscall.NewLazyDLL("crypt32.dll")
var localFree = syscall.NewLazyDLL("kernel32.dll").NewProc("LocalFree")

const cryptProtectUIForbidden = 1

type dataBlob struct {
	Size uint32
	Data *byte
}

func dpapiProtect(b []byte) ([]byte, error)   { return dpapi(crypt32.NewProc("CryptProtectData"), b) }
func dpapiUnprotect(b []byte) ([]byte, error) { return dpapi(crypt32.NewProc("CryptUnprotectData"), b) }
func dpapi(proc *syscall.LazyProc, b []byte) ([]byte, error) {
	if len(b) == 0 {
		return nil, errors.New("empty DPAPI input")
	}
	entropy := []byte("videcy-master-key-v1")
	in := dataBlob{uint32(len(b)), &b[0]}
	salt := dataBlob{uint32(len(entropy)), &entropy[0]}
	var out dataBlob
	ok, _, err := proc.Call(uintptr(unsafe.Pointer(&in)), 0, uintptr(unsafe.Pointer(&salt)), 0, 0, cryptProtectUIForbidden, uintptr(unsafe.Pointer(&out)))
	runtime.KeepAlive(b)
	runtime.KeepAlive(entropy)
	runtime.KeepAlive(in)
	runtime.KeepAlive(salt)
	if ok == 0 {
		return nil, err
	}
	if out.Data != nil {
		defer localFree.Call(uintptr(unsafe.Pointer(out.Data)))
	} else {
		return nil, errors.New("empty DPAPI output")
	}
	result := unsafe.Slice(out.Data, out.Size)
	defer clear(result)
	return append([]byte(nil), result...), nil
}
