package e2e_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// #89 through the real binary via /admin/v1: a key used from one country is, during its
// learning period, only recorded when it turns up in a second; once its policy
// ends the learning period, a third country opens an incident, which alerts a
// channel with the key, the new place and what is usual, and a refused request
// from a fourth is counted on it too.
func TestANewCountryAfterTheLearningPeriodOpensAnIncidentThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	h := installed(t)
	dir := t.TempDir()
	// The test client is 127.0.0.1; it names the address a request came from in
	// X-Forwarded-For, which kman believes from a trusted proxy.
	country := geoiptest.Write(t, dir, "c.mmdb", "DBIP-Country-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", Country: "US"}, geoiptest.Range{Network: "198.51.100.0/24", Country: "DE"},
		geoiptest.Range{Network: "203.0.113.0/24", Country: "FR"}, geoiptest.Range{Network: "192.0.2.0/24", Country: "NL"})
	var asn []geoiptest.Range
	for _, n := range []string{"127.0.0.0/8", "198.51.100.0/24", "203.0.113.0/24", "192.0.2.0/24"} {
		asn = append(asn, geoiptest.Range{Network: n, ASN: 64500, ASOrg: "Example Net"})
	}
	asnDB := geoiptest.Write(t, dir, "a.mmdb", "DBIP-ASN-Lite", asn...)
	h.appendConfig(t, "\ngeoip:\n  country_db: "+country+"\n  asn_db: "+asnDB+"\ntrusted_proxies:\n  - 127.0.0.1\n")
	s := h.serve(t)
	api := h.adminClient(t, s)
	mock := newMock(t, "generic-json-thrice")
	api.mustAddPlainUpstream(t, "mock", mock.host, mock.port, admin.UpstreamSettings{})
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "mock"})
	keyID := created.Key.ID
	secret := string(created.Secret)
	pager := newSink(t, 200)
	api.mustAddWebhook(t, "pager", pager)

	from := func(addr string) (*http.Response, string) {
		t.Helper()
		return sendThrough(t, s, "POST", "/v1/things", strings.NewReader(`{"name":"x"}`),
			http.Header{"Authorization": {"Bearer " + secret}, "X-Forwarded-For": {addr}})
	}
	waitPlace := func(kind, value string) {
		t.Helper()
		api.mustWaitPlace(t, keyID, kind, value)
	}

	if resp, body := from("127.0.0.1"); resp.StatusCode != 201 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	waitPlace("country", "US")

	// Germany, during the learning period of 7 days: recorded, and nothing more.
	if resp, body := from("198.51.100.9"); resp.StatusCode != 201 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	waitPlace("country", "DE")
	if got := api.mustOpenIncidents(t); len(got) != 0 {
		t.Fatalf("a new country during the learning period opened %+v", got)
	}

	// The key's own policy ends the learning period; France is then a detection.
	api.mustUpdateKey(t, admin.KeyUpdate{ID: keyID, Policy: json.RawMessage(`{"learning_period":"0s"}`)})
	if resp, body := from("203.0.113.9"); resp.StatusCode != 201 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	waitPlace("country", "FR")
	got := api.mustOpenIncidents(t)
	if len(got) != 1 || got[0].ID != 1 || got[0].Severity != "high" || got[0].State != admin.IncidentOpen || len(got[0].Rules) != 2 || got[0].Rules[0] != "new_country" {
		t.Fatalf("incidents = %+v, want incident 1, high, with new_country and new_network", got)
	}
	alert := pager.waitFor(t, `"kind":"incident"`, "new_country", "new country FR", "US (1 request)", "203.0.113.9",
		"/ui/incidents/1", "POST /admin/v1/keys/"+keyID+"/disable", "POST /admin/v1/keys/"+keyID+"/rotate", "POST /admin/v1/incidents/1/this-was-me")
	if strings.Contains(alert.body, secret) {
		t.Errorf("the alert holds the secret:\n%s", alert.body)
	}
	detail := api.mustGetIncident(t, 1)
	if !slices.ContainsFunc(detail.Detections, func(d admin.IncidentDetection) bool {
		return d.Rule == "new_country" && d.Severity == "high" && d.Evidence.Observed == "new country FR" && strings.Contains(d.Evidence.Baseline, "US (1 request)")
	}) {
		t.Errorf("GetIncident(1) lacks new_country FR evidence: %+v", detail.Detections)
	}
	detailJSON, err := json.Marshal(detail)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(detailJSON), "203.0.113.9") || !detail.AddressesWithheld {
		t.Errorf("GetIncident(1) gave out the client address or failed to mark withheld: %s", detailJSON)
	}

	// An address lock that stops a leak still tells the operator: a refused
	// request from a fourth country counts on the incident.
	api.mustUpdateKey(t, admin.KeyUpdate{ID: keyID, Policy: json.RawMessage(`{"learning_period":"0s","allowed_countries":["US"]}`)})
	resp, body := from("192.0.2.7")
	wantError(t, resp, body, http.StatusForbidden, "address_not_allowed")
	waitPlace("country", "NL")
	detail = api.mustGetIncident(t, 1)
	var refused bool
	for _, d := range detail.Detections {
		if d.Rule == "new_country" && d.Evidence.Country == "NL" && strings.Contains(d.Evidence.Detail, "refused") && strings.Contains(d.Evidence.Detail, "address_not_allowed") {
			refused = true
		}
	}
	if !refused {
		t.Errorf("incident 1 has no new_country detection for the refused request from NL: %+v", detail.Detections)
	}
}
