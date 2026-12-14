package e2e_test

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// dbipMirror serves DB-IP Lite's files, as this month's, from a local server:
// no test reaches the real DB-IP. Every address on this machine is in the United
// States and in AS 64500, as far as the databases know.
func dbipMirror(t *testing.T) (url string, requests *atomic.Int64) {
	t.Helper()
	dir := t.TempDir()
	country := geoiptest.Write(t, dir, "c.mmdb", "DBIP-Country-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", Country: "US"}, geoiptest.Range{Network: "::1/128", Country: "US"})
	asn := geoiptest.Write(t, dir, "a.mmdb", "DBIP-ASN-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", ASN: 64500}, geoiptest.Range{Network: "::1/128", ASN: 64500})
	files := map[string][]byte{}
	for name, path := range map[string]string{"dbip-country-lite": country, "dbip-asn-lite": asn} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var packed bytes.Buffer
		zw := gzip.NewWriter(&packed)
		zw.Write(raw)
		zw.Close()
		for _, month := range []time.Time{time.Now().UTC(), time.Now().UTC().AddDate(0, -1, 0)} {
			files["/free/"+name+"-"+month.Format("2006-01")+".mmdb.gz"] = packed.Bytes()
		}
	}
	requests = new(atomic.Int64)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if body, ok := files[r.URL.Path]; ok {
			w.Write(body)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/free", requests
}

// geoipProxied starts kman with GeoIP databases loaded via online update in front of a mock upstream.
func geoipProxied(t *testing.T) (*proxied, *home) {
	t.Helper()
	p := behindKmanAPI(t, "generic-json")
	source, _ := dbipMirror(t)
	uiClient, origin := p.h.uiDashSession(t, p.s, defaultTestOperatorPassword)
	status, raw := uiJSONPost(t, uiClient, origin, "/ui/api/system/geoip/update", fmt.Sprintf(`{"source":%q}`, source))
	if status != http.StatusOK {
		t.Fatalf("POST /ui/api/system/geoip/update = %d: %s", status, raw)
	}
	return p, p.h
}

func TestAKeyLockedToNetworksFailsFromAnywhereElseThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json")
	// The test client is 127.0.0.1.
	p.setPolicy(`{"allowed_cidrs":["203.0.113.0/24"]}`)
	resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`))
	wantError(t, resp, body, http.StatusForbidden, "address_not_allowed")
	if n := len(p.mock.requests()); n != 0 {
		t.Errorf("the upstream got %d requests from a locked-out address", n)
	}

	p.setPolicy(`{"allowed_cidrs":["203.0.113.0/24","127.0.0.0/8"]}`)
	if resp, body = p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)); resp.StatusCode != 201 {
		t.Fatalf("from an allowed network = %d %s", resp.StatusCode, body)
	}
}

func TestAKeyLockedToCountriesFailsFromAnywhereElseThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	p, _ := geoipProxied(t)

	p.setPolicy(`{"allowed_countries":["de"]}`)
	resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`))
	wantError(t, resp, body, http.StatusForbidden, "address_not_allowed")
	if n := len(p.mock.requests()); n != 0 {
		t.Errorf("the upstream got %d requests from a locked-out country", n)
	}

	p.setPolicy(`{"allowed_countries":["DE","us"]}`)
	if resp, body = p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)); resp.StatusCode != 201 {
		t.Fatalf("from an allowed country = %d %s", resp.StatusCode, body)
	}
}

// With no database, a country lock is refused where it is set, with what to do.
func TestACountryLockIsRefusedAtConfigurationTimeWithNoDatabase(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json")
	_, err := p.api.UpdateKey(t.Context(), admin.KeyUpdate{
		ID:     p.keyID,
		Policy: json.RawMessage(`{"allowed_countries":["US"]}`),
	})
	if err == nil {
		t.Fatal("the lock was accepted with no GeoIP database")
	}
	for _, want := range []string{"country", "geoip", "/ui/settings/geoip"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the message %q does not mention %q", err, want)
		}
	}
	if _, err := p.api.CreateKey(t.Context(), admin.CreateKeyRequest{
		Name:     "other",
		Upstream: "mock",
		Policy:   json.RawMessage(`{"allowed_countries":["US"]}`),
	}); err == nil {
		t.Error("a key was created with a country lock and no database")
	}
	if resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)); resp.StatusCode != 201 {
		t.Errorf("the key kept working with its old policy: %d %s", resp.StatusCode, body)
	}
}

// Taking the databases away while a key is locked to countries must not leave
// the key unlocked: kman will not start.
func TestKmanWillNotStartWithCountryLockedKeysAndNoDatabase(t *testing.T) {
	t.Parallel()
	p, h := geoipProxied(t)
	p.setPolicy(`{"allowed_countries":["US"]}`)
	if resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)); resp.StatusCode != 201 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	p.s.cmd.Process.Kill()
	<-p.s.exited

	if err := os.RemoveAll(filepath.Join(h.dataDir(), "geoip")); err != nil {
		t.Fatal(err)
	}
	stdout, stderr, code := h.run(t, "serve")
	if code == 0 {
		t.Fatalf("kman started:\n%s", stdout)
	}
	for _, want := range []string{"locked to countries", "country_db"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("the message does not mention %q:\n%s", want, stderr)
		}
	}
}

func TestKmanWillNotStartWithAGeoIPDatabaseThatIsNotThere(t *testing.T) {
	t.Parallel()
	h := installed(t)
	h.appendConfig(t, "\ngeoip:\n  country_db: "+filepath.Join(h.dataDir(), "nowhere.mmdb")+"\n")
	_, stderr, code := h.run(t, "serve")
	if code == 0 || !strings.Contains(stderr, "/ui/settings/geoip") {
		t.Errorf("exit %d:\n%s", code, stderr)
	}
}

func TestGeoIPUpdateGoesWhereItIsToldAndNoWhereElse(t *testing.T) {
	t.Parallel()
	h := installed(t)
	source, requests := dbipMirror(t)
	if n := requests.Load(); n != 0 {
		t.Fatalf("%d requests before the update ran", n)
	}
	s := h.serve(t)
	uiClient, origin := h.uiDashSession(t, s, defaultTestOperatorPassword)
	status, raw := uiJSONPost(t, uiClient, origin, "/ui/api/system/geoip/update", fmt.Sprintf(`{"source":%q}`, source))
	if status != http.StatusOK {
		t.Fatalf("POST /ui/api/system/geoip/update = %d: %s", status, raw)
	}
	n := requests.Load()
	if n == 0 {
		t.Fatal("online GeoIP update made no requests to the mirror")
	}
	time.Sleep(200 * time.Millisecond)
	if got := requests.Load(); got != n {
		t.Errorf("serve made %d extra download requests", got-n)
	}
}

// A key's places come from its requests, forwarded and refused, through the real
// binary: the GeoIP lookup, the event writer, and /admin/v1/keys/{id}/places (#84).
func TestKeyPlacesSaysWhereAKeyWasUsedFromThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	p, _ := geoipProxied(t)
	if resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)); resp.StatusCode != 201 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	p.setPolicy(`{"allowed_countries":["DE"]}`)
	resp, body := p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`))
	wantError(t, resp, body, http.StatusForbidden, "address_not_allowed")

	p.api.mustUpdateSettings(t, admin.SettingsUpdate{ExposeClientAddresses: ptr(true)})

	// Events reach the store in batches, every 5 seconds.
	var got admin.KeyPlaces
	deadline := time.Now().Add(15 * time.Second)
	for {
		var err error
		got, err = p.api.Places(t.Context(), admin.PlaceQuery{ID: p.keyID})
		if err != nil {
			t.Fatalf("Places: %v", err)
		}
		if len(got.Places) == 4 && got.Places[0].Requests+got.Places[0].Refused == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("places never arrived: %+v", got)
		}
		time.Sleep(200 * time.Millisecond)
	}
	byKind := map[string]admin.Place{}
	for _, pl := range got.Places {
		byKind[pl.Kind] = pl
	}
	if c := byKind["country"]; c.Value != "US" || c.Requests != 1 || c.Refused != 1 {
		t.Errorf("country = %+v, want US, 1 forwarded and 1 refused", c)
	}
	if a := byKind["asn"]; a.Value != "64500" || a.Label != "Test Network" {
		t.Errorf("asn = %+v, want AS64500 labelled Test Network", a)
	}
	if n := byKind["network"]; n.Value != "127.0.0.0/24" && n.Value != "::/64" {
		t.Errorf("network = %+v, want the loopback network", n)
	}
	if c := byKind["client"]; c.Value != "go-http-client/1" || c.Requests != 1 || c.Refused != 1 {
		t.Errorf("client = %+v, want go-http-client/1, 1 forwarded and 1 refused", c)
	}
}
