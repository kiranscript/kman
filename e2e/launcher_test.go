package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func launcherHTTPClient(t *testing.T, port string) *http.Client {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	dialAddr := net.JoinHostPort("127.0.0.1", port)
	return &http.Client{
		Jar: jar,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(dctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(dctx, network, dialAddr)
			},
		},
	}
}

func stopProcess(t *testing.T, cmd *exec.Cmd, exited <-chan struct{}, exitErr *error) {
	t.Helper()
	if runtime.GOOS == "windows" {
		_ = cmd.Process.Kill()
		<-exited
		return
	}
	if err := cmd.Process.Signal(syscall.SIGINT); err != nil {
		_ = cmd.Process.Kill()
	}
	select {
	case <-exited:
		if *exitErr != nil {
			t.Errorf("process exited with %v", *exitErr)
		}
	case <-time.After(15 * time.Second):
		_ = cmd.Process.Kill()
		<-exited
		t.Fatal("process did not exit on SIGINT")
	}
}

func freeTwoPorts(t *testing.T) (int, int) {
	t.Helper()
	return freePort(t), freePort(t)
}

func TestBinaryPlainKmanFreshAutoInitAndAlreadyRunning(t *testing.T) {
	t.Parallel()
	notInContainer(t)

	proxyPort, adminPort := freeTwoPorts(t)
	h := newHome(t).with(
		fmt.Sprintf("KMAN_PROXY_LISTEN=127.0.0.1:%d", proxyPort),
		fmt.Sprintf("KMAN_ADMIN_LISTEN=127.0.0.1:%d", adminPort),
	)

	cmd := h.command("--no-open")
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var errBuf bytes.Buffer
	var errMu sync.Mutex
	cmd.Stderr = &lockedBuffer{mu: &errMu, b: &errBuf}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	exited := make(chan struct{})
	var exitErr error
	var outMu sync.Mutex
	var outBuf strings.Builder
	setupRe := regexp.MustCompile(`http://kman\.localhost:` + fmt.Sprint(adminPort) + `/ui/setup/\S+`)
	setupURLCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdoutPipe)
		for sc.Scan() {
			line := sc.Text()
			outMu.Lock()
			outBuf.WriteString(line + "\n")
			outMu.Unlock()
			if m := setupRe.FindString(line); m != "" {
				select {
				case setupURLCh <- m:
				default:
				}
			}
		}
		exitErr = cmd.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		<-exited
	})

	var setupURL string
	select {
	case setupURL = <-setupURLCh:
	case <-exited:
		errMu.Lock()
		es := errBuf.String()
		errMu.Unlock()
		t.Fatalf("plain kman exited early (%v):\n%s", exitErr, es)
	case <-time.After(30 * time.Second):
		errMu.Lock()
		es := errBuf.String()
		errMu.Unlock()
		t.Fatalf("plain kman did not print setup URL in 30 s:\n%s", es)
	}

	// Verify files were auto-initialized at the default config & data locations.
	if _, err := os.Stat(filepath.Join(h.configDir(), "kman.yaml")); err != nil {
		t.Errorf("missing auto-inited kman.yaml: %v", err)
	}
	keyPath := filepath.Join(h.configDir(), "master.key")
	keyInfo, err := os.Stat(keyPath)
	if err != nil {
		t.Errorf("missing auto-inited master.key: %v", err)
	} else if runtime.GOOS != "windows" && keyInfo.Mode().Perm() != 0o600 {
		t.Errorf("master.key mode = %o, want 0600", keyInfo.Mode().Perm())
	}
	if _, err := os.Stat(filepath.Join(h.dataDir(), "kman.db")); err != nil {
		t.Errorf("missing auto-inited kman.db: %v", err)
	}

	// Second plain `kman` call while running opens /ui/ cleanly and exits 0 without binding conflict.
	out2, err2, code2 := h.run(t)
	wantDash := fmt.Sprintf("http://kman.localhost:%d/ui/", adminPort)
	if code2 != 0 || !strings.Contains(out2, wantDash) || strings.Contains(out2, "/ui/setup/") {
		t.Fatalf("second plain kman exited %d:\nstdout=%s\nstderr=%s", code2, out2, err2)
	}

	// Finish onboarding via /ui/api/auth/setup/<token> and call authenticated UI API.
	u, err := url.Parse(setupURL)
	if err != nil {
		t.Fatal(err)
	}
	tok := strings.TrimPrefix(u.Path, "/ui/setup/")
	client := launcherHTTPClient(t, fmt.Sprint(adminPort))
	origin := fmt.Sprintf("http://kman.localhost:%d", adminPort)
	resp, err := client.Post(origin+"/ui/api/auth/setup/"+tok, "application/json",
		strings.NewReader(`{"password":"launch-operator-pass-123"}`))
	if err != nil {
		t.Fatalf("POST setup: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST setup = %d: %s", resp.StatusCode, body)
	}
	keysResp, err := client.Get(origin + "/ui/api/v1/keys")
	if err != nil {
		t.Fatalf("GET /ui/api/v1/keys: %v", err)
	}
	keysResp.Body.Close()
	if keysResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/v1/keys = %d, want 200", keysResp.StatusCode)
	}

	stopProcess(t, cmd, exited, &exitErr)
}

type lockedBuffer struct {
	mu *sync.Mutex
	b  *bytes.Buffer
}

func (w *lockedBuffer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func TestBinaryServeAutoInitEnvAndV031Upgrade(t *testing.T) {
	t.Parallel()

	t.Run("serve auto-init from KMAN_MASTER_KEY", func(t *testing.T) {
		proxyPort, adminPort := freeTwoPorts(t)
		keyHome := newHome(t)
		masterKeyOut, _ := keyHome.mustRun(t, "keygen")
		masterKey := strings.TrimSpace(masterKeyOut)
		h := newHome(t).with(
			"KMAN_MASTER_KEY="+masterKey,
			fmt.Sprintf("KMAN_PROXY_LISTEN=127.0.0.1:%d", proxyPort),
			fmt.Sprintf("KMAN_ADMIN_LISTEN=127.0.0.1:%d", adminPort),
		)
		s := h.serve(t)
		defer stopServer(t, s)

		logs := s.logs.String()
		if !strings.Contains(logs, `msg="auto-initialized kman install"`) {
			t.Errorf("missing auto-init log:\n%s", logs)
		}
		if !strings.Contains(logs, `msg="dashboard setup required"`) || !strings.Contains(logs, "/ui/setup/") {
			t.Errorf("missing setup URL log:\n%s", logs)
		}
		rawCfg, err := os.ReadFile(filepath.Join(h.configDir(), "kman.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(rawCfg), "key_source: env") {
			t.Errorf("kman.yaml does not record key_source: env:\n%s", rawCfg)
		}

		client := launcherHTTPClient(t, fmt.Sprint(adminPort))
		resp, err := client.Get(fmt.Sprintf("http://kman.localhost:%d/ui/api/auth/status", adminPort))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		var st struct {
			NeedsSetup bool `json:"needs_setup"`
		}
		if err := json.Unmarshal(raw, &st); err != nil || !st.NeedsSetup {
			t.Fatalf("unexpected auth status (%v): %s", err, raw)
		}
	})

	t.Run("v0.3.1 fixture upgrade emits setup URL and preserves keys", func(t *testing.T) {
		h := newHome(t)
		cfgDir := h.configDir()
		dataDir := h.dataDir()
		if err := os.MkdirAll(cfgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		rawDB, err := os.ReadFile(filepath.Join("..", "internal", "store", "fixtures", "v0.3.1.db"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dataDir, "kman.db"), rawDB, 0o600); err != nil {
			t.Fatal(err)
		}
		rawKey, err := os.ReadFile(filepath.Join("..", "internal", "store", "fixturegen", "test-master.key"))
		if err != nil {
			t.Fatal(err)
		}
		keyPath := filepath.Join(cfgDir, "master.key")
		if err := os.WriteFile(keyPath, rawKey, 0o600); err != nil {
			t.Fatal(err)
		}
		proxyPort, adminPort := freeTwoPorts(t)
		cfgYAML := fmt.Sprintf("data_dir: %s\nkey_source: file\nmaster_key_file: %s\nproxy_listen: 127.0.0.1:%d\nadmin_listen: 127.0.0.1:%d\n",
			dataDir, keyPath, proxyPort, adminPort)
		if err := os.WriteFile(filepath.Join(cfgDir, "kman.yaml"), []byte(cfgYAML), 0o600); err != nil {
			t.Fatal(err)
		}

		s := h.serve(t)
		defer stopServer(t, s)

		m := regexp.MustCompile(`url=(http://kman\.localhost:\d+/ui/setup/\S+)`).FindStringSubmatch(s.logs.String())
		if m == nil {
			t.Fatalf("upgraded v0.3.1 server did not emit setup URL:\n%s", s.logs)
		}
		u, err := url.Parse(m[1])
		if err != nil {
			t.Fatal(err)
		}
		tok := strings.TrimPrefix(u.Path, "/ui/setup/")
		client := launcherHTTPClient(t, u.Port())
		origin := fmt.Sprintf("http://kman.localhost:%s", u.Port())

		resp, err := client.Post(origin+"/ui/api/auth/setup/"+tok, "application/json",
			strings.NewReader(`{"password":"upgraded-v031-pass-123"}`))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST setup on upgraded DB = %d: %s", resp.StatusCode, body)
		}
		keysResp, err := client.Get(origin + "/ui/api/v1/keys")
		if err != nil {
			t.Fatal(err)
		}
		keysBody, _ := io.ReadAll(keysResp.Body)
		keysResp.Body.Close()
		if keysResp.StatusCode != http.StatusOK || !strings.Contains(string(keysBody), `"keys"`) {
			t.Fatalf("GET /ui/api/v1/keys after v0.3.1 upgrade = %d: %s", keysResp.StatusCode, keysBody)
		}
	})
}

func TestBinaryResetPasswordConcurrentAndStopped(t *testing.T) {
	t.Parallel()
	notInContainer(t)

	proxyPort, adminPort := freeTwoPorts(t)
	h := newHome(t)
	if err := os.MkdirAll(h.configDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	mk, _ := h.mustRun(t, "keygen")
	mkPath := filepath.Join(h.configDir(), "master.key")
	if err := os.WriteFile(mkPath, []byte(mk), 0o600); err != nil {
		t.Fatal(err)
	}
	s := h.with(
		"KMAN_MASTER_KEY_FILE="+mkPath,
		"KMAN_DATA_DIR="+h.dataDir(),
		fmt.Sprintf("KMAN_PROXY_LISTEN=127.0.0.1:%d", proxyPort),
		fmt.Sprintf("KMAN_ADMIN_LISTEN=127.0.0.1:%d", adminPort),
	).serve(t)

	origin := fmt.Sprintf("http://kman.localhost:%d", adminPort)
	setupMatch := regexp.MustCompile(`url=(http://kman\.localhost:\d+/ui/setup/\S+)`).FindStringSubmatch(s.logs.String())
	if setupMatch == nil {
		t.Fatalf("missing setup URL in logs:\n%s", s.logs)
	}
	u1, _ := url.Parse(setupMatch[1])
	tok1 := strings.TrimPrefix(u1.Path, "/ui/setup/")
	oldClient := launcherHTTPClient(t, fmt.Sprint(adminPort))
	resp, err := oldClient.Post(origin+"/ui/api/auth/setup/"+tok1, "application/json",
		strings.NewReader(`{"password":"initial-operator-pass-1"}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initial setup = %d", resp.StatusCode)
	}

	// Run reset-password while kman serve is running concurrently (WAL mode).
	out, errOut, code := h.run(t, "reset-password", "--config-dir", h.configDir())
	if code != 0 {
		t.Fatalf("kman reset-password while running exited %d:\n%s%s", code, out, errOut)
	}
	resetMatch := regexp.MustCompile(`http://kman\.localhost:\d+/ui/setup/\S+`).FindString(out)
	if resetMatch == "" {
		t.Fatalf("unexpected reset-password output %q", out)
	}
	u2, err := url.Parse(resetMatch)
	if err != nil || !strings.HasPrefix(u2.Path, "/ui/setup/") {
		t.Fatalf("unexpected reset URL %q", resetMatch)
	}
	tok2 := strings.TrimPrefix(u2.Path, "/ui/setup/")

	newClient := launcherHTTPClient(t, fmt.Sprint(adminPort))
	r2, err := newClient.Post(origin+"/ui/api/auth/setup/"+tok2, "application/json",
		strings.NewReader(`{"password":"rotated-operator-pass-2"}`))
	if err != nil {
		t.Fatal(err)
	}
	r2Body, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("POST reset setup = %d: %s", r2.StatusCode, r2Body)
	}

	// Old session must have been revoked when the reset completed.
	oldCheck, err := oldClient.Get(origin + "/ui/api/v1/keys")
	if err != nil {
		t.Fatal(err)
	}
	oldCheck.Body.Close()
	if oldCheck.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old session after reset = %d, want 401", oldCheck.StatusCode)
	}

	// Stop server and mint another reset token while stopped.
	stopServer(t, s)
	out3, errOut3, code3 := h.run(t, "reset-password", "--config-dir", h.configDir())
	if code3 != 0 || !strings.Contains(out3, "/ui/setup/") {
		t.Fatalf("kman reset-password while stopped exited %d:\n%s%s", code3, out3, errOut3)
	}
}

func TestBinaryServiceLifecycleWithMockSystemctl(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("mock systemctl harness runs on Linux")
	}
	t.Parallel()
	notInContainer(t)

	h := installed(t)
	binDir := filepath.Join(h.root, "mockbin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(h.root, "systemctl.log")
	script := fmt.Sprintf("#!/bin/sh\necho \"$*\" >> %q\nexit 0\n", logFile)
	if err := os.WriteFile(filepath.Join(binDir, "systemctl"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	sh := h.with("PATH=" + binDir + ":" + os.Getenv("PATH"))
	if out, errOut, code := sh.run(t, "service", "install", "--config-dir", h.configDir()); code != 0 {
		t.Fatalf("service install exited %d:\n%s%s", code, out, errOut)
	}
	unitPath := filepath.Join(h.root, "HOME", ".config", "systemd", "user", "kman.service")
	if _, err := os.Stat(unitPath); err != nil {
		t.Fatalf("expected user systemd unit at %s: %v", unitPath, err)
	}
	for _, action := range []string{"status", "stop", "start", "uninstall"} {
		if out, errOut, code := sh.run(t, "service", action, "--config-dir", h.configDir()); code != 0 {
			t.Fatalf("service %s exited %d:\n%s%s", action, code, out, errOut)
		}
	}
	if _, err := os.Stat(unitPath); !os.IsNotExist(err) {
		t.Errorf("service uninstall left unit behind at %s", unitPath)
	}
	recorded, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"--user daemon-reload",
		"--user enable kman.service",
		"--user status --no-pager kman.service",
		"--user stop kman.service",
		"--user start kman.service",
		"--user disable --now kman.service",
	} {
		if !strings.Contains(string(recorded), want) {
			t.Errorf("recorded systemctl calls missing %q:\n%s", want, recorded)
		}
	}
}
