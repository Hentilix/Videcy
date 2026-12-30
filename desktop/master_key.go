package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
)

type MasterKeyBootstrap struct {
	Key []byte `json:"key"`
}
type protector interface {
	Protect([]byte) ([]byte, error)
	Unprotect([]byte) ([]byte, error)
}
type systemProtector struct{}

func (systemProtector) Protect(b []byte) ([]byte, error)   { return dpapiProtect(b) }
func (systemProtector) Unprotect(b []byte) ([]byte, error) { return dpapiUnprotect(b) }
func writeBootstrap(w io.Writer, material *MasterKeyBootstrap) error {
	if len(material.Key) != 32 {
		return errors.New("invalid key length")
	}
	return json.NewEncoder(w).Encode(material)
}

func EnsureMasterKey(dataDir string, p protector) (*MasterKeyBootstrap, error) {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, err
	}
	legacy := filepath.Join(dataDir, "master.key")
	path := legacy + ".dpapi"
	plain, err := os.ReadFile(legacy)
	defer clear(plain)
	exists := err == nil
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if exists && len(plain) != 32 {
		return nil, errors.New("invalid legacy master key")
	}
	blob, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		if !exists {
			plain = make([]byte, 32)
			defer clear(plain)
			if _, err = rand.Read(plain); err != nil {
				return nil, err
			}
		}
		blob, err = p.Protect(plain)
		if err != nil {
			return nil, err
		}
		verified, err := p.Unprotect(blob)
		defer clear(verified)
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(plain, verified) {
			return nil, errors.New("master key protection verification failed")
		}
		file, err := os.CreateTemp(dataDir, ".dpapi-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(file.Name())
		_, err = file.Write(blob)
		if err == nil {
			err = file.Sync()
		}
		closeErr := file.Close()
		if err != nil || closeErr != nil {
			return nil, errors.Join(err, closeErr)
		}
		if err = os.Link(file.Name(), path); errors.Is(err, os.ErrExist) {
			blob, err = os.ReadFile(path)
		}
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	key, err := p.Unprotect(blob)
	if err != nil {
		return nil, err
	}
	if len(key) != 32 || exists && !bytes.Equal(key, plain) {
		clear(key)
		return nil, errors.New("invalid or conflicting master keys")
	}
	if exists {
		if err = os.Remove(legacy); err != nil && !errors.Is(err, os.ErrNotExist) {
			clear(key)
			return nil, err
		}
	}
	return &MasterKeyBootstrap{Key: key}, nil
}
