package cli

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDashboardForwardingCleanupKeepsConfigFiles(t *testing.T) {
	now := time.Unix(1000, 0)
	c := call{configDir: t.TempDir(), env: Env{Now: func() time.Time { return now }}}
	unrelated := filepath.Join(c.configDir, "dashboard-login-notes.html")
	if err := os.WriteFile(unrelated, []byte("notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-time.Hour)
	if err := os.Chtimes(unrelated, old, old); err != nil {
		t.Fatal(err)
	}
	first, err := c.forwardingPage("http://localhost/ui/login/example")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	if err := os.Chtimes(first, old, old); err != nil {
		t.Fatal(err)
	}
	if _, err := c.forwardingPage("http://localhost/ui/login/example"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Errorf("config file lost: %v", err)
	}
	if _, err := os.Stat(first); !os.IsNotExist(err) {
		t.Errorf("expired forwarding page was retained: %v", err)
	}
}
