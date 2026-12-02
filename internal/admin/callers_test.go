package admin_test

import (
	"reflect"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func TestAKeysCallersAreWhatCalledItInTheLastSevenDays(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	other := in.createKey(t, admin.CreateKeyRequest{Name: "other", Upstream: "openai"}).Key
	app := func(at time.Time, kind, address string) store.EventRow {
		return store.EventRow{Time: at, Kind: kind, KeyID: k.ID, ClientIP: address, Country: "DE", ASN: 3320, ASOrg: "Deutsche Telekom AG", Client: "curl/8", Status: 200}
	}
	in.addEvents(t,
		app(t0.Add(-8*days), "request", "203.0.113.7"), // before the week
		app(t0.Add(-6*days), "request", "203.0.113.7"),
		app(t0.Add(-2*time.Hour), "session", "203.0.113.8"),
		app(t0.Add(-time.Hour), "blocked", "198.51.100.9"),
		store.EventRow{Time: t0.Add(-time.Minute), Kind: "request", KeyID: k.ID, ClientIP: "192.0.2.4", Client: "python-requests/2", Status: 200},
		store.EventRow{Time: t0, Kind: "request", KeyID: other.ID, Client: "curl/8", Status: 200},
	)
	in.knownSource(t, "country", "DE", "home country", "")
	in.knownSource(t, "client", "curl/8", "our script", k.ID)
	in.knownSource(t, "cidr", "203.0.113.0/24", "office", "")

	// Without client addresses, callers differ by program, country and network
	// operator, and no network source says anything of an address.
	got, err := in.svc.KeyCallers(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.KeyID != k.ID || !got.Since.Equal(t0.Add(-7*days)) || got.Total != 2 || len(got.Callers) != 2 || !got.AddressesWithheld {
		t.Fatalf("KeyCallers = %+v", got)
	}
	newest, script := got.Callers[0], got.Callers[1]
	if newest.Client != "python-requests/2" || newest.Country != "" || newest.ASN != "" || newest.Address != "" || newest.Requests != 1 || len(newest.Known) != 0 {
		t.Errorf("the most recent caller = %+v", newest)
	}
	want := admin.KeyCaller{Client: "curl/8", Country: "DE", ASN: "3320", ASOrg: "Deutsche Telekom AG", Requests: 2, Refused: 1,
		FirstSeen: t0.Add(-6 * days), LastSeen: t0.Add(-time.Hour)}
	if labels := named(script.Known); !slices.Equal(labels, []string{"home country", "our script"}) {
		t.Errorf("known as %q", labels)
	}
	script.Known = nil
	if !reflect.DeepEqual(script, want) {
		t.Errorf("the script = %+v, want %+v", script, want)
	}

	in.exposeClients(t, true)
	got, err = in.svc.KeyCallers(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil || got.Total != 4 || got.AddressesWithheld {
		t.Fatalf("with client addresses on = %+v, %v", got, err)
	}
	for _, c := range got.Callers {
		if c.Address == "203.0.113.8" && !slices.Equal(named(c.Known), []string{"home country", "office", "our script"}) {
			t.Errorf("the caller from the office is known as %q", named(c.Known))
		}
	}
}

func TestAKeysCallersAreCutToTheMostRecentAndCounted(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	var rows []store.EventRow
	for i := range 60 {
		rows = append(rows, store.EventRow{Time: t0.Add(-time.Duration(i) * time.Minute), Kind: "request", KeyID: k.ID, Client: "agent/" + strconv.Itoa(i), Status: 200})
	}
	in.addEvents(t, rows...)
	got, err := in.svc.KeyCallers(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil || got.Total != 60 || len(got.Callers) != 50 || got.Callers[0].Client != "agent/0" {
		t.Errorf("%d of %d callers, the first %+v, %v", len(got.Callers), got.Total, got.Callers[:1], err)
	}
	if _, err := in.svc.KeyCallers(as("owner"), admin.KeyRef{ID: "nokey"}); code(err) != admin.CodeNotFound {
		t.Errorf("of no key: %v", err)
	}
}
