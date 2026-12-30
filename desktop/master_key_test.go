package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

type testProtector struct{}

func (testProtector) Protect(b []byte) ([]byte, error) { return append([]byte("protected"), b...), nil }
func (testProtector) Unprotect(b []byte) ([]byte, error) {
	if !bytes.HasPrefix(b, []byte("protected")) {
		return nil, errors.New("locked")
	}
	// DPAPI returns a new buffer that can be cleared independently.
	return bytes.Clone(b[9:]), nil
}
func TestMasterKey(t *testing.T) {
	for _, legacy := range []bool{true, false} {
		dir := t.TempDir()
		path := filepath.Join(dir, "master.key")
		old := bytes.Repeat([]byte{19}, 32)
		if legacy {
			if err := os.WriteFile(path, old, 0600); err != nil {
				t.Fatal(err)
			}
		}
		key, err := EnsureMasterKey(dir, testProtector{})
		if err != nil || len(key.Key) != 32 || legacy && !bytes.Equal(key.Key, old) {
			t.Fatal("key creation or upgrade", err)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("plaintext key remained")
		}
		next, err := EnsureMasterKey(dir, testProtector{})
		if err != nil || !bytes.Equal(key.Key, next.Key) {
			t.Fatal("changed key", err)
		}
		var pipe bytes.Buffer
		if err := writeBootstrap(&pipe, key); err != nil {
			t.Fatal(err)
		}
		var got MasterKeyBootstrap
		if !bytes.HasSuffix(pipe.Bytes(), []byte("\n")) || json.Unmarshal(pipe.Bytes(), &got) != nil || !bytes.Equal(got.Key, key.Key) {
			t.Fatal("bootstrap framing")
		}
		if err := os.WriteFile(path+".dpapi", []byte("bad"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := EnsureMasterKey(dir, testProtector{}); err == nil {
			t.Fatal("corrupt key accepted")
		}
		if b, _ := os.ReadFile(path + ".dpapi"); string(b) != "bad" {
			t.Fatal("overwrote damaged file")
		}
	}
}

func TestSystemProtector(t *testing.T) {
	raw := bytes.Repeat([]byte{17}, 32)
	blob, err := dpapiProtect(raw)
	if runtime.GOOS != "windows" {
		if err == nil {
			t.Fatal("DPAPI unexpectedly available")
		}
		if _, err := dpapiUnprotect(raw); err == nil {
			t.Fatal("DPAPI unexpectedly available")
		}
		return
	}
	if err != nil || bytes.Equal(blob, raw) {
		t.Fatal("DPAPI protection failed", err)
	}
	restored, err := dpapiUnprotect(blob)
	if err != nil || !bytes.Equal(restored, raw) {
		t.Fatal("DPAPI round trip failed", err)
	}
	blob[len(blob)-1] ^= 1
	if _, err := dpapiUnprotect(blob); err == nil {
		t.Fatal("accepted altered blob")
	}
}

// Hold both callers after their initial read so both attempt to publish.
type racingProtector struct {
	testProtector
	ready  chan struct{}
	resume chan struct{}
}

func (p racingProtector) Protect(b []byte) ([]byte, error) {
	p.ready <- struct{}{}
	<-p.resume
	return p.testProtector.Protect(b)
}

func TestMasterKeyConcurrentCreation(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		dir := t.TempDir()
		if legacy {
			if err := os.WriteFile(filepath.Join(dir, "master.key"), bytes.Repeat([]byte{42}, 32), 0600); err != nil {
				t.Fatal(err)
			}
		}
		p := racingProtector{ready: make(chan struct{}, 2), resume: make(chan struct{})}
		type result struct {
			key *MasterKeyBootstrap
			err error
		}
		results := make(chan result, 2)
		for range 2 {
			go func() { k, err := EnsureMasterKey(dir, p); results <- result{k, err} }()
		}
		for range 2 {
			select {
			case <-p.ready:
			case early := <-results:
				close(p.resume)
				t.Fatalf("unexpected early return: %v", early.err)
			}
		}
		close(p.resume)
		a, b := <-results, <-results
		saved, err := EnsureMasterKey(dir, testProtector{})
		if a.err != nil || b.err != nil || err != nil {
			t.Fatalf("creation: %v, %v; reopen: %v", a.err, b.err, err)
		}
		if bytes.Equal(saved.Key, make([]byte, 32)) {
			t.Fatal("published a cleared key")
		}
		if !bytes.Equal(a.key.Key, saved.Key) || !bytes.Equal(b.key.Key, saved.Key) {
			t.Fatal("creators did not agree with published key")
		}
	}
}
