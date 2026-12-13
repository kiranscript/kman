package store_test

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/kiranscript/kman/internal/store"
)

func TestMigration0004CreatesBrowserAuthTablesAndConstraints(t *testing.T) {
	dir := t.TempDir()
	s, err := store.Open(context.Background(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })

	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, store.FileName)))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// operator_auth allows only id = 1.
	if _, err := db.Exec(`INSERT INTO operator_auth (id, password_hash, argon_time, argon_memory, argon_threads, created_at, updated_at) VALUES (2, 'h', 3, 65536, 1, 1, 1)`); err == nil {
		t.Error("operator_auth accepted id = 2, want CHECK (id = 1)")
	}

	// dashboard_sessions rejects remembered outside {0, 1}.
	if _, err := db.Exec(`INSERT INTO dashboard_sessions (id, token_hash, created_at, last_used_at, idle_until, expires_at, remembered) VALUES ('ds_bad', X'01', 1, 1, 2, 3, 2)`); err == nil {
		t.Error("dashboard_sessions accepted remembered = 2, want CHECK (remembered IN (0, 1))")
	}

	// setup_tokens rejects purposes outside {'setup', 'reset'}.
	if _, err := db.Exec(`INSERT INTO setup_tokens (id, token_hash, purpose, created_at, expires_at) VALUES ('st_bad', X'01', 'login', 1, 2)`); err == nil {
		t.Error("setup_tokens accepted purpose = 'login', want CHECK (purpose IN ('setup', 'reset'))")
	}

	// dashboard_sessions_active index exists.
	var idx int
	if err := db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'dashboard_sessions_active'`).Scan(&idx); err != nil || idx != 1 {
		t.Errorf("dashboard_sessions_active count = %d (%v), want 1", idx, err)
	}
}

func TestV031FixtureUpgradesTo0004PreservingAllDataAndSetupPending(t *testing.T) {
	dir := t.TempDir()
	data, err := os.ReadFile(filepath.Join("fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, store.FileName)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	readFullCounts := func(p string) map[string]int {
		db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(p)+"?mode=ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		tables := []string{
			"upstreams", "credentials", "virtual_keys", "key_secrets",
			"incidents", "detections", "baseline_places", "known_sources",
			"canaries", "events", "audit_log", "spend_daily",
			"usage_hourly", "settings", "admin_tokens", "price_overrides",
		}
		out := make(map[string]int, len(tables))
		for _, tbl := range tables {
			var n int
			if err := db.QueryRow(`SELECT count(*) FROM ` + tbl).Scan(&n); err != nil {
				t.Fatalf("count %s: %v", tbl, err)
			}
			out[tbl] = n
		}
		return out
	}

	before := readFullCounts(path)

	s, err := store.Open(context.Background(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatalf("Open v0.3.1 fixture: %v", err)
	}
	defer s.Close()

	var hasPassword bool
	if err := s.Do(context.Background(), func(tx *store.Tx) error {
		var err error
		hasPassword, err = tx.HasOperatorPassword()
		return err
	}); err != nil {
		t.Fatalf("HasOperatorPassword: %v", err)
	}
	if hasPassword {
		t.Error("upgraded v0.3.1 database reported HasOperatorPassword = true, want false (setup pending)")
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	if v := schemaVersion(t, path); v != 4 {
		t.Errorf("user_version = %d, want 4", v)
	}
	if _, err := os.Stat(filepath.Join(dir, store.FileName+".pre-0004")); err != nil {
		t.Errorf("pre-0004 backup copy missing: %v", err)
	}

	after := readFullCounts(path)
	for tbl, want := range before {
		if after[tbl] != want {
			t.Errorf("%s rows after 0004 = %d, want %d", tbl, after[tbl], want)
		}
	}
	var cbCount int
	if err := rawOpen(t, path).QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'caller_buckets'`).Scan(&cbCount); err != nil || cbCount != 1 {
		t.Errorf("caller_buckets missing after v0.3.1 upgrade: %d (%v)", cbCount, err)
	}
}
