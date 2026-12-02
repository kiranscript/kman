package admin_test

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func (in *install) addEvents(t *testing.T, rows ...store.EventRow) {
	t.Helper()
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error { return tx.AddEvents(rows) }); err != nil {
		t.Fatal(err)
	}
}

func TestAKeysReadsSayWhenAndWhereItWasLastSeen(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	idle := in.createKey(t, admin.CreateKeyRequest{Name: "idle", Upstream: "openai"}).Key
	earlier, later := t0.Add(-time.Hour), t0.Add(-time.Minute)
	// The last request was refused, which is still the key being used, and came
	// from an address no database knows: the older country is not said of it.
	in.addEvents(t,
		store.EventRow{Time: earlier, Kind: "request", KeyID: k.ID, Country: "DE", ASN: 3320, ASOrg: "Deutsche Telekom AG", Client: "curl/8", Status: 200},
		store.EventRow{Time: later, Kind: "blocked", KeyID: k.ID, ASN: 64500, ASOrg: "Example Net", Client: "python-requests/2", Status: 403, BlockedCode: "key_disabled"},
	)

	want := admin.KeyLastSeen{At: later, ASN: "64500", ASOrg: "Example Net", Client: "python-requests/2"}
	got, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil || got.LastSeen == nil || *got.LastSeen != want {
		t.Errorf("GetKey: last seen %+v, %v; want %+v", got.LastSeen, err, want)
	}
	list, err := in.svc.ListKeys(as("owner"), admin.KeyQuery{})
	if err != nil {
		t.Fatal(err)
	}
	for _, listed := range list.Keys {
		switch {
		case listed.ID == k.ID && (listed.LastSeen == nil || *listed.LastSeen != want):
			t.Errorf("ListKeys: last seen %+v, want %+v", listed.LastSeen, want)
		case listed.ID == idle.ID && listed.LastSeen != nil:
			t.Errorf("a key never used was last seen %+v", listed.LastSeen)
		}
	}
	// Where it was seen is kept after the events are pruned, and a change to
	// the key records none of it.
	if _, err := in.svc.DisableKey(as("owner"), admin.ContainKeyRequest{ID: k.ID}); err != nil {
		t.Fatal(err)
	}
	for _, e := range in.latest(t, 1) {
		if strings.Contains(string(e.After), "last_seen") {
			t.Errorf("the audit log records where the key was seen: %s", e.After)
		}
	}
}
