package store

import (
	"context"
	"slices"
	"testing"
)

// m1Tables are the tables of migration 0001, from the schema ticket (#25).
var m1Tables = []string{
	"admin_tokens", "alert_channels", "alert_outbox", "audit_log",
	"budget_alerts", "credentials", "data_keys", "events", "key_secrets",
	"meta", "price_overrides", "settings", "spend_daily", "upstreams",
	"usage_hourly", "virtual_keys",
}

// m2Tables are the tables migration 0002 adds so far (#83).
var m2Tables = []string{"baseline_places", "canaries", "detections", "incidents", "key_learning", "known_sources"}

// m3Tables are the tables migration 0003 adds (#175).
var m3Tables = []string{"caller_buckets"}

// m4Tables are the tables migration 0004 adds (#250).
var m4Tables = []string{"dashboard_sessions", "operator_auth", "setup_tokens"}

func TestEveryMigrationCreatesStrictTables(t *testing.T) {
	s := openTest(t, t.TempDir())
	rows, err := s.db.QueryContext(context.Background(),
		`SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var name string
		var strict int
		if err := rows.Scan(&name, &strict); err != nil {
			t.Fatal(err)
		}
		if strict != 1 {
			t.Errorf("table %s is not STRICT", name)
		}
		got = append(got, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := slices.Sorted(slices.Values(slices.Concat(m1Tables, m2Tables, m3Tables, m4Tables)))
	if !slices.Equal(got, want) {
		t.Errorf("tables = %v\nwant     %v", got, want)
	}
}

func TestOpenRecordsTheSchemaVersion(t *testing.T) {
	s := openTest(t, t.TempDir())
	if got := userVersion(t, s); got != 4 || SchemaVersion != 4 || len(migrations) != SchemaVersion {
		t.Errorf("user_version = %d, SchemaVersion = %d, %d migrations; want 4 each", got, SchemaVersion, len(migrations))
	}
}

func TestSchema3MigratesToSchema4(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	old, err := open(ctx, Options{Dir: dir, Now: testNow}, migrations[:3])
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Do(ctx, func(tx *Tx) error {
		_, err := tx.CreateUpstream(Upstream{
			Name: "openai", Profile: "openai", Host: "api.openai.com", Port: 443, TLS: true,
			PathAllowlistJSON: "[]", AuthJSON: "{}", PriceMultiplierPPM: 1_000_000,
			CreatedAt: testNow, UpdatedAt: testNow,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	s := openTest(t, dir)
	if got := userVersion(t, s); got != 4 {
		t.Fatalf("user_version = %d, want 4", got)
	}
	if err := s.Do(ctx, func(tx *Tx) error {
		us, err := tx.Upstreams()
		if err != nil || len(us) != 1 || us[0].Name != "openai" {
			t.Errorf("upstreams after upgrade = %+v (%v), want [openai]", us, err)
		}
		has, err := tx.HasOperatorPassword()
		if err != nil || has {
			t.Errorf("HasOperatorPassword = %v (%v), want false", has, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func userVersion(t *testing.T, s *Store) int {
	t.Helper()
	var v int
	if err := s.db.QueryRowContext(context.Background(), "PRAGMA user_version").Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}
