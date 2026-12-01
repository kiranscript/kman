package admin_test

import (
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func (in *install) knownSource(t *testing.T, kind, value, label, key string) {
	t.Helper()
	if _, err := in.svc.AddKnownSource(as("owner"), admin.AddKnownSourceRequest{Kind: kind, Value: value, Label: label, Key: key}); err != nil {
		t.Fatal(err)
	}
}

// named is the labels of the known sources that name something.
func named(sources []admin.SourceMatch) []string {
	var labels []string
	for _, s := range sources {
		labels = append(labels, s.Label)
	}
	return labels
}

func TestPlacesFlagTheKnownSourcesThatNameThem(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	other := in.createKey(t, admin.CreateKeyRequest{Name: "other", Upstream: "openai"}).Key
	in.exposeClients(t, true)
	in.addEvents(t, store.EventRow{Time: t0.Add(-time.Hour), Kind: "request", KeyID: k.ID, ClientIP: "203.0.113.7", Country: "DE", ASN: 3320, Client: "curl/8", Status: 200})
	in.knownSource(t, "country", "DE", "home country", "")
	in.knownSource(t, "asn", "AS3320", "home provider", k.ID)
	in.knownSource(t, "client", "curl/8", "another key's tool", other.ID)
	in.knownSource(t, "cidr", "203.0.0.0/16", "office", "")
	in.knownSource(t, "cidr", "203.0.113.7", "one machine", "")

	got, err := in.svc.Places(as("owner"), admin.PlaceQuery{ID: k.ID})
	if err != nil {
		t.Fatal(err)
	}
	flagged := map[string][]string{}
	for _, p := range got.Places {
		flagged[p.Kind] = named(p.Known)
	}
	// A network is named only by a source that holds all of it, and a source of
	// another key says nothing of this one.
	for kind, want := range map[string][]string{"country": {"home country"}, "asn": {"home provider"}, "client": nil, "network": {"office"}} {
		if !slices.Equal(flagged[kind], want) {
			t.Errorf("%s is flagged %q, want %q", kind, flagged[kind], want)
		}
	}
}
