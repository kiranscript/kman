package e2e_test

import (
	"bufio"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

var adminToken = regexp.MustCompile(`\bkma_[0-9A-Za-z]{49}\b`)

func TestRemovedOperationalCommandsAreRejected(t *testing.T) {
	t.Parallel()
	h := newHome(t)
	removed := []string{
		"init", "rekey", "restore", "geoip", "scan",
		"login", "logout", "dashboard", "upstream", "credential",
		"key", "canary", "exposure", "events", "audit",
		"channel", "known-source", "incidents", "incident",
		"settings", "price", "admin-token", "backup", "prune", "tui",
	}
	for _, cmd := range removed {
		t.Run(cmd, func(t *testing.T) {
			stdout, stderr, code := h.run(t, cmd)
			if code != 1 {
				t.Fatalf("kman %s exited %d, want 1\nstdout: %s\nstderr: %s", cmd, code, stdout, stderr)
			}
			if !strings.Contains(stderr, `unknown command "`+cmd+`"`) {
				t.Errorf("kman %s stderr = %q, want unknown command", cmd, stderr)
			}
			if stdout != "" {
				t.Errorf("kman %s wrote stdout: %q", cmd, stdout)
			}
		})
	}
}

func TestPlainKmanAutoInitializesWithoutCredentialsFile(t *testing.T) {
	t.Parallel()
	notInContainer(t)
	h := newHome(t).with(
		"KMAN_PROXY_LISTEN=127.0.0.1:0",
		"KMAN_ADMIN_LISTEN=127.0.0.1:0",
	)
	cmd := h.command("--no-open")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })

	ready := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		var b strings.Builder
		for sc.Scan() {
			line := sc.Text()
			b.WriteString(line + "\n")
			if strings.Contains(line, "http://kman.localhost:") && strings.Contains(line, "/ui/setup/") {
				select {
				case ready <- b.String():
				default:
				}
			}
		}
	}()

	select {
	case out := <-ready:
		if !strings.Contains(out, "/ui/setup/") {
			t.Fatalf("expected setup URL, got:\n%s", out)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("kman --no-open did not emit setup URL within 30s")
	}

	if runtime.GOOS == "windows" {
		_ = cmd.Process.Kill()
	} else {
		_ = cmd.Process.Signal(os.Interrupt)
	}
	_ = cmd.Wait()

	cfg, key := filepath.Join(h.configDir(), "kman.yaml"), filepath.Join(h.configDir(), "master.key")
	mode(t, cfg, 0o600)
	mode(t, key, 0o600)
	mode(t, h.dataDir(), 0o700)
	if _, err := os.Stat(filepath.Join(h.dataDir(), "kman.db")); err != nil {
		t.Errorf("auto-init created no database: %v", err)
	}
	if _, err := os.Stat(filepath.Join(h.dataDir(), "master.key")); err == nil {
		t.Error("auto-init put the master key in the data directory")
	}
	if _, err := os.Stat(filepath.Join(h.configDir(), "credentials.json")); err == nil {
		t.Error("v0.4.0 auto-init wrote obsolete credentials.json")
	}
	yamlBytes, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(yamlBytes), "key_source: file") {
		t.Errorf("kman.yaml lacks key_source: file:\n%s", yamlBytes)
	}
}

// keygen writes a fresh master key to a file outside the home's kman
// directories and returns its path.
func (h *home) keygen(t *testing.T, name string) string {
	t.Helper()
	key, _ := h.mustRun(t, "keygen")
	path := filepath.Join(h.root, name)
	if err := os.WriteFile(path, []byte(key), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAutoInitInAContainerWithNoKeySourceRefusesAndPrintsDockerSteps(t *testing.T) {
	t.Parallel()
	h := newHome(t).with("container=docker")
	stdout, stderr, code := h.run(t, "--no-open")
	if code != 1 {
		t.Fatalf("kman in a container with no key source exited %d, want 1:\n%s%s", code, stdout, stderr)
	}
	for _, step := range []string{"keygen > master.key", "KMAN_MASTER_KEY_FILE", "docker compose up -d"} {
		if !strings.Contains(stderr, step) {
			t.Errorf("the refusal lacks the Docker step %q:\n%s", step, stderr)
		}
	}
	if strings.Contains(stderr, "docker compose run --rm kman init") {
		t.Errorf("the refusal still mentions removed kman init:\n%s", stderr)
	}
	nothingWritten(t, h)
}

func nothingWritten(t *testing.T, h *home) {
	t.Helper()
	err := filepath.WalkDir(h.root, func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			t.Errorf("kman wrote %s", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestEachExternalKeySourceAutoInitsAndServes(t *testing.T) {
	t.Parallel()
	notInContainer(t)
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, h *home) *home
		want  string // in kman.yaml
	}{
		{"key file from the environment", func(t *testing.T, h *home) *home {
			return h.with("KMAN_MASTER_KEY_FILE=" + h.keygen(t, "mounted.key"))
		}, "key_source: file"},
		{"env", func(t *testing.T, h *home) *home {
			key, _ := h.mustRun(t, "keygen")
			return h.with("KMAN_MASTER_KEY=" + strings.TrimSpace(key))
		}, "key_source: env"},
		{"systemd-creds", func(t *testing.T, h *home) *home {
			creds := filepath.Join(h.root, "creds")
			if err := os.Mkdir(creds, 0o700); err != nil {
				t.Fatal(err)
			}
			key, _ := h.mustRun(t, "keygen")
			if err := os.WriteFile(filepath.Join(creds, "master.key"), []byte(key), 0o600); err != nil {
				t.Fatal(err)
			}
			return h.with("CREDENTIALS_DIRECTORY=" + creds)
		}, "key_source: systemd-creds"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := tc.setup(t, newHome(t)).with(
				"KMAN_DATA_DIR="+filepath.Join(t.TempDir(), "data"),
				"KMAN_PROXY_LISTEN=127.0.0.1:0",
				"KMAN_ADMIN_LISTEN=127.0.0.1:0",
			)
			s := h.serve(t)
			stopServer(t, s)
			yaml, err := os.ReadFile(filepath.Join(h.configDir(), "kman.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(yaml), tc.want) {
				t.Errorf("kman.yaml lacks %q:\n%s", tc.want, yaml)
			}
			if _, err := os.Stat(filepath.Join(h.configDir(), "master.key")); err == nil {
				t.Error("auto-init made a master key file although an external key was supplied")
			}
			if _, err := os.Stat(filepath.Join(h.configDir(), "credentials.json")); err == nil {
				t.Error("auto-init wrote obsolete credentials.json")
			}
		})
	}
}

func TestAutoInitRefusesDataDirectoryHoldingMasterKey(t *testing.T) {
	t.Parallel()
	notInContainer(t)
	h := newHome(t)
	keyPath := filepath.Join(h.configDir(), "master.key")
	if err := os.MkdirAll(h.configDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	key, _ := h.mustRun(t, "keygen")
	if err := os.WriteFile(keyPath, []byte(key), 0o600); err != nil {
		t.Fatal(err)
	}
	_, stderr, code := h.with(
		"KMAN_MASTER_KEY_FILE="+keyPath,
		"KMAN_DATA_DIR="+h.configDir(),
	).run(t, "serve")
	if code != 1 || !strings.Contains(stderr, "inside the data directory") {
		t.Fatalf("auto-init with data_dir holding master key exited %d:\n%s", code, stderr)
	}
}

func TestServeRefusesAnotherMasterKey(t *testing.T) {
	t.Parallel()
	h := installed(t)
	other := h.keygen(t, "other.key")
	h.with("KMAN_MASTER_KEY_FILE="+other).refused(t, "does not unwrap the data key")
}
