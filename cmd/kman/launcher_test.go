package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

func reserveFreeLoopbackAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	return addr
}

func TestPlainKmanAutoInitializesOpensSetupAndSecondInvocationOpensUI(t *testing.T) {
	root := t.TempDir()
	proxyAddr := reserveFreeLoopbackAddr(t)
	adminAddr := reserveFreeLoopbackAddr(t)
	env := map[string]string{
		"HOME":            root,
		"XDG_CONFIG_HOME": filepath.Join(root, "cfg"),
		"XDG_DATA_HOME":   filepath.Join(root, "data"),
		"APPDATA":         filepath.Join(root, "cfg"),
		"LOCALAPPDATA":    filepath.Join(root, "data"),
		proxyListenEnv:    proxyAddr,
		adminListenEnv:    adminAddr,
	}

	s, stdout, stderr := testSys(t, env)
	s.goos = runtime.GOOS
	s.interactive = true
	opened := make(chan string, 4)
	s.openBrowser = func(path string) error {
		opened <- path
		return nil
	}

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"--allow-debug"}, s)
	}()
	stopped := false
	var firstCode int
	stopFirst := func() int {
		if !stopped {
			stopped = true
			cancel()
			firstCode = <-done
		}
		return firstCode
	}
	t.Cleanup(func() { stopFirst() })

	var forwardPath string
	select {
	case forwardPath = <-opened:
	case code := <-done:
		stopped = true
		firstCode = code
		t.Fatalf("plain kman exited early (%d):\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
	case <-time.After(10 * time.Second):
		t.Fatalf("plain kman did not open browser:\nstdout:\n%s\nstderr:\n%s", stdout, stderr)
	}

	if runtime.GOOS != "windows" {
		fi, err := os.Stat(forwardPath)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Errorf("forwarding page mode = %v, want 0600", fi.Mode().Perm())
		}
	}
	rawPage, err := os.ReadFile(forwardPath)
	if err != nil {
		t.Fatal(err)
	}
	_, adminPort, _ := net.SplitHostPort(adminAddr)
	setupRe := regexp.MustCompile(`http://kman\.localhost:` + regexp.QuoteMeta(adminPort) + `/ui/setup/([A-Za-z0-9_-]+)`)
	m := setupRe.FindStringSubmatch(string(rawPage))
	if m == nil {
		t.Fatalf("forwarding page lacks setup URL:\n%s", rawPage)
	}
	setupTok := m[1]

	// Config, 0600 master.key outside data_dir, and DB exist.
	cfgDir := filepath.Join(root, "cfg", "kman")
	dataDir := filepath.Join(root, "data", "kman")
	if _, err := os.Stat(filepath.Join(cfgDir, configFile)); err != nil {
		t.Errorf("missing kman.yaml: %v", err)
	}
	if fi, err := os.Stat(filepath.Join(cfgDir, masterKeyFile)); err != nil {
		t.Errorf("missing master.key: %v", err)
	} else if runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Errorf("master.key mode = %v, want 0600", fi.Mode().Perm())
	}
	if _, err := os.Stat(filepath.Join(dataDir, masterKeyFile)); err == nil {
		t.Error("master.key must not be inside data_dir")
	}
	if _, err := os.Stat(filepath.Join(dataDir, store.FileName)); err != nil {
		t.Errorf("missing kman.db: %v", err)
	}

	// Second plain kman while already running opens /ui/ cleanly and exits 0 without port conflict!
	s2, out2, err2 := testSys(t, env)
	s2.goos = runtime.GOOS
	s2.interactive = true
	var opened2 string
	s2.openBrowser = func(path string) error {
		opened2 = path
		return nil
	}
	if code := run(t.Context(), nil, s2); code != 0 {
		t.Fatalf("second plain kman exited %d:\nstdout:\n%s\nstderr:\n%s", code, out2, err2)
	}
	raw2, err := os.ReadFile(opened2)
	if err != nil {
		t.Fatalf("second forwarding page missing (%q): %v", opened2, err)
	}
	wantUI := fmt.Sprintf("http://kman.localhost:%s/ui/", adminPort)
	if !strings.Contains(string(raw2), wantUI) || strings.Contains(string(raw2), "/ui/setup/") {
		t.Errorf("second forwarding page = %s, want %q", raw2, wantUI)
	}

	// Complete setup via /ui/api/auth/setup/<tok> on the running server.
	client, dashBase, _, _ := newDashClient(t, "http://"+adminAddr)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupTok, `{"password":"plain-kman-setup-pw"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("setup POST = %d %s", resp.StatusCode, body)
	}

	// Shut down first server cleanly and verify restarting plain kman opens /ui/ (no setup token).
	if code := stopFirst(); code != 0 {
		t.Fatalf("first plain kman exited %d on cancel:\n%s", code, stderr)
	}

	s3, out3, err3 := testSys(t, env)
	s3.goos = runtime.GOOS
	ctx3, cancel3 := context.WithCancel(t.Context())
	done3 := make(chan int, 1)
	go func() {
		done3 <- run(ctx3, []string{"--no-open", "--allow-debug"}, s3)
	}()
	t.Cleanup(func() {
		cancel3()
		<-done3
	})
	waitFor(t, out3, wantUI, done3)
	if strings.Contains(out3.String(), "/ui/setup/") {
		t.Errorf("restarted plain kman after setup printed setup URL:\n%s", out3)
	}
	_ = err3
}

func TestPlainKmanPrintsURLForNoOpenHeadlessSSHandWSL(t *testing.T) {
	for _, tc := range []struct {
		name        string
		args        []string
		interactive bool
		extraEnv    map[string]string
	}{
		{"--no-open", []string{"--no-open", "--allow-debug"}, true, nil},
		{"headless", []string{"--allow-debug"}, false, nil},
		{"ssh", []string{"--allow-debug"}, true, map[string]string{"SSH_TTY": "/dev/pts/0"}},
		{"wsl", []string{"--allow-debug"}, true, map[string]string{"WSL_DISTRO_NAME": "Ubuntu"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			adminAddr := reserveFreeLoopbackAddr(t)
			env := map[string]string{
				"HOME":            root,
				"XDG_CONFIG_HOME": filepath.Join(root, "cfg"),
				"XDG_DATA_HOME":   filepath.Join(root, "data"),
				proxyListenEnv:    "127.0.0.1:0",
				adminListenEnv:    adminAddr,
			}
			for k, v := range tc.extraEnv {
				env[k] = v
			}
			s, stdout, _ := testSys(t, env)
			s.interactive = tc.interactive
			browserCalled := false
			s.openBrowser = func(string) error {
				browserCalled = true
				return nil
			}
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan int, 1)
			go func() {
				done <- run(ctx, tc.args, s)
			}()
			t.Cleanup(func() {
				cancel()
				<-done
			})
			_, adminPort, _ := net.SplitHostPort(adminAddr)
			waitFor(t, stdout, "http://kman.localhost:"+adminPort+"/ui/setup/", done)
			if browserCalled {
				t.Errorf("%s called openBrowser when it should only print the URL", tc.name)
			}

			// Second call while running prints /ui/ without opening browser or failing on port conflict.
			s2, out2, _ := testSys(t, env)
			s2.interactive = tc.interactive
			s2.openBrowser = func(string) error {
				browserCalled = true
				return nil
			}
			if code := run(t.Context(), tc.args[:len(tc.args)-1], s2); code != 0 {
				t.Fatalf("second run exited %d", code)
			}
			if browserCalled {
				t.Errorf("%s second run called openBrowser", tc.name)
			}
			if !strings.Contains(out2.String(), "http://kman.localhost:"+adminPort+"/ui/") {
				t.Errorf("%s second run stdout = %q", tc.name, out2.String())
			}
		})
	}
}

func TestPlainKmanUpgradesV031DBAndPrintsSetupURL(t *testing.T) {
	root := t.TempDir()
	cfgDir := filepath.Join(root, "config")
	dataDir := filepath.Join(root, "data")
	if err := os.MkdirAll(cfgDir, dirMode); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dataDir, dirMode); err != nil {
		t.Fatal(err)
	}
	rawDB, err := os.ReadFile(filepath.Join("..", "..", "internal", "store", "fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, store.FileName), rawDB, fileMode); err != nil {
		t.Fatal(err)
	}
	rawKey, err := os.ReadFile(filepath.Join("..", "..", "internal", "store", "fixturegen", "test-master.key"))
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(cfgDir, masterKeyFile)
	if err := os.WriteFile(keyPath, rawKey, fileMode); err != nil {
		t.Fatal(err)
	}
	adminAddr := reserveFreeLoopbackAddr(t)
	cfg := Config{
		DataDir:       dataDir,
		KeySource:     keySourceFile,
		MasterKeyFile: keyPath,
		ProxyListen:   "127.0.0.1:0",
		AdminListen:   adminAddr,
	}
	rawCfg, err := cfg.marshal()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, configFile), rawCfg, fileMode); err != nil {
		t.Fatal(err)
	}

	s, stdout, _ := testSys(t, nil)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"--config-dir", cfgDir, "--no-open", "--allow-debug"}, s)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	_, adminPort, _ := net.SplitHostPort(adminAddr)
	waitFor(t, stdout, "http://kman.localhost:"+adminPort+"/ui/setup/", done)
}

func TestPlainKmanDetectsRunningServerOnEphemeralPort(t *testing.T) {
	root := t.TempDir()
	cfgDir := filepath.Join(root, "config")
	dataDir := filepath.Join(root, "data")
	sInit, _, _ := testSys(t, nil)
	in := &initRun{
		sys:         sInit,
		configDir:   cfgDir,
		dataDir:     dataDir,
		proxyListen: "127.0.0.1:0",
		adminListen: "127.0.0.1:0",
		opts:        vault.Options{AllowDebug: true},
	}
	if err := in.run(); err != nil {
		t.Fatalf("initRun failed: %v", err)
	}

	sServe, _, serveErr := testSys(t, nil)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--config-dir", cfgDir, "--allow-debug"}, sServe)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	waitFor(t, serveErr, `msg="kman is running"`, done)

	sPlain, plainOut, plainErr := testSys(t, nil)
	if code := run(t.Context(), []string{"--config-dir", cfgDir}, sPlain); code != 0 {
		t.Fatalf("plain kman exited %d:\nstdout=%s\nstderr=%s", code, plainOut, plainErr)
	}
	if !strings.Contains(plainOut.String(), "kman.localhost:") || !strings.Contains(plainOut.String(), "/ui/") {
		t.Errorf("plain kman did not detect running ephemeral server:\nstdout=%s\nstderr=%s", plainOut, plainErr)
	}
}

func TestForwardingPageCleanupKeepsNonForwardFiles(t *testing.T) {
	now := time.Unix(1000, 0)
	dir := t.TempDir()
	unrelated := filepath.Join(dir, "kman.yaml")
	if err := os.WriteFile(unrelated, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	first, err := forwardingPage(dir, "http://kman.localhost:8081/ui/", func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * time.Minute)
	if err := os.Chtimes(first, old, old); err != nil {
		t.Fatal(err)
	}
	if _, err := forwardingPage(dir, "http://kman.localhost:8081/ui/", func() time.Time { return now }); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Errorf("kman.yaml lost: %v", err)
	}
	if _, err := os.Stat(first); !os.IsNotExist(err) {
		t.Errorf("expired forwarding page was retained: %v", err)
	}
}
