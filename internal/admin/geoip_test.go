package admin_test

import (
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
)

// A table of where requests came from shows no country or network when kman has
// no GeoIP database, and the responses say whether it has one, so a client can
// tell that from an address no database holds.
func TestTheResponsesSayWhichGeoIPDatabasesKmanHas(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	read := func() map[string]admin.GeoIP {
		callers, err := in.svc.KeyCallers(as("owner"), admin.KeyRef{ID: k.ID})
		if err != nil {
			t.Fatal(err)
		}
		places, err := in.svc.Places(as("owner"), admin.PlaceQuery{ID: k.ID})
		if err != nil {
			t.Fatal(err)
		}
		events, err := in.svc.Events(as("owner"), admin.EventQuery{})
		if err != nil {
			t.Fatal(err)
		}
		return map[string]admin.GeoIP{"callers": callers.GeoIP, "places": places.GeoIP, "events": events.GeoIP}
	}
	for name, got := range read() {
		if got != (admin.GeoIP{}) {
			t.Errorf("%s: with no databases, geoip = %+v", name, got)
		}
	}
	in.geoip = admin.GeoIP{Country: true}
	in.svc = in.service(profiles.Presets())
	for name, got := range read() {
		if got != (admin.GeoIP{Country: true}) {
			t.Errorf("%s: with a country database, geoip = %+v", name, got)
		}
	}
}
