package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

// startupWait is how long a test waits for serve to auto-initialize and log
// its setup URL.
const startupWait = 30 * time.Second

func TestServeAutoInitializesWithExternalMasterKey(t *testing.T) {
	for _, tc := range []struct {
		name      string
		setupEnv  func(t *testing.T, root string) map[string]string
		wantSrc   string
		container bool
	}{
		{
			name: "env",
			setupEnv: func(t *testing.T, root string) map[string]string {
				mk := vault.NewMasterKey()
				defer clear(mk)
				enc := strings.TrimSpace(string(vault.EncodeMasterKey(mk)))
				t.Setenv(vault.EnvVar, enc)
				return map[string]string{
					vault.EnvVar:          enc,
					proxyListenEnv:        "127.0.0.1:0",
					adminListenEnv:        "127.0.0.1:0",
					allowPlainHTTPEnv:     "true",
					"HOME":                root,
					"KMAN_DATA_DIR":       filepath.Join(root, "data"),
					"XDG_CONFIG_HOME":     filepath.Join(root, "xdg-cfg"),
					"XDG_DATA_HOME":       filepath.Join(root, "xdg-data"),
				}
			},
			wantSrc:   keySourceEnv,
			container: true,
		},
		{
			name: "file",
			setupEnv: func(t *testing.T, root string) map[string]string {
				keyPath := filepath.Join(root, "mounted.key")
				mk := vault.NewMasterKey()
				defer clear(mk)
				if err := os.WriteFile(keyPath, vault.EncodeMasterKey(mk), fileMode); err != nil {
					t.Fatal(err)
				}
				return map[string]string{
					keyFileEnv:       keyPath,
					proxyListenEnv:   "127.0.0.1:0",
					adminListenEnv:   "127.0.0.1:0",
					"HOME":           root,
					"KMAN_DATA_DIR":  filepath.Join(root, "data"),
				}
			},
			wantSrc:   keySourceFile,
			container: true,
		},
		{
			name: "systemd-creds",
			setupEnv: func(t *testing.T, root string) map[string]string {
				credsDir := filepath.Join(root, "creds")
				if err := os.MkdirAll(credsDir, dirMode); err != nil {
					t.Fatal(err)
				}
				mk := vault.NewMasterKey()
				defer clear(mk)
				if err := os.WriteFile(filepath.Join(credsDir, vault.SystemdCredName), vault.EncodeMasterKey(mk), fileMode); err != nil {
					t.Fatal(err)
				}
				t.Setenv("CREDENTIALS_DIRECTORY", credsDir)
				return map[string]string{
					"CREDENTIALS_DIRECTORY": credsDir,
					proxyListenEnv:          "127.0.0.1:0",
					adminListenEnv:          "127.0.0.1:0",
					"HOME":                  root,
					"KMAN_DATA_DIR":         filepath.Join(root, "data"),
				}
			},
			wantSrc:   keySourceSystemd,
			container: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			cfgDir := filepath.Join(root, "config")
			env := tc.setupEnv(t, root)
			s, _, _ := testSys(t, env)
			s.inContainer = func() bool { return tc.container }

			var logs syncBuffer
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan error, 1)
			go func() {
				done <- serve(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), cfgDir, vault.Options{AllowDebug: true})
			}()
			stopped := false
			stop := func() {
				if stopped {
					return
				}
				stopped = true
				cancel()
				<-done
			}
			t.Cleanup(stop)

			setupRe := regexp.MustCompile(`msg="dashboard setup required" url=(http://kman\.localhost:\d+/ui/setup/(\S+))`)
			admRe := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
			var setupMatch, admMatch []string
			// Auto-init generates a master key and creates the store: allow a slow,
			// busy CI runner (Windows) well over the 5s this used to wait.
			for deadline := time.Now().Add(startupWait); time.Now().Before(deadline); {
				out := logs.String()
				setupMatch = setupRe.FindStringSubmatch(out)
				admMatch = admRe.FindStringSubmatch(out)
				if setupMatch != nil && admMatch != nil {
					break
				}
				select {
				case err := <-done:
					stopped = true
					t.Fatalf("serve returned early: %v\n%s", err, out)
				case <-time.After(25 * time.Millisecond):
				}
			}
			if setupMatch == nil || admMatch == nil {
				t.Fatalf("serve did not auto-init and emit setup URL:\n%s", logs.String())
			}

			cfg, err := loadConfig(filepath.Join(cfgDir, configFile), s.getenv)
			if err != nil {
				t.Fatalf("auto-init kman.yaml invalid: %v", err)
			}
			if cfg.KeySource != tc.wantSrc {
				t.Errorf("key_source = %q, want %q", cfg.KeySource, tc.wantSrc)
			}

			// Verify setup token works end-to-end against auto-initialized serve.
			client, dashBase, _, _ := newDashClient(t, "http://"+admMatch[1])
			if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupMatch[2], `{"password":"auto-init-serve-pw"}`); resp.StatusCode != http.StatusOK {
				t.Fatalf("setup POST = %d %s", resp.StatusCode, body)
			}
		})
	}
}

func TestServeRefusesAutoInitWithoutExternalMasterKey(t *testing.T) {
	root := t.TempDir()
	cfgDir := filepath.Join(root, "config")
	s, _, stderr := testSys(t, map[string]string{"HOME": root})
	if code := run(t.Context(), []string{"serve", "--config-dir", cfgDir, "--allow-debug"}, s); code != 1 {
		t.Fatalf("serve without config or external key exited %d, want 1:\n%s", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(cfgDir, configFile)); err == nil {
		t.Error("serve wrote kman.yaml without external key")
	}
}

func TestServeUpgradesV031FixturePreservesDataAndEmitsSetupURL(t *testing.T) {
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
	cfg := Config{
		DataDir:       dataDir,
		KeySource:     keySourceFile,
		MasterKeyFile: keyPath,
		ProxyListen:   "127.0.0.1:0",
		AdminListen:   "127.0.0.1:0",
	}
	rawCfg, err := cfg.marshal()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, configFile), rawCfg, fileMode); err != nil {
		t.Fatal(err)
	}

	s, _, _ := testSys(t, nil)
	var logs syncBuffer
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), cfgDir, vault.Options{AllowDebug: true})
	}()
	stopped := false
	t.Cleanup(func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		<-done
	})

	setupRe := regexp.MustCompile(`msg="dashboard setup required" url=(http://kman\.localhost:\d+/ui/setup/(\S+))`)
	admRe := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
	var setupMatch, admMatch []string
	for deadline := time.Now().Add(startupWait); time.Now().Before(deadline); {
		out := logs.String()
		setupMatch = setupRe.FindStringSubmatch(out)
		admMatch = admRe.FindStringSubmatch(out)
		if setupMatch != nil && admMatch != nil {
			break
		}
		select {
		case err := <-done:
			stopped = true
			t.Fatalf("serve on v0.3.1 fixture returned early: %v\n%s", err, out)
		case <-time.After(25 * time.Millisecond):
		}
	}
	if setupMatch == nil || admMatch == nil {
		t.Fatalf("v0.3.1 upgrade did not emit setup URL:\n%s", logs.String())
	}

	client, dashBase, _, _ := newDashClient(t, "http://"+admMatch[1])
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupMatch[2], `{"password":"upgraded-v031-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("v0.3.1 setup POST = %d %s", resp.StatusCode, body)
	}

	respUp, bodyUp := doDashJSON(t, client, dashBase, "GET", "/ui/api/v1/upstreams", "")
	if respUp.StatusCode != http.StatusOK || !strings.Contains(string(bodyUp), `"openai"`) || !strings.Contains(string(bodyUp), `"anthropic"`) {
		t.Fatalf("v0.3.1 upstreams missing: %d %s", respUp.StatusCode, bodyUp)
	}
	respKeys, bodyKeys := doDashJSON(t, client, dashBase, "GET", "/ui/api/v1/keys", "")
	if respKeys.StatusCode != http.StatusOK {
		t.Fatalf("v0.3.1 keys = %d %s", respKeys.StatusCode, bodyKeys)
	}
	var kl struct {
		Keys []struct {
			Name string `json:"name"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(bodyKeys, &kl); err != nil {
		t.Fatal(err)
	}
	var sawBilling, sawCIBot bool
	for _, k := range kl.Keys {
		if k.Name == "billing" {
			sawBilling = true
		}
		if k.Name == "ci-bot" {
			sawCIBot = true
		}
	}
	if !sawBilling || !sawCIBot {
		t.Errorf("v0.3.1 keys missing after upgrade: %s", bodyKeys)
	}
}
