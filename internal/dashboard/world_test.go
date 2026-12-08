package dashboard

// The world: what an install holds for the pages to show. Tests seed it through
// the admin commands, and through the store and detect for what no command makes.

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/alerts"
	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

type world struct {
	db     *store.Store
	engine *detect.Engine

	bus *events.Bus
	// priceAge is how old the built-in price table is.
	priceAge time.Duration

	spendLock sync.Mutex
	spent     map[string]admin.KeySpend // by key id: what is spent, beside the policy's caps
}

type testMasterKey struct{}

func (testMasterKey) MasterKey() ([]byte, error) { return make([]byte, vault.KeySize), nil }
func (testMasterKey) String() string             { return "the test's master key" }

// furnish makes the admin service of the install as serve wires it, over o's
// store and clock.
func (d *live) furnish(o admin.Options) {
	t := d.t
	t.Helper()
	keys, wrapped, err := vault.Create(testMasterKey{}, "dek_test", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(keys.Close)
	if err := o.Store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{ID: wrapped.ID, Wrapped: wrapped.Wrapped, Nonce: wrapped.Nonce, KEKFingerprint: wrapped.Fingerprint, CreatedAt: o.Now()})
	}); err != nil {
		t.Fatal(err)
	}
	reg := registry.New()
	if o.NormalizePolicy == nil {
		o.NormalizePolicy = policy.Normalize
	}
	o.Vault, o.Presets, o.Apply, o.Spend = keys, profiles.Presets(), reg.Apply, d.spend
	o.Prices = d.prices
	d.bus = runBus(t)
	o.Events = d.bus
	o.ProxyURL = func() string { return "http://127.0.0.1:8080" }
	o.Alerts = alerts.New(alerts.Options{Store: o.Store, Secret: keys.Credential, Now: o.Now})
	d.engine = detect.New(detect.Options{Store: o.Store, Now: o.Now})
	d.svc = admin.New(o)
}

func (w *world) spend(keyID, policyJSON string) admin.KeySpend {
	w.spendLock.Lock()
	defer w.spendLock.Unlock()
	s := w.spent[keyID]
	caps, _ := policy.Parse(policyJSON)
	s.Today.CapMicro, s.Month.CapMicro = caps.DailyCapMicro, caps.MonthlyCapMicro
	return s
}

// runBus is an event bus that hands events on until the test ends.
func runBus(t *testing.T) *events.Bus {
	bus := events.New(events.Options{Capacity: 20000})
	ctx, stop := context.WithCancel(context.Background())
	var done sync.WaitGroup
	done.Go(func() { bus.Run(ctx) })
	t.Cleanup(func() { stop(); done.Wait() })
	return bus
}

// prices is a table with one global model, as old as the test says.
func (w *world) prices() admin.PriceTable {
	return admin.PriceTable{GeneratedAt: time.Now().Add(-w.priceAge), StaleAfter: 60 * 24 * time.Hour,
		Models: []admin.PriceModel{{Model: "gpt-5.4", Mode: "chat", InputMicro: 1, OutputMicro: 1, MaxOutput: 1}}}
}

// spends sets what a key has spent today and this month, in microdollars.
func (w *world) spends(keyID string, today, month int64) {
	w.spendLock.Lock()
	defer w.spendLock.Unlock()
	if w.spent == nil {
		w.spent = map[string]admin.KeySpend{}
	}
	w.spent[keyID] = admin.KeySpend{Today: admin.SpendPeriod{CostMicro: today}, Month: admin.SpendPeriod{CostMicro: month}}
}

const worldSecret = "sk-world-credential-0123456789abcdef0123456789"

// upstream adds an upstream from a preset, with a credential of the same name
// followed by -prod.
func (d *live) upstream(preset string) admin.Upstream {
	d.t.Helper()
	u, err := d.svc.AddUpstream(d.asOwner(d.t.Context()), admin.AddUpstreamRequest{Preset: preset,
		Credential: &admin.NewCredential{Name: preset + "-prod", Secret: worldSecret}})
	if err != nil {
		d.t.Fatal(err)
	}
	return u
}

// A policy that leaves a key nothing to be at risk for.
const safePolicy = `{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":10000000}`

func (d *live) key(name, upstream, policyJSON string) admin.CreatedKey {
	d.t.Helper()
	k, err := d.svc.CreateKey(d.asOwner(d.t.Context()), admin.CreateKeyRequest{Name: name, Upstream: upstream, Policy: []byte(policyJSON)})
	if err != nil {
		d.t.Fatal(err)
	}
	return k
}

func (d *live) canary(name, planted string) admin.CreatedCanary {
	d.t.Helper()
	c, err := d.svc.CreateCanary(d.asOwner(d.t.Context()), admin.CreateCanaryRequest{Name: name, Planted: planted})
	if err != nil {
		d.t.Fatal(err)
	}
	return c
}

// fire raises a detection for a key, as a rule does, and returns its incident.
func (d *live) fire(keyID, rule string, severity store.Severity, ago time.Duration, evidence store.Evidence) store.Incident {
	d.t.Helper()
	return d.fireAt(keyID, rule, severity, time.Now().Add(-ago), evidence)
}

func (d *live) fireAt(keyID, rule string, severity store.Severity, at time.Time, evidence store.Evidence) store.Incident {
	d.t.Helper()
	out, err := d.engine.RaiseNow(context.WithoutCancel(d.t.Context()), detect.Detection{KeyID: keyID, Rule: rule, Severity: severity, At: at, Evidence: evidence})
	if err != nil {
		d.t.Fatal(err)
	}
	return out.Incident
}

// useCanary records a use of a canary and the incident it opens, as the
// priority lane does.
func (d *live) useCanary(keyID string, evidence store.Evidence) store.Incident {
	d.t.Helper()
	var out detect.Outcome
	if err := d.db.Do(d.t.Context(), func(tx *store.Tx) (err error) {
		if _, _, err = tx.RecordCanaryUse(keyID, time.Now(), store.CanaryUse{Country: evidence.Country, Client: evidence.Client}); err != nil {
			return err
		}
		out, err = d.engine.Raise(tx, detect.Detection{KeyID: keyID, Rule: "canary", Severity: store.SeverityCritical, At: time.Now(), Evidence: evidence, Silent: true})
		return err
	}); err != nil {
		d.t.Fatal(err)
	}
	return out.Incident
}

// newCountry is what the new-country rule sees.
func newCountry(country string) store.Evidence {
	return store.Evidence{Address: "198.51.100.9", Network: "198.51.100.0/24", Country: country, ASN: 64500, ASOrg: "Example Net",
		Client: "curl/8", Observed: "new country " + country, Baseline: "US (412 requests)"}
}

// called records a request a key made, as the event writer does.
func (d *live) called(keyID, client string, ago time.Duration) {
	d.t.Helper()
	if err := d.db.Do(d.t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: time.Now().Add(-ago), Kind: "request", KeyID: keyID, Client: client, Operation: "POST /v1/chat/completions", Status: 200}})
	}); err != nil {
		d.t.Fatal(err)
	}
}

// resolve ends an incident.
func (d *live) resolve(id int64, as string) {
	d.t.Helper()
	if _, err := d.svc.ResolveIncident(d.asOwner(d.t.Context()), admin.ResolveIncidentRequest{ID: id, As: as}); err != nil {
		d.t.Fatal(err)
	}
}

// actions are the audit log's entries from the first on, as "actor action".
func (d *live) actions() []string {
	d.t.Helper()
	page, err := d.svc.Audit(d.asOwner(d.t.Context()), admin.AuditQuery{Limit: 1000})
	if err != nil {
		d.t.Fatal(err)
	}
	var out []string
	for _, e := range page.Entries {
		out = append(out, strings.TrimSpace(e.Actor+" "+e.Action))
	}
	return out
}

func adminRef(id int64) admin.IncidentRef { return admin.IncidentRef{ID: id} }

func containRequest(key string) admin.ContainKeyRequest { return admin.ContainKeyRequest{ID: key} }

// known adds a known source, for one key or, with "", for every key.
func (d *live) known(kind, value, label, key string) admin.KnownSource {
	d.t.Helper()
	k, err := d.svc.AddKnownSource(d.asOwner(d.t.Context()), admin.AddKnownSourceRequest{Kind: kind, Value: value, Label: label, Key: key})
	if err != nil {
		d.t.Fatal(err)
	}
	return k
}
