package admin_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// exposure is the install's exposure findings by rule, for one key.
func (in *install) exposure(t *testing.T) admin.Exposure {
	t.Helper()
	got, err := in.svc.Exposure(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func rulesOf(e admin.Exposure, keyID string) []string {
	var out []string
	for _, f := range e.Findings {
		if f.KeyID == keyID {
			out = append(out, f.Rule)
		}
	}
	return out
}

// used records one forwarded request by the key, at the time.
func (in *install) used(t *testing.T, keyID string, at time.Time) {
	t.Helper()
	err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: at, Kind: "request", KeyID: keyID, Status: 200}})
	})
	if err != nil {
		t.Fatal(err)
	}
}

func locked(cidr string) json.RawMessage {
	return json.RawMessage(`{"allowed_cidrs":["` + cidr + `"]}`)
}

func TestAKeyOpenToEveryAddressIsFoundWithTheCommandThatFixesIt(t *testing.T) {
	in, _ := withCredential(t)
	open := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	byNet := in.createKey(t, admin.CreateKeyRequest{Name: "by-net", Upstream: "openai", Policy: locked("203.0.113.0/24")}).Key

	got := in.exposure(t)
	if r := rulesOf(got, open.ID); len(r) != 1 || r[0] != admin.ExposureOpenToEveryAddress {
		t.Fatalf("an unlocked key's findings = %v, want %s", r, admin.ExposureOpenToEveryAddress)
	}
	if r := rulesOf(got, byNet.ID); len(r) != 0 {
		t.Errorf("a key locked to a network has findings %v", r)
	}
	f := got.Findings[0]
	if f.Name != "my-app" || f.Fix != `Update key my-app policy in the dashboard or via PATCH /admin/v1/keys/my-app with policy {"allowed_cidrs":["<network/bits>"]}` {
		t.Errorf("finding = %+v, want the remediation that locks it, with a placeholder to read", f)
	}
	if got.KeysChecked != 2 {
		t.Errorf("KeysChecked = %d, want 2", got.KeysChecked)
	}
}

// With client addresses on, the fix names the networks the key is used from. A
// network kman only refused, or one that named the key without its secret, is no
// place the key is used from, and may be a thief's.
func TestTheLockFixNamesTheNetworksTheKeyWasUsedFromOnlyWithAddressesOn(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	event := func(kind, ip string, unproven bool) store.EventRow {
		return store.EventRow{Time: t0, Kind: kind, KeyID: k.ID, ClientIP: ip, Status: 200, Unproven: unproven}
	}
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			event("request", "203.0.113.7", false),
			event("request", "198.51.100.9", false),
			event("request", "2001:db8:1:2::3", false),
			event("blocked", "192.0.2.44", false),
			event("blocked", "100.64.0.1", true),
		})
	}); err != nil {
		t.Fatal(err)
	}

	f := in.exposure(t).Findings[0]
	if !strings.Contains(f.Fix, `["<network/bits>"]`) || strings.Contains(f.Fix+f.Message, "203.0.113") {
		t.Errorf("with addresses off the finding gives out a network: %+v", f)
	}

	on := true
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	f = in.exposure(t).Findings[0]
	const fix = `Update key my-app policy in the dashboard or via PATCH /admin/v1/keys/my-app with policy {"allowed_cidrs":["198.51.100.0/24","2001:db8:1:2::/64","203.0.113.0/24"]}`
	if f.Fix != fix {
		t.Errorf("Fix = %s\nwant  %s", f.Fix, fix)
	}
	if strings.Contains(f.Message, "<network/bits>") || !strings.Contains(f.Message, "check that each is yours") {
		t.Errorf("message = %q, want it to say the networks need checking", f.Message)
	}
	if _, err := in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: k.ID, Policy: json.RawMessage(`{"allowed_cidrs":["198.51.100.0/24","2001:db8:1:2::/64","203.0.113.0/24"]}`)}); err != nil {
		t.Errorf("the policy the fix names is refused: %v", err)
	}
}

// A lock that named only some of a key's networks would cut off the rest.
func TestTheLockFixKeepsThePlaceholderWhenThereAreTooManyNetworksToName(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	on := true
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	for i := range 17 {
		if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
			return tx.AddEvents([]store.EventRow{{Time: t0, Kind: "request", KeyID: k.ID, ClientIP: fmt.Sprintf("10.0.%d.1", i), Status: 200}})
		}); err != nil {
			t.Fatal(err)
		}
	}
	f := in.exposure(t).Findings[0]
	if !strings.Contains(f.Fix, `["<network/bits>"]`) || !strings.Contains(f.Message, "Replace <network/bits>") {
		t.Errorf("finding = %+v, want the placeholder", f)
	}
}

func TestACountryLockAloneMeansTheKeyIsNotOpenToEveryAddress(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Upstream: "openai", Policy: json.RawMessage(`{"allowed_countries":["DE"]}`)}).Key
	if r := rulesOf(in.exposure(t), k.ID); len(r) != 0 {
		t.Errorf("a key locked to a country has findings %v", r)
	}
}

func TestTheFixForAnOpenKeyKeepsTheRestOfItsPolicy(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Upstream: "openai", Policy: json.RawMessage(`{"daily_cap_micro":5000000}`)}).Key
	f := in.exposure(t).Findings[0]
	// The command names an unnamed key by its id, and keeps the cap: update --policy replaces the whole policy.
	if !strings.HasPrefix(f.Fix, "Update key "+k.ID+" policy in the dashboard or via PATCH /admin/v1/keys/"+k.ID) || !strings.Contains(f.Fix, `"daily_cap_micro":5000000`) {
		t.Errorf("fix = %q, want it to name the key by id and keep the daily cap", f.Fix)
	}
}

func TestAFindingGoesWhenTheKeyIsFixed(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	if _, err := in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: k.ID, Policy: locked("198.51.100.0/24")}); err != nil {
		t.Fatal(err)
	}
	if got := in.exposure(t); len(got.Findings) != 0 {
		t.Errorf("findings after the fix = %+v", got.Findings)
	}
}

func TestAKeyThatNeverExpiresIsFoundAndTheFixStaysInsideTheMaximumLifetime(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "old", Upstream: "openai", Policy: locked("203.0.113.0/24")}).Key
	in.sqlExec(t, `UPDATE virtual_keys SET expires_at = NULL WHERE key_id = ?`, k.ID)
	f := in.exposure(t).Findings
	if len(f) != 1 || f[0].Rule != admin.ExposureNeverExpires || f[0].Fix != "Set an expiry (90d) for key old in the dashboard or via PATCH /admin/v1/keys/old" {
		t.Fatalf("findings = %+v, want never_expires fixed by 90d expiry (the default TTL)", f)
	}

	// Past the maximum lifetime (a year after creation) update ttl_seconds would be refused, so the fix is to replace the key.
	in.now = t0.Add(400 * days)
	f = in.exposure(t).Findings
	if len(f) < 1 || f[0].Rule != admin.ExposureNeverExpires || !strings.HasPrefix(f[0].Fix, "Revoke key old") {
		t.Errorf("findings = %+v, want a revoke, since the key cannot be given an expiry now", f)
	}

	// A key close to the maximum lifetime gets the time it has left.
	in.now = t0.Add(350 * days)
	f = in.exposure(t).Findings
	if len(f) < 1 || f[0].Fix != "Set an expiry (15d) for key old in the dashboard or via PATCH /admin/v1/keys/old" {
		t.Errorf("findings = %+v, want 15d expiry, what is left of the maximum lifetime", f)
	}
}

func TestAKeyUnusedForThirtyDaysIsFoundAndAKeyUsedSinceIsNot(t *testing.T) {
	in, _ := withCredential(t)
	ttl := seconds(300 * days)
	never := in.createKey(t, admin.CreateKeyRequest{Name: "never-used", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: ttl}).Key
	stale := in.createKey(t, admin.CreateKeyRequest{Name: "stale", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: ttl}).Key
	busy := in.createKey(t, admin.CreateKeyRequest{Name: "busy", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: ttl}).Key
	in.used(t, stale.ID, t0.Add(5*days))
	in.used(t, busy.ID, t0.Add(40*days))
	// A blocked attempt is not a use.
	in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: t0.Add(44 * days), Kind: "blocked", KeyID: stale.ID, Status: 403, BlockedCode: "address_not_allowed"}})
	})

	in.now = t0.Add(29 * days)
	if got := in.exposure(t); len(got.Findings) != 0 {
		t.Errorf("29 days in, findings = %+v, want none: nothing has been idle 30 days", got.Findings)
	}
	in.now = t0.Add(45 * days)
	got := in.exposure(t)
	if r := rulesOf(got, never.ID); len(r) != 1 || r[0] != admin.ExposureUnused {
		t.Errorf("a key never used in 45 days: %v", r)
	}
	if r := rulesOf(got, stale.ID); len(r) != 1 || r[0] != admin.ExposureUnused {
		t.Errorf("a key last used 40 days ago: %v", r)
	}
	if r := rulesOf(got, busy.ID); len(r) != 0 {
		t.Errorf("a key used 5 days ago: %v", r)
	}
	for _, f := range got.Findings {
		switch f.KeyID {
		case never.ID:
			if f.LastUsedAt != nil || !strings.Contains(f.Message, "never been used") || f.Fix != "Disable key never-used in the dashboard or via POST /admin/v1/keys/never-used/disable" {
				t.Errorf("never-used finding = %+v", f)
			}
		case stale.ID:
			if f.LastUsedAt == nil || !f.LastUsedAt.Equal(t0.Add(5*days)) || !strings.Contains(f.Message, "last used 2026-11-09") {
				t.Errorf("stale finding = %+v", f)
			}
		}
	}
}

// Traffic from before events shipped left no usage_hourly rows, so a key with no
// record is only unused if usage has been recorded for the whole 30 days.
func TestAKeyWithNoUsageRecordIsNotCalledUnusedUntilUsageHasBeenRecordedForTheWholeWindow(t *testing.T) {
	in, _ := withCredential(t)
	old := in.createKey(t, admin.CreateKeyRequest{Name: "old", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: seconds(300 * days)}).Key
	busy := in.createKey(t, admin.CreateKeyRequest{Name: "busy", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: seconds(300 * days)}).Key

	in.now = t0.Add(60 * days) // the key is 60 days old, and nothing has been recorded
	if r := rulesOf(in.exposure(t), old.ID); len(r) != 0 {
		t.Errorf("with no usage recorded at all, findings = %v, want none: kman cannot tell", r)
	}
	in.used(t, busy.ID, t0.Add(50*days)) // events started 10 days ago
	if r := rulesOf(in.exposure(t), old.ID); len(r) != 0 {
		t.Errorf("with usage recorded for 10 days, findings = %v, want none", r)
	}
	in.used(t, busy.ID, t0.Add(25*days)) // events started 35 days ago
	if r := rulesOf(in.exposure(t), old.ID); len(r) != 1 || r[0] != admin.ExposureUnused {
		t.Errorf("with usage recorded for 35 days, findings = %v, want unused", r)
	}
}

func TestExposureLooksOnlyAtKeysThatWorkNow(t *testing.T) {
	in, _ := withCredential(t)
	disabled := in.createKey(t, admin.CreateKeyRequest{Name: "disabled", Upstream: "openai"}).Key
	revoked := in.createKey(t, admin.CreateKeyRequest{Name: "revoked", Upstream: "openai"}).Key
	short := in.createKey(t, admin.CreateKeyRequest{Name: "short", Upstream: "openai", TTLSeconds: seconds(24 * time.Hour)}).Key
	in.createKey(t, admin.CreateKeyRequest{Name: "live", Upstream: "openai"})
	if _, err := in.svc.DisableKey(as("owner"), admin.ContainKeyRequest{ID: disabled.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := in.svc.RevokeKey(as("owner"), admin.ContainKeyRequest{ID: revoked.ID}); err != nil {
		t.Fatal(err)
	}
	in.now = t0.Add(2 * days)
	got := in.exposure(t)
	for _, k := range []admin.Key{disabled, revoked, short} {
		if r := rulesOf(got, k.ID); len(r) != 0 {
			t.Errorf("key %s has findings %v, but it cannot be used", k.Name, r)
		}
	}
	if got.KeysChecked != 1 || len(got.Findings) != 1 || got.Findings[0].Name != "live" {
		t.Errorf("got %+v, want only the live key checked", got)
	}
}

func TestEveryRuleThatAKeyBreaksIsAFindingOfItsOwn(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "bad", Upstream: "openai", TTLSeconds: seconds(300 * days)}).Key
	other := in.createKey(t, admin.CreateKeyRequest{Name: "other", Upstream: "openai", Policy: locked("203.0.113.0/24"), TTLSeconds: seconds(300 * days)}).Key
	in.used(t, other.ID, t0.Add(days)) // usage has been recorded for longer than the window
	in.sqlExec(t, `UPDATE virtual_keys SET expires_at = NULL WHERE key_id = ?`, k.ID)
	in.now = t0.Add(60 * days)
	r := rulesOf(in.exposure(t), k.ID)
	want := []string{admin.ExposureOpenToEveryAddress, admin.ExposureNeverExpires, admin.ExposureUnused}
	if strings.Join(r, ",") != strings.Join(want, ",") {
		t.Errorf("rules = %v, want %v", r, want)
	}
}

func TestExposureChangesNothingAndAuditsNothing(t *testing.T) {
	in, _ := withCredential(t)
	in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"})
	before := in.latest(t, 1)
	in.exposure(t)
	if after := in.latest(t, 1); len(after) != 1 || after[0].ID != before[0].ID {
		t.Errorf("exposure wrote an audit entry: %+v", after)
	}
}

func TestExposureNeedsACaller(t *testing.T) {
	in, _ := withCredential(t)
	if _, err := in.svc.Exposure(t.Context()); err == nil {
		t.Error("Exposure with no caller succeeded")
	}
}

func TestAnInstallWithNoKeysHasNoFindingsAndAnEmptyListNotNull(t *testing.T) {
	in := newInstall(t)
	got := in.exposure(t)
	b, _ := json.Marshal(got)
	if got.KeysChecked != 0 || !strings.Contains(string(b), `"findings":[]`) {
		t.Errorf("got %s", b)
	}
}
