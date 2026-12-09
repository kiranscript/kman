package admin_test

import (
	"context"
	"net/netip"
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/registry"
)

// retiredEntry is what the request path holds of a rotated-out secret.
func (in *install) retiredEntry(t *testing.T, keyID string, secret admin.Secret) (registry.RetiredSecret, bool) {
	t.Helper()
	route, ok := in.reg.Lookup(keyID)
	if !ok {
		t.Fatalf("the registry has no key %s", keyID)
	}
	h := hashOfSecret(t, string(secret))
	for _, s := range route.Key.Retired {
		if s.Hash == h {
			return s, true
		}
	}
	return registry.RetiredSecret{}, false
}

// The request path is told which secrets a key has retired, when each was
// replaced and for how long its hash is kept, so that it can say that one was
// used. A secret in its grace is one that will be retired when the grace ends.
func TestTheRequestPathIsToldOfTheRetiredSecrets(t *testing.T) {
	const kept = 30 * 24 * time.Hour
	in, created := rotatable(t)
	id, first := created.Key.ID, created.Secret
	if _, ok := in.retiredEntry(t, id, first); ok {
		t.Error("a key's only secret is published as retired")
	}

	in.now = in.now.Add(hour)
	rotatedFirst := in.now
	second := in.rotate(t, id, 2*hour).Secret
	got, ok := in.retiredEntry(t, id, first)
	if want := (registry.RetiredSecret{Hash: got.Hash, ReplacedAt: rotatedFirst, From: rotatedFirst.Add(2 * hour), Until: rotatedFirst.Add(2*hour + kept)}); !ok ||
		!got.ReplacedAt.Equal(want.ReplacedAt) || !got.From.Equal(want.From) || !got.Until.Equal(want.Until) {
		t.Errorf("a secret in its grace: %+v %v, want %+v", got, ok, want)
	}
	if _, ok := in.retiredEntry(t, id, second); ok {
		t.Error("the current secret is published as retired")
	}

	// A rotation inside the grace retires both older secrets at once, and each
	// keeps the time of the rotation that replaced it.
	in.now = in.now.Add(hour)
	rotatedSecond := in.now
	in.rotate(t, id, 0)
	for _, c := range []struct {
		what     string
		secret   admin.Secret
		replaced time.Time
	}{{"the first", first, rotatedFirst}, {"the second", second, rotatedSecond}} {
		got, ok := in.retiredEntry(t, id, c.secret)
		if !ok || !got.ReplacedAt.Equal(c.replaced) || !got.From.Equal(rotatedSecond) || !got.Until.Equal(rotatedSecond.Add(kept)) {
			t.Errorf("%s secret: %+v %v, want replaced %v and retired from %v", c.what, got, ok, c.replaced, rotatedSecond)
		}
		if in.works(t, id, c.secret) {
			t.Errorf("%s secret works", c.what)
		}
	}
}

// The whole of what the admin API says of a rotated-out secret used again and of
// a request that held only the key's id.
func TestWhatAUseWithoutTheSecretShows(t *testing.T) {
	in, created := rotatable(t)
	id := created.Key.ID
	engine := detect.New(detect.Options{Store: in.store, Now: func() time.Time { return in.now }})
	write := func(e events.Event) {
		t.Helper()
		e.Time, e.KeyID = in.now, id
		if err := events.SQLite(in.store, engine).AddEvents(context.Background(), []events.Event{e}); err != nil {
			t.Fatal(err)
		}
	}
	write(events.Event{Kind: events.KindRequest, Status: 200, Country: "US", Client: "openai-python/3"})
	used := in.now
	in.now = in.now.Add(hour)
	in.rotate(t, id, 0)
	in.now = in.now.Add(hour)
	write(events.Event{Kind: events.KindBlocked, Status: 401, BlockedCode: "invalid_key", Unproven: true,
		SecretRotatedAt: used.Add(hour), Country: "DE", ASN: 64999, ASOrg: "Elsewhere Net", Client: "curl/8",
		ClientIP: netip.MustParseAddr("203.0.113.9")})

	k, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: id})
	if err != nil {
		t.Fatal(err)
	}
	if k.LastSeen == nil || !k.LastSeen.At.Equal(used) || k.LastSeen.Country != "US" {
		t.Errorf("last seen = %+v, want the last use with a working secret", k.LastSeen)
	}
	places, err := in.svc.Places(as("owner"), admin.PlaceQuery{ID: id, Kind: "country"})
	if err != nil {
		t.Fatal(err)
	}
	// The place the key was used from comes first, though the refusal is newer.
	if len(places.Places) != 2 || places.Places[1].Value != "DE" || places.Places[1].Refused != 1 || places.Places[1].WithoutSecret != 1 || places.Places[0].WithoutSecret != 0 {
		t.Errorf("places = %+v", places.Places)
	}
	log, err := in.svc.Events(as("owner"), admin.EventQuery{Key: id})
	if err != nil {
		t.Fatal(err)
	}
	if e := log.Events[0]; e.KeyName != "my-app" || e.ASNLabel != "Elsewhere Net" || e.RefusalCode != "invalid_key" {
		t.Errorf("event = %+v, want it recorded against my-app", e)
	}

	list, err := in.svc.ListIncidents(as("owner"), admin.IncidentQuery{})
	if err != nil || len(list.Incidents) != 1 {
		t.Fatalf("incidents = %+v, %v", list, err)
	}
	got, err := in.svc.GetIncident(as("owner"), admin.IncidentRef{ID: list.Incidents[0].ID})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Rules, []string{admin.RuleRetiredSecret}) || got.Severity != "high" || got.KeyID != id {
		t.Errorf("incident = %+v", got.Incident)
	}
	// Saying it was you must not tell kman to trust where an old secret came from.
	if len(got.Candidates) != 0 {
		t.Errorf("known source candidates = %+v, want none", got.Candidates)
	}
}
