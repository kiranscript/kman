package detect_test

import (
	"context"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

// elsewhere is a refused request that named the key from a place it has never
// been used from, without a working secret.
func elsewhere(at time.Time, mut func(*events.Event)) events.Event {
	return ev(at, func(e *events.Event) {
		e.Kind, e.Status, e.BlockedCode, e.Unproven = events.KindBlocked, 401, "invalid_key", true
		e.Country, e.ASN, e.ASOrg, e.Client = "DE", 64999, "Elsewhere Net", "curl/8"
		e.ClientIP = netip.MustParseAddr("203.0.113.9")
		if mut != nil {
			mut(e)
		}
	})
}

func (r *rig) places(kind string) map[string]store.PlaceRow {
	r.t.Helper()
	out := map[string]store.PlaceRow{}
	if err := r.store.Do(context.Background(), func(tx *store.Tx) error {
		rows, err := tx.Places("abcd1234", kind)
		for _, p := range rows {
			out[p.Value] = p
		}
		return err
	}); err != nil {
		r.t.Fatal(err)
	}
	return out
}

// Anyone who knows a key's id, which is not a secret, can send it with any
// secret. That is recorded as a refusal of the key, and it must not raise a
// location rule, or teach kman the place so that a real use from it is quiet.
func TestARequestWithoutTheSecretNeitherRaisesALocationRuleNorTeachesAPlace(t *testing.T) {
	r := learned(t)
	r.mustWrite(elsewhere(afterLearning, nil), elsewhere(afterLearning.Add(time.Second), nil))
	if got := r.alerts.got(); len(got) != 0 {
		t.Fatalf("alerts = %+v, want none", got)
	}
	if de := r.places("country")["DE"]; de.Count != 0 || de.Blocked != 2 || de.Unproven != 2 {
		t.Errorf("the place is %+v, want it recorded as 2 refusals without the secret", de)
	}
	r.mustWrite(elsewhere(afterLearning.Add(time.Minute), func(e *events.Event) {
		e.Kind, e.Status, e.BlockedCode, e.Unproven = events.KindRequest, 200, "", false
	}))
	var rules []string
	for _, a := range r.alerts.got() {
		rules = append(rules, a.inc.Rules()...)
		if want := "1 usual network"; strings.Contains(a.det.EvidenceJSON, "usual networks") && !strings.Contains(a.det.EvidenceJSON, want) {
			t.Errorf("evidence %s counts a refused place as usual", a.det.EvidenceJSON)
		}
	}
	for _, want := range []string{"new_country", "new_asn", "new_network", "new_client"} {
		if !slices.Contains(rules, want) {
			t.Errorf("a real use from the place raised %v, want %s too", rules, want)
		}
	}
	// A place counts what both kinds of request did.
	if de := r.places("country")["DE"]; de.Count != 1 || de.Blocked != 2 || de.Unproven != 2 {
		t.Errorf("the place is %+v, want 1 forwarded and 2 refused without the secret", de)
	}
}

// A flood of made-up places by someone with only the id cannot fill the places a
// key keeps, past which a new place raises nothing.
func TestPlacesWithoutTheSecretDoNotUseUpTheKeysPlaces(t *testing.T) {
	r := learned(t)
	var flood []events.Event
	for i := range store.MaxPlacesPerKind + 5 {
		flood = append(flood, elsewhere(afterLearning, func(e *events.Event) {
			e.ClientIP, e.Client = netip.AddrFrom4([4]byte{10, byte(i >> 8), byte(i), 1}), "c"+strconv.Itoa(i)+"/1"
		}))
	}
	r.mustWrite(flood...)
	if got := len(r.places("client")); got > store.MaxPlacesPerKind+2 {
		t.Errorf("%d client places kept", got)
	}
	r.mustWrite(ev(afterLearning.Add(time.Hour), func(e *events.Event) { e.Client = "thief/1" }))
	if got := r.alerts.got(); len(got) != 1 || got[0].det.Rule != "new_client" {
		t.Errorf("alerts = %+v, want new_client for the real use", got)
	}
}

// The use of a secret that was rotated out raises retired_secret, high, whether
// or not the key has finished learning, and from a place the key knows too.
func TestARotatedOutSecretRaisesRetiredSecret(t *testing.T) {
	r := newRig(t)
	rotated := t0.Add(-time.Hour)
	r.mustWrite(elsewhere(t0, func(e *events.Event) { e.SecretRotatedAt = rotated }))
	got := r.alerts.got()
	if len(got) != 1 || got[0].det.Rule != detect.RuleRetiredSecret || got[0].det.Severity != store.SeverityHigh || got[0].inc.KeyID != "abcd1234" {
		t.Fatalf("alerts = %+v, want one high retired_secret", got)
	}
	for _, want := range []string{`"country":"DE"`, `"client":"curl/8"`, `"address":"203.0.113.9"`, "rotated out on 2026-", "invalid_key"} {
		if !strings.Contains(got[0].det.EvidenceJSON, want) {
			t.Errorf("evidence %s lacks %s", got[0].det.EvidenceJSON, want)
		}
	}
	// Using it again is a repeat, which is counted and does not alert.
	r.mustWrite(elsewhere(t0.Add(time.Minute), func(e *events.Event) { e.SecretRotatedAt = rotated }))
	if len(r.alerts.got()) != 1 || r.alerts.wakes != 1 {
		t.Errorf("alerts = %d, wakes = %d, want 1 and 1", len(r.alerts.got()), r.alerts.wakes)
	}
}

// A rotation that answered an incident said the secret had leaked, so its use
// after that is the leak carrying on: critical.
func TestARetiredSecretOfARotationThatAnsweredAnIncidentIsCritical(t *testing.T) {
	r := newRig(t)
	answered, routine := t0.Add(-2*time.Hour), t0.Add(-time.Hour)
	if err := r.store.Do(context.Background(), func(tx *store.Tx) error {
		inc, err := tx.CreateIncident(store.Incident{KeyID: "abcd1234", Severity: store.SeverityHigh, RulesJSON: `["new_country"]`, Detections: 1, OpenedAt: answered, LastFiredAt: answered})
		if err != nil {
			return err
		}
		inc.State, inc.Resolution, inc.ResolvedAt, inc.ResolvedBy = store.IncidentResolved, store.ResolutionConfirmed, answered, "owner"
		if _, err := tx.UpdateIncident(inc); err != nil {
			return err
		}
		for _, e := range []store.AuditEntry{
			{TS: answered, IncidentID: inc.ID},
			{TS: routine},
		} {
			e.Actor, e.Action, e.TargetKind, e.TargetID = "owner", "key.rotate", "key", "abcd1234"
			if _, err := tx.AppendAudit(e); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	r.mustWrite(elsewhere(t0, func(e *events.Event) { e.SecretRotatedAt = routine }))
	r.mustWrite(elsewhere(t0.Add(time.Second), func(e *events.Event) { e.SecretRotatedAt = answered }))
	got := r.alerts.got()
	if len(got) != 2 || got[0].det.Severity != store.SeverityHigh || got[1].det.Severity != store.SeverityCritical || got[1].change != "escalated" {
		t.Fatalf("alerts = %+v, want high for the routine rotation, then an escalation to critical", got)
	}
	if !strings.Contains(got[1].det.EvidenceJSON, "answered incident 1") {
		t.Errorf("evidence %s does not name the incident the rotation answered", got[1].det.EvidenceJSON)
	}
}

func TestAKeyMayTurnRetiredSecretOffAndAThiefHammeringIsBounded(t *testing.T) {
	r := newRig(t)
	var burst []events.Event
	for i := range 500 {
		burst = append(burst, elsewhere(t0.Add(time.Duration(i)*time.Millisecond), func(e *events.Event) {
			e.SecretRotatedAt, e.ClientIP = t0.Add(-time.Hour), netip.AddrFrom4([4]byte{10, byte(i >> 8), byte(i), 1})
		}))
	}
	r.mustWrite(burst...)
	got := r.alerts.got()
	if len(got) != 1 {
		t.Fatalf("%d alerts for one burst, want 1", len(got))
	}
	var rows int
	var inc store.Incident
	if err := r.store.Do(context.Background(), func(tx *store.Tx) (err error) {
		if inc, err = tx.UnresolvedIncident("abcd1234"); err != nil {
			return err
		}
		n, err := tx.CountDetections(inc.ID, 1000)
		rows = int(n)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if inc.Detections != 500 || rows > detect.MaxRetiredPerKeyPerBatch || !inc.LastFiredAt.Equal(t0.Add(499*time.Millisecond)) {
		t.Errorf("the incident counts %d in %d rows, last fired %v", inc.Detections, rows, inc.LastFiredAt)
	}

	off := newRig(t)
	if err := off.store.Do(context.Background(), func(tx *store.Tx) error {
		k, err := tx.Key("abcd1234")
		if err != nil {
			return err
		}
		k.PolicyJSON = `{"detect":{"retired_secret":false}}`
		_, err = tx.UpdateKey(k)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	off.mustWrite(elsewhere(t0, func(e *events.Event) { e.SecretRotatedAt = t0.Add(-time.Hour) }))
	if got := off.alerts.got(); len(got) != 0 {
		t.Errorf("alerts = %+v, want none: the key turned the rule off", got)
	}
}
