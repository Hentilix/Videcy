package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	defaultHealthTimeout = 20 * time.Second
	serverEntryRelPath   = "src/server/index.ts"
	webIndexRelPath      = "dist/web/index.html"
)

type DaemonConfig struct {
	MasterKey     *MasterKeyBootstrap
	WorkDir       string
	BunBin        string
	Port          int
	HealthTimeout time.Duration
	EntryArgs     []string
}

type Daemon struct {
	cmd      *exec.Cmd
	stderr   *tailBuffer
	stdin    io.WriteCloser
	port     int
	token    string
	done     chan struct{}
	exitErr  error
	stopping atomic.Bool
	stopOnce sync.Once
}

func newInstanceToken() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate instance token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

type tailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = t.buf[len(t.buf)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}

func PickFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, fmt.Errorf("pick free port: %w", err)
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return 0, errors.New("pick free port: unexpected listener address type")
	}
	return addr.Port, nil
}

func pickDefaultPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:3840")
	if err != nil {
		// Winsock reports WSAEADDRINUSE, or WSAEACCES for an exclusive bind.
		if errors.Is(err, syscall.EADDRINUSE) || (runtime.GOOS == "windows" &&
			(errors.Is(err, syscall.Errno(10048)) || errors.Is(err, syscall.Errno(10013)))) {
			return PickFreePort()
		}
		return 0, fmt.Errorf("probe default port: %w", err)
	}
	return 3840, ln.Close()
}

func hasServerEntry(dir string) bool {
	if dir == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(dir, filepath.FromSlash(serverEntryRelPath)))
	return err == nil && !info.IsDir()
}

func ResolveWorkDir(exePath string) (string, error) {
	if envDir := strings.TrimSpace(os.Getenv("VIDECY_CWD")); envDir != "" {
		abs, err := filepath.Abs(envDir)
		if err != nil {
			return "", fmt.Errorf("resolve VIDECY_CWD: %w", err)
		}
		if !hasServerEntry(abs) {
			return "", fmt.Errorf("VIDECY_CWD %q does not contain %s", abs, serverEntryRelPath)
		}
		return abs, nil
	}

	if cwd, err := os.Getwd(); err == nil && hasServerEntry(cwd) {
		return cwd, nil
	}

	if exePath != "" {
		dir := filepath.Dir(exePath)
		for i := 0; i < 4; i++ {
			if hasServerEntry(dir) {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}

	return "", fmt.Errorf("could not locate Videcy workspace containing %s; set VIDECY_CWD or pass -cwd", serverEntryRelPath)
}

type healthResponse struct {
	OK            bool   `json:"ok"`
	InstanceToken string `json:"instanceToken"`
}

var loopbackTransport = &http.Transport{Proxy: nil}

func newLoopbackHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{Transport: loopbackTransport, Timeout: timeout}
}

func waitForHealth(baseURL, expectedToken string, timeout time.Duration, done <-chan struct{}, exitErr func() error) error {
	healthURL := strings.TrimRight(baseURL, "/") + "/api/health"
	client := newLoopbackHTTPClient(time.Second)
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()

	checkExited := func() error {
		select {
		case <-done:
			if err := exitErr(); err != nil {
				return fmt.Errorf("daemon exited before becoming healthy: %w", err)
			}
			return errors.New("daemon exited before becoming healthy")
		default:
			return nil
		}
	}

	check := func() bool {
		resp, err := client.Get(healthURL)
		if err != nil {
			return false
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, resp.Body)
			return false
		}
		var body healthResponse
		if err := json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&body); err != nil {
			return false
		}
		if !body.OK {
			return false
		}
		if expectedToken != "" && body.InstanceToken != expectedToken {
			return false
		}
		return true
	}

	if err := checkExited(); err != nil {
		return err
	}
	if check() {
		if err := checkExited(); err != nil {
			return err
		}
		return nil
	}
	for {
		select {
		case <-done:
			if err := exitErr(); err != nil {
				return fmt.Errorf("daemon exited before becoming healthy: %w", err)
			}
			return errors.New("daemon exited before becoming healthy")
		case <-deadline.C:
			return fmt.Errorf("daemon health check timed out after %s (%s)", timeout, healthURL)
		case <-ticker.C:
			if check() {
				if err := checkExited(); err != nil {
					return err
				}
				return nil
			}
		}
	}
}

func hasWebBundle(dir string) bool {
	if dir == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(dir, filepath.FromSlash(webIndexRelPath)))
	return err == nil && !info.IsDir()
}

func ensureWebBuilt(workDir, bunBin string) error {
	if hasWebBundle(workDir) {
		return nil
	}
	cmd := exec.Command(bunBin, "run", "build")
	cmd.Dir = workDir
	configureCmd(cmd)
	stderr := &tailBuffer{max: 4096}
	cmd.Stderr = stderr
	cmd.Stdout = io.Discard
	if err := cmd.Run(); err != nil {
		if diag := stderr.String(); diag != "" {
			return fmt.Errorf("auto-build Web UI (%s run build) failed: %w\nstderr:\n%s", bunBin, err, diag)
		}
		return fmt.Errorf("auto-build Web UI (%s run build) failed: %w", bunBin, err)
	}
	if !hasWebBundle(workDir) {
		return fmt.Errorf("Web UI build completed but %s was not generated", webIndexRelPath)
	}
	return nil
}

func StartDaemon(cfg DaemonConfig) (*Daemon, error) {
	if strings.TrimSpace(cfg.WorkDir) == "" {
		return nil, errors.New("daemon WorkDir is required")
	}
	bunBin := strings.TrimSpace(cfg.BunBin)
	if bunBin == "" {
		bunBin = "bun"
	}
	resolvedBun, err := exec.LookPath(bunBin)
	if err != nil {
		return nil, fmt.Errorf("bun binary %q not found on PATH: %w", bunBin, err)
	}

	port := cfg.Port
	if port == 0 {
		port, err = pickDefaultPort()
		if err != nil {
			return nil, err
		}
	} else if port < 1 || port > 65535 {
		return nil, fmt.Errorf("invalid port: %d", port)
	}

	timeout := cfg.HealthTimeout
	if timeout <= 0 {
		timeout = defaultHealthTimeout
	}

	args := cfg.EntryArgs
	if len(args) == 0 {
		if err := ensureWebBuilt(cfg.WorkDir, resolvedBun); err != nil {
			return nil, err
		}
		args = []string{"run", serverEntryRelPath}
	}

	cmd := exec.Command(resolvedBun, args...)
	cmd.Dir = cfg.WorkDir
	configureCmd(cmd)

	token, err := newInstanceToken()
	if err != nil {
		return nil, err
	}

	portStr := strconv.Itoa(port)
	for _, item := range os.Environ() {
		name, value, _ := strings.Cut(item, "=")
		if strings.EqualFold(name, "VIDECY_DB_PATH") {
			item = "VIDECY_DB_PATH=" + strings.TrimSpace(value)
		}
		if !strings.EqualFold(name, "VIDECY_MASTER_KEY") && !strings.EqualFold(name, "VIDECY_KEY_BOOTSTRAP") {
			cmd.Env = append(cmd.Env, item)
		}
	}
	if cfg.MasterKey != nil {
		cmd.Env = append(cmd.Env, "VIDECY_KEY_BOOTSTRAP=stdin")
	}
	cmd.Env = append(cmd.Env,
		"PORT="+portStr,
		"VIDECY_PORT="+portStr,
		"VIDECY_CWD="+cfg.WorkDir,
		"VIDECY_EXIT_ON_STDIN_EOF=1",
		"VIDECY_INSTANCE_TOKEN="+token,
	)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("create daemon stdin pipe: %w", err)
	}
	stderr := &tailBuffer{max: 4096}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("start bun daemon: %w", err)
	}

	if cfg.MasterKey != nil {
		if err := writeBootstrap(stdin, cfg.MasterKey); err != nil {
			_ = stdin.Close()
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			return nil, fmt.Errorf("send master key bootstrap: %w", err)
		}
	}
	d := &Daemon{
		cmd:    cmd,
		stderr: stderr,
		stdin:  stdin,
		port:   port,
		token:  token,
		done:   make(chan struct{}),
	}
	go func() {
		d.exitErr = cmd.Wait()
		close(d.done)
	}()

	if err := waitForHealth(d.URL(), token, timeout, d.done, d.Err); err != nil {
		d.Stop()
		if diag := stderr.String(); diag != "" {
			return nil, fmt.Errorf("%w\nstderr:\n%s", err, diag)
		}
		return nil, err
	}
	return d, nil
}

func (d *Daemon) StderrTail() string {
	return d.stderr.String()
}

func (d *Daemon) URL() string {
	return fmt.Sprintf("http://127.0.0.1:%d", d.port)
}

func (d *Daemon) Port() int {
	return d.port
}

func (d *Daemon) Done() <-chan struct{} {
	return d.done
}

func (d *Daemon) Err() error {
	select {
	case <-d.done:
		return d.exitErr
	default:
		return nil
	}
}

func (d *Daemon) Stopping() bool {
	return d.stopping.Load()
}

func (d *Daemon) Stop() {
	if d == nil {
		return
	}
	d.stopOnce.Do(func() {
		d.stopping.Store(true)
		if d.stdin != nil {
			_ = d.stdin.Close()
		}
		select {
		case <-d.done:
			return
		case <-time.After(2 * time.Second):
		}
		if d.cmd != nil && d.cmd.Process != nil {
			_ = killProcessTree(d.cmd.Process.Pid)
		}
		select {
		case <-d.done:
		case <-time.After(2 * time.Second):
		}
	})
}
