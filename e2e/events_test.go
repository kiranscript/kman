package e2e_test

import (
	"encoding/json"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// nextEvent waits for the next matching event on st, firing try periodically so
// an event that raced ahead of the stream's subscription doesn't stall the test.
func nextEvent(t *testing.T, st admin.EventStream, try func(), ok func(admin.Event) bool) admin.Event {
	t.Helper()
	try()
	deadline := time.After(20 * time.Second)
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	events := st.Events()
	for {
		select {
		case e, open := <-events:
			if !open {
				t.Fatalf("event stream ended early (err=%v)", st.Err())
			}
			if ok(e) {
				return e
			}
		case <-tick.C:
			try()
		case <-deadline:
			t.Fatal("the event never showed in GET /admin/v1/events/stream")
		}
	}
}

// GET /admin/v1/events/stream shows requests through the real binary as they happen:
// a forwarded request of a named key, with where it came from, and a request
// with a key that does not exist, marked as such. It never shows an address
// until the install turns client addresses on.
func TestEventsFollowShowsRequestsAsTheyHappenThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	h := installed(t)
	dir := t.TempDir()
	country := geoiptest.Write(t, dir, "c.mmdb", "DBIP-Country-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", Country: "US"}, geoiptest.Range{Network: "::1/128", Country: "US"})
	asnDB := geoiptest.Write(t, dir, "a.mmdb", "DBIP-ASN-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", ASN: 64500}, geoiptest.Range{Network: "::1/128", ASN: 64500})
	h.appendConfig(t, "\ngeoip:\n  country_db: "+country+"\n  asn_db: "+asnDB+"\n")
	s := h.serve(t)
	api := h.adminClient(t, s)
	mock := newMock(t, "generic-json-twice")
	api.mustAddPlainUpstream(t, "mock", mock.host, mock.port, admin.UpstreamSettings{})
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "mock"})
	p := &proxied{t: t, h: h, s: s, api: api, keyID: created.Key.ID, mock: mock, secret: string(created.Secret)}

	st := api.mustStreamEvents(t, admin.EventStreamQuery{})
	defer st.Close()

	e := nextEvent(t, st, func() { p.send("POST", "/v1/things?api_key=sk-leaked", strings.NewReader(`{"name":"x"}`)) },
		func(e admin.Event) bool { return e.Operation == "POST /v1/things" })
	if e.Kind != admin.EventForwarded || e.KeyName != "my-app" || e.KeyID == "" || e.Status != 201 || e.Country != "US" || e.ASN != 64500 || e.ASNLabel != "Test Network" {
		t.Errorf("a forwarded request = %+v", e)
	}
	// What called, which the Go client of the test says it is: shown with client
	// addresses off, for it is a program and not a person.
	if e.Client != "go-http-client/1" {
		t.Errorf("the client of a forwarded request = %q, want go-http-client/1", e.Client)
	}
	if e.ClientAddress != "" || !e.ClientAddressWithheld {
		t.Errorf("the address of a forwarded request is out with client addresses off: %+v", e)
	}

	// A key that does not exist: probing, which shows with no key. The gateway does
	// not place a request that proved no key, so it has no country or AS.
	bad := "kmn_zzzzzzzz_" + strings.Repeat("z", 49)
	const probingUA = "python-requests/2.31.0 (scanner; probe@example.com)"
	probe := nextEvent(t, st, func() {
		sendThrough(t, p.s, "POST", "/v1/things", strings.NewReader("{}"), http.Header{"Authorization": {"Bearer " + bad}, "User-Agent": {probingUA}})
	}, func(e admin.Event) bool { return e.RefusalCode == "invalid_key" })
	if probe.Kind != admin.EventRefused || !probe.UnidentifiedKey || probe.KeyID != "" || probe.Status != http.StatusUnauthorized {
		t.Errorf("a request with an invalid key = %+v, want it refused and marked", probe)
	}
	// Its client is recorded too, reduced to a product and a major version: probing
	// is told apart by what it comes from.
	if probe.Client != "python-requests/2" {
		t.Errorf("the client of a request with an invalid key = %q, want python-requests/2", probe.Client)
	}

	// The list reads the store, which the writer fills every 5 seconds.
	var listed admin.EventPage
	deadline := time.Now().Add(20 * time.Second)
	for {
		listed = api.mustListEvents(t, admin.EventQuery{Kind: admin.EventRefused})
		if len(listed.Events) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("GET /admin/v1/events never listed the refused request")
		}
		time.Sleep(200 * time.Millisecond)
	}
	if r := listed.Events[0]; r.RefusalCode != "invalid_key" || !r.UnidentifiedKey || r.ClientAddress != "" || r.Client != "python-requests/2" {
		t.Errorf("GET /admin/v1/events?kind=refused = %+v", r)
	}

	var all admin.EventPage
	for {
		all = api.mustListEvents(t, admin.EventQuery{})
		hasForwarded := slices.ContainsFunc(all.Events, func(ev admin.Event) bool {
			return ev.KeyName == "my-app" && ev.Client == "go-http-client/1" && ev.ASN == 64500 && ev.ASNLabel == "Test Network" && ev.Operation == "POST /v1/things"
		})
		hasRefused := slices.ContainsFunc(all.Events, func(ev admin.Event) bool {
			return ev.UnidentifiedKey && ev.Client == "python-requests/2" && ev.RefusalCode == "invalid_key" && ev.Operation == "POST /v1/things"
		})
		if hasForwarded && hasRefused {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("GET /admin/v1/events did not hold both events: %+v", all.Events)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !all.ClientAddressesWithheld {
		t.Errorf("ClientAddressesWithheld = false, want true: %+v", all)
	}
	rawAll, err := json.Marshal(all)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"api_key", "sk-leaked", "127.0.0.1", "::1", p.secret, bad, "scanner", "probe@example.com", "2.31"} {
		if strings.Contains(string(rawAll), leak) {
			t.Errorf("GET /admin/v1/events leaked %q:\n%s", leak, rawAll)
		}
	}

	// With client addresses on, a new follower shows where the request came from.
	api.mustUpdateSettings(t, admin.SettingsUpdate{ExposeClientAddresses: ptr(true)})
	st2 := api.mustStreamEvents(t, admin.EventStreamQuery{Key: p.id()})
	defer st2.Close()
	e = nextEvent(t, st2, func() { p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)) },
		func(e admin.Event) bool { return e.ClientAddress != "" })
	if e.ClientAddress != "127.0.0.1" && e.ClientAddress != "::1" || e.ClientAddressWithheld {
		t.Errorf("with client addresses on: %+v", e)
	}

	// Closing the stream ends it cleanly.
	st.Close()
	for range st.Events() {
	}
	if err := st.Err(); err != nil {
		t.Errorf("closed stream err = %v", err)
	}
}

// A kman that is told to stop does not wait for a client that is following.
func TestKmanStopsWhileAClientFollowsTheFeed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Windows cannot send SIGTERM to another process")
	}
	p := behindKmanAPI(t, "generic-json")
	st := p.admin().mustStreamEvents(t, admin.EventStreamQuery{})
	defer st.Close()
	nextEvent(t, st, func() { p.send("POST", "/v1/things", strings.NewReader(`{"name":"x"}`)) }, func(admin.Event) bool { return true })
	start := time.Now()
	if err := p.s.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := p.s.wait(t); code != 0 {
		t.Fatalf("kman serve exited %d:\n%s", code, p.s.logs)
	}
	if took := time.Since(start); took > 8*time.Second {
		t.Errorf("kman took %v to stop with a follower, which it should not wait for", took)
	}
	for range st.Events() { // the stream ends with kman
	}
}
