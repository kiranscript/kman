package gateway_test

import (
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/policy/geoip"
)

// places is a Geo that knows a few addresses, and counts what it is asked.
type places struct {
	mu    sync.Mutex
	known map[string]geoip.Info
	asked []netip.Addr
}

func (p *places) Lookup(a netip.Addr) geoip.Info {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.asked = append(p.asked, a)
	return p.known[a.String()]
}

func withGeo(g gateway.Geo) func(*gateway.Options) { return func(o *gateway.Options) { o.Geo = g } }

func trustLoopback(o *gateway.Options) {
	o.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
}

func forwardedFor(secret, ip string) http.Header {
	h := withBearer(secret)
	h.Set("X-Forwarded-For", ip)
	return h
}

func TestAKeyLockedToNetworksFailsFromAnywhereElse(t *testing.T) {
	// The test's client is 127.0.0.1.
	s, up, secret := guarded(t, `{"allowed_cidrs":["203.0.113.0/24","127.0.0.0/8"]}`, []string{"* /**"})
	if resp, body := s.send("GET", "/v1/models", "", withBearer(secret)); resp.StatusCode != 200 {
		t.Fatalf("from an allowed network = %d %s", resp.StatusCode, body)
	}
	up.next(t)

	s, up, secret = guarded(t, `{"allowed_cidrs":["203.0.113.0/24"]}`, []string{"* /**"})
	resp, body := s.send("GET", "/v1/models", "", withBearer(secret))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
	up.none(t)
}

func TestTheLockHoldsTheClientAddressFromTrustedProxiesOnly(t *testing.T) {
	const lock = `{"allowed_cidrs":["203.0.113.0/24"]}`
	t.Run("a trusted proxy reports the client", func(t *testing.T) {
		s, up, secret := guarded(t, lock, []string{"* /**"}, trustLoopback)
		if resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7")); resp.StatusCode != 200 {
			t.Fatalf("an allowed client behind the proxy = %d %s", resp.StatusCode, body)
		}
		up.next(t)
		resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "198.51.100.7"))
		wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
		up.none(t)
	})
	t.Run("what the client claims is not believed", func(t *testing.T) {
		// A thief adds the header himself, and no proxy of ours is in front.
		s, up, secret := guarded(t, lock, []string{"* /**"})
		resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7"))
		wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
		up.none(t)
	})
	t.Run("trusted proxies update live without restart", func(t *testing.T) {
		var trusted atomic.Pointer[[]netip.Prefix]
		s, up, secret := guarded(t, lock, []string{"* /**"}, func(o *gateway.Options) {
			o.TrustedProxiesFunc = func() []netip.Prefix {
				if p := trusted.Load(); p != nil {
					return *p
				}
				return nil
			}
		})
		resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7"))
		wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
		up.none(t)

		next := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
		trusted.Store(&next)
		if resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7")); resp.StatusCode != 200 {
			t.Fatalf("after enabling trusted proxy live = %d %s", resp.StatusCode, body)
		}
		up.next(t)

		empty := []netip.Prefix{}
		trusted.Store(&empty)
		resp, body = s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7"))
		wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
		up.none(t)
	})
}

func TestAKeyLockedToCountriesFailsFromAnywhereElse(t *testing.T) {
	geo := &places{known: map[string]geoip.Info{
		"203.0.113.7":  {Country: "US", ASN: 64500},
		"198.51.100.7": {Country: "FR", ASN: 64501},
		"192.0.2.1":    {}, // in no database
	}}
	s, up, secret := guarded(t, `{"allowed_countries":["US","DE"]}`, []string{"* /**"}, withGeo(geo), trustLoopback)

	if resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7")); resp.StatusCode != 200 {
		t.Fatalf("from an allowed country = %d %s", resp.StatusCode, body)
	}
	up.next(t)
	for _, ip := range []string{"198.51.100.7", "192.0.2.1"} { // another country; and one no database knows
		resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, ip))
		wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
		up.none(t)
	}
}

// A country lock the gateway cannot check is not a lock that lets everything in.
func TestACountryLockWithNoDatabaseRefusesEveryRequest(t *testing.T) {
	s, up, secret := guarded(t, `{"allowed_countries":["US"]}`, []string{"* /**"})
	resp, body := s.send("GET", "/v1/x", "", withBearer(secret))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
	up.none(t)
	if !strings.Contains(s.logs.String(), "GeoIP") {
		t.Errorf("the log does not say why: %s", s.logs)
	}
}

func TestACountryLockWithEmptyGeoIPHolderLogsWhyAndRefuses(t *testing.T) {
	h := geoip.NewHolder(nil)
	s, up, secret := guarded(t, `{"allowed_countries":["US"]}`, []string{"* /**"}, withGeo(h))
	resp, body := s.send("GET", "/v1/x", "", withBearer(secret))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
	up.none(t)
	if !strings.Contains(s.logs.String(), "GeoIP") {
		t.Errorf("the log does not say why: %s", s.logs)
	}
}

func TestACountryLockWithNoCountryDatabaseRefusesToo(t *testing.T) {
	// A database with ASNs only: every lookup finds no country.
	geo := &places{known: map[string]geoip.Info{"127.0.0.1": {ASN: 64500}}}
	s, up, secret := guarded(t, `{"allowed_countries":["US"]}`, []string{"* /**"}, withGeo(geo))
	resp, body := s.send("GET", "/v1/x", "", withBearer(secret))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
	up.none(t)
}

func TestTheAddressIsCheckedBeforeTheBodyIsRead(t *testing.T) {
	s, up, secret := guarded(t, `{"allowed_cidrs":["203.0.113.0/24"]}`, []string{"* /**"}, func(o *gateway.Options) { o.MaxBody = 8 })
	resp, body := s.send("POST", "/v1/x", strings.Repeat("x", 64), withBearer(secret))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed") // not request_too_large
	up.none(t)
}

func TestAnAddressIsLookedUpOnlyWhenADatabaseIsGiven(t *testing.T) {
	// No panic and no lookup without one, for a key with no lock at all.
	s, up, secret := guarded(t, `{}`, []string{"* /**"})
	if resp, body := s.send("GET", "/v1/x", "", withBearer(secret)); resp.StatusCode != 200 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	up.next(t)
}

// The country and ASN of a request are what its event will carry (#46).
func TestEveryRequestIsPlacedWhenADatabaseIsGiven(t *testing.T) {
	geo := &places{known: map[string]geoip.Info{"203.0.113.7": {Country: "US", ASN: 64500}}}
	type seen struct {
		ip  netip.Addr
		geo geoip.Info
	}
	var got []seen
	var mu sync.Mutex
	s, up, secret := guarded(t, `{}`, []string{"* /**"}, withGeo(geo), trustLoopback, func(o *gateway.Options) {
		gateway.ObserveEmit(o, func(ip netip.Addr, g geoip.Info) {
			mu.Lock()
			got = append(got, seen{ip, g})
			mu.Unlock()
		})
	})
	if resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7")); resp.StatusCode != 200 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	up.next(t)
	s.front.Close() // the handler has returned, so its event was emitted
	mu.Lock()
	defer mu.Unlock()
	want := seen{netip.MustParseAddr("203.0.113.7"), geoip.Info{Country: "US", ASN: 64500}}
	if len(got) != 1 || got[0] != want {
		t.Errorf("emitted %+v, want [%+v]", got, want)
	}
}

// The events carry where a request came from, when a GeoIP database is given:
// the country and ASN the lock was checked against, for a request that was
// forwarded and for one that was refused (SPEC §9).
func TestEventsCarryTheCountryAndASNWhenADatabaseIsGiven(t *testing.T) {
	geo := &places{known: map[string]geoip.Info{
		"203.0.113.7":  {Country: "US", ASN: 64500},
		"198.51.100.7": {Country: "FR", ASN: 64501},
	}}
	w := watch(t, events.Options{})
	s, up, secret := guarded(t, `{"allowed_countries":["US"]}`, []string{"* /**"}, withGeo(geo), trustLoopback, func(o *gateway.Options) { o.Events = w.bus })

	if resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "203.0.113.7")); resp.StatusCode != 200 {
		t.Fatalf("from the allowed country = %d %s", resp.StatusCode, body)
	}
	up.next(t)
	if e := w.next(t); e.Kind != events.KindRequest || e.Country != "US" || e.ASN != 64500 || e.ClientIP != netip.MustParseAddr("203.0.113.7") {
		t.Errorf("forwarded request's event = %+v, want a request from US, AS64500, 203.0.113.7", e)
	}

	resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret, "198.51.100.7"))
	wantRefusal(t, resp, body, http.StatusForbidden, "address_not_allowed")
	if e := w.next(t); e.Kind != events.KindBlocked || e.BlockedCode != "address_not_allowed" || e.Country != "FR" || e.ASN != 64501 {
		t.Errorf("refused request's event = %+v, want a blocked event from FR, AS64501", e)
	}
}

func TestEventsCarryNoCountryOrASNWithNoDatabase(t *testing.T) {
	w := watch(t, events.Options{})
	s, up, secret := guarded(t, `{}`, []string{"* /**"}, func(o *gateway.Options) { o.Events = w.bus })
	if resp, body := s.send("GET", "/v1/x", "", withBearer(secret)); resp.StatusCode != 200 {
		t.Fatalf("= %d %s", resp.StatusCode, body)
	}
	up.next(t)
	if e := w.next(t); e.Country != "" || e.ASN != 0 {
		t.Errorf("event = %+v, want no country or ASN", e)
	}
}

// A key refused before the address stage, such as a disabled key or a canary,
// is still placed for its event: where a key that should not be used turns up is
// what an operator most needs to know (#84). A request with no key kman can
// identify is not looked up, so a flood of made-up keys stays cheap.
func TestARefusedKeyIsPlacedAndAMadeUpOneIsNot(t *testing.T) {
	geo := &places{known: map[string]geoip.Info{"203.0.113.7": {Country: "US", ASN: 64500, ASOrg: "Example Net"}}}
	w := watch(t, events.Options{})
	s, _, secret := guarded(t, `{}`, []string{"* /**"}, withGeo(geo), trustLoopback, func(o *gateway.Options) { o.Events = w.bus })
	spec := specOfRoute(t, s)
	disabled, disabledSecret := newKey(t)
	disabled.Status = "disabled"
	canary, canarySecret := newKey(t)
	canary.CredentialID = ""
	s.publish(spec, disabled, canary)

	for _, sec := range []string{disabledSecret, canarySecret} {
		resp, body := s.send("GET", "/v1/x", "", forwardedFor(sec, "203.0.113.7"))
		if resp.StatusCode < 400 {
			t.Fatalf("= %d %s, want a refusal", resp.StatusCode, body)
		}
		if e := w.next(t); e.KeyID == "" || e.Country != "US" || e.ASN != 64500 || e.ASOrg != "Example Net" {
			t.Errorf("refused key's event = %+v, want it placed in US, AS64500, Example Net", e)
		}
	}

	geo.mu.Lock()
	geo.asked = nil
	geo.mu.Unlock()
	resp, body := s.send("GET", "/v1/x", "", forwardedFor(secret[:len(secret)-4]+"AAAA", "203.0.113.7"))
	wantRefusal(t, resp, body, http.StatusUnauthorized, "invalid_key")
	if e := w.next(t); e.KeyID != "" || e.Country != "" {
		t.Errorf("made-up key's event = %+v, want no key and no place", e)
	}
	geo.mu.Lock()
	defer geo.mu.Unlock()
	if len(geo.asked) != 0 {
		t.Errorf("a made-up key was looked up: %v", geo.asked)
	}
}
