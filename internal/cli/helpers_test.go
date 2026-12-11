package cli_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/cli"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

var t0 = time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)

// install is a running admin API over a fresh install, and a config
// directory for the CLI.
type install struct {
	url       string
	owner     string // the owner token's secret
	configDir string
	dataDir   string
	svc       *admin.Service
	store     *store.Store
	logs      *bytes.Buffer
	serve     func(*testing.T, []registry.Preset)
	// spend is what the meter says a key has spent, for a service made after it is set. Nil
	// is no meter.
	spend func(keyID, policy string) admin.KeySpend
	// alerts stands for the alert service, for a service made after it is set.
	alerts admin.Alerter
	// update is what the update check has learned, for a service made after it is set.
	// Nil is a check that is off.
	update func() admin.UpdateStatus
	// events is the bus the live event stream subscribes to, for a service made after
	// it is set. Nil is a process that serves no requests.
	events *events.Bus
	// tryPolicy stands for the proxy's rules, for a service made after it is set.
	tryPolicy func(upstreamID string, version int, policy string) func(method, path, model string) string
	// now is the CLI's clock, for what takes a time from it. Nil is none.
	now func() time.Time
	// dashboard is the origin and port of a served dashboard, for a service made
	// after it is set. Nil is a dashboard that is off.
	dashboard func() (string, string)
}

// withUpdate restarts the API over an update check that says what update gives.
func (in *install) withUpdate(t *testing.T, update func() admin.UpdateStatus) {
	t.Helper()
	in.update = update
	in.upgrade(t, profiles.Presets())
}

// withSpend restarts the API over a meter that says what spend gives.
func (in *install) withSpend(t *testing.T, spend func(keyID, policy string) admin.KeySpend) {
	t.Helper()
	in.spend = spend
	in.upgrade(t, profiles.Presets())
}

// withDashboard restarts the API as one that also serves the dashboard.
func (in *install) withDashboard(t *testing.T) {
	t.Helper()
	in.dashboard = func() (string, string) { return "http://kman.localhost:8082", "8082" }
	in.upgrade(t, profiles.Presets())
}

// upgrade restarts the API with other presets, as a new release of kman would
// run. The credentials file follows it.
func (in *install) upgrade(t *testing.T, presets []registry.Preset) {
	t.Helper()
	in.serve(t, presets)
	in.loggedIn(t)
}

// sqlExec runs a statement against the database from outside the store.
func (in *install) sqlExec(t *testing.T, query string, args ...any) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(in.dataDir, store.FileName))+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

// priceTableAt is when the test price table was generated: 3 days before t0.
var priceTableAt = t0.AddDate(0, 0, -3)

func withPricesGenerated(at time.Time) func(*admin.PriceTable) {
	return func(p *admin.PriceTable) { p.GeneratedAt = at }
}

// testPrices is a small price table with one row of each shape.
func testPrices() admin.PriceTable {
	cached, webSearch := int64(250000), admin.PriceToolFee{Tool: "web_search", Micro: 10000}
	return admin.PriceTable{GeneratedAt: priceTableAt, StaleAfter: 60 * 24 * time.Hour, Models: []admin.PriceModel{
		{Model: "gpt-5.4", Mode: "chat", InputMicro: 2500000, OutputMicro: 15000000, CachedMicro: &cached, MaxOutput: 128000,
			LongContext:  []admin.PriceBand{{AboveTokens: 272000, InputMicro: 5000000, OutputMicro: 22500000}},
			ServiceTiers: []string{"flex", "priority"}, ToolFees: []admin.PriceToolFee{webSearch}},
		{Model: "gpt-live-1", Mode: "realtime", PerMinuteMicro: 50000, PerTextInputMicro: 4000},
		{Preset: "groq", Model: "openai/gpt-oss-120b", Mode: "chat", InputMicro: 150000, OutputMicro: 600000, MaxOutput: 65536, Reviewed: true},
	}}
}

func newInstall(t *testing.T, opts ...func(*admin.PriceTable)) *install {
	t.Helper()
	return newInstallWith(t, profiles.Presets(), opts...)
}

// masterKey is a key source holding a fixed master key.
type masterKey struct{}

func (masterKey) MasterKey() ([]byte, error) { return make([]byte, vault.KeySize), nil }
func (masterKey) String() string             { return "the test's master key" }

func newInstallWith(t *testing.T, presets []registry.Preset, opts ...func(*admin.PriceTable)) *install {
	t.Helper()
	prices := testPrices()
	for _, o := range opts {
		o(&prices)
	}
	dataDir := t.TempDir()
	st, err := store.Open(context.Background(), store.Options{Dir: dataDir, Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	v, wk, err := vault.Create(masterKey{}, "dek_test", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	err = st.Do(context.Background(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: t0})
	})
	if err != nil {
		t.Fatal(err)
	}
	var in *install
	newService := func(presets []registry.Preset) *admin.Service {
		o := admin.Options{Store: st, Now: func() time.Time { return t0 }, Vault: v, Presets: presets, NormalizePolicy: policy.Normalize,
			Prices: func() admin.PriceTable { return prices }, ProxyURL: func() string { return "http://127.0.0.1:8080" }}
		if in != nil {
			o.Spend = in.spend
			o.Alerts = in.alerts
			o.Update = in.update
			o.Events = in.events
			o.TryPolicy = in.tryPolicy
			o.DashboardOrigin = in.dashboard
		}
		return admin.New(o)
	}
	svc := newService(presets)
	owner, err := svc.CreateAdminToken(admin.WithCaller(context.Background(), admin.Caller{Actor: "system:init"}),
		admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	in = &install{owner: owner.Secret, configDir: t.TempDir(), dataDir: dataDir, svc: svc, store: st, logs: &bytes.Buffer{}}
	in.serve = func(t *testing.T, presets []registry.Preset) {
		in.svc = newService(presets)
		ts := httptest.NewServer(adminapi.Handler(in.svc, slog.New(slog.NewTextHandler(in.logs, nil))))
		t.Cleanup(ts.Close)
		in.url = ts.URL
	}
	in.serve(t, presets)
	return in
}

// loggedIn writes the credentials file as init or login would.
func (in *install) loggedIn(t *testing.T) *install {
	t.Helper()
	if err := cli.SaveCredentials(in.credentials(), in.url, in.owner); err != nil {
		t.Fatal(err)
	}
	return in
}

func (in *install) credentials() string { return filepath.Join(in.configDir, cli.CredentialsFile) }

// result is one run of the CLI.
type result struct {
	stdout, stderr string
	code           int
}

// run runs the CLI with env as its environment and stdin as its input.
func (in *install) run(t *testing.T, env map[string]string, stdin string, args ...string) result {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), args, in.env(env, stdin, &stdout, &stderr))
	return result{stdout.String(), stderr.String(), code}
}

func (in *install) env(env map[string]string, stdin string, stdout, stderr io.Writer) cli.Env {
	return cli.Env{
		Stdout: stdout, Stderr: stderr, Stdin: strings.NewReader(stdin),
		Getenv:    func(k string) string { return env[k] },
		ConfigDir: in.configDir,
		Now:       in.now,
	}
}

// status runs the status summary, with local as this binary's own price data.
func (in *install) status(t *testing.T, local admin.PriceDataStatus) string {
	t.Helper()
	var stdout, stderr bytes.Buffer
	cli.Status(context.Background(), cli.Env{
		Stdout: &stdout, Stderr: &stderr, Stdin: strings.NewReader(""),
		Getenv:         func(string) string { return "" },
		ConfigDir:      in.configDir,
		LocalPriceData: func() admin.PriceDataStatus { return local },
	}, cli.StatusOptions{})
	return stdout.String()
}

// kman runs the CLI logged in through the credentials file and fails the
// test unless it exits 0.
func (in *install) kman(t *testing.T, args ...string) string {
	t.Helper()
	r := in.run(t, nil, "", args...)
	if r.code != 0 {
		t.Fatalf("kman %s exited %d:\n%s%s", strings.Join(args, " "), r.code, r.stdout, r.stderr)
	}
	return r.stdout
}

// kmanJSON runs the CLI with --json and decodes its output into v.
func (in *install) kmanJSON(t *testing.T, v any, args ...string) {
	t.Helper()
	out := in.kman(t, append(args, "--json")...)
	if err := json.Unmarshal([]byte(out), v); err != nil {
		t.Fatalf("kman %s --json printed what is not JSON (%v):\n%s", strings.Join(args, " "), err, out)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
