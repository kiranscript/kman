package gateway_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/registry"
)

// watched is a bus with one subscriber, running until the test ends.
type watched struct {
	bus *events.Bus
	sub *events.Subscription
}

func watch(t *testing.T, o events.Options) *watched {
	t.Helper()
	b := events.New(o)
	w := &watched{bus: b, sub: b.Subscribe("test", events.SubOptions{Buffer: 256})}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { b.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return w
}

// next is the next event, failing if none comes.
func (w *watched) next(t *testing.T) events.Event {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	select {
	case e, ok := <-w.sub.C:
		if !ok {
			t.Fatal("the subscription closed")
		}
		return e
	case <-ctx.Done():
		t.Fatal("no event was emitted")
	}
	panic("unreachable")
}

// clocked is a stack whose time a test moves, with a meter on the openai
// profile and one key under the policy given.
func eventsBehind(t *testing.T, w *watched, handler http.Handler, pol string, withMeter bool) (*stack, string, string, *atomic.Int64) {
	t.Helper()
	clock := &atomic.Int64{}
	clock.Store(t0.UnixNano())
	s, _ := behind(t, handler, func(g *gateway.Options) {
		g.Events = w.bus
		g.Now = func() time.Time { return time.Unix(0, clock.Load()).UTC() }
		if withMeter {
			g.Meter = meter.New(meter.Options{Prices: priceTable(t), Counters: meter.NewMemory(), Now: g.Now})
		}
	})
	spec := specOfRoute(t, s)
	spec.Profile, spec.InjectUsage = registry.ProfileOpenAI, true
	k, secret := newKey(t)
	k.Policy = pol
	s.publish(spec, k)
	return s, secret, k.ID, clock
}

func TestAForwardedRequestEmitsOneEventWithItsFacts(t *testing.T) {
	w := watch(t, events.Options{})
	var clock *atomic.Int64
	up := http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		clock.Add(int64(250 * time.Millisecond))
		rw.Header().Set("Content-Type", "application/json")
		io.WriteString(rw, usageResponse)
	})
	s, secret, keyID, c := eventsBehind(t, w, up, `{}`, true)
	clock = c
	body := chatBody()
	resp, got := s.send("POST", chatPath+"?api-key=in-the-query", body, withBearer(secret))
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.Kind != events.KindRequest || e.KeyID != keyID || e.UpstreamID != upstreamID || e.Model != "m" {
		t.Errorf("event %+v: wrong kind, key, upstream or model", e)
	}
	if e.Operation() != "POST "+chatPath {
		t.Errorf("operation %q, want the method and path with no query", e.Operation())
	}
	if e.Status != 200 || e.BlockedCode != "" || e.Latency != 250*time.Millisecond || !e.Time.Equal(t0) {
		t.Errorf("event %+v: wrong status, latency or time", e)
	}
	if e.ReqBytes != int64(len(body)) || e.RespBytes != int64(len(got)) {
		t.Errorf("bytes %d in, %d out; want %d and %d", e.ReqBytes, e.RespBytes, len(body), len(got))
	}
	if e.TokensIn != 50 || e.TokensOut != 10 || !e.CostKnown || e.CostMicro != 70 || e.CostEstimated {
		t.Errorf("event %+v: wrong tokens or cost, want 50 in, 10 out, 70 µ$ exactly", e)
	}
	if !e.ClientIP.IsValid() || !e.ClientIP.IsLoopback() {
		t.Errorf("client IP %v, want the loopback the test came from", e.ClientIP)
	}
	// One event per request: the next event is the next request's.
	s.send("GET", "/v1/models", "", withBearer(secret))
	if e := w.next(t); e.Operation() != "GET /v1/models" {
		t.Errorf("the next event is %q, want the second request's: the first made more than one", e.Operation())
	}
}

func TestAnEstimatedCostIsFlagged(t *testing.T) {
	w := watch(t, events.Options{})
	// A 2xx that reports no usage is charged the reservation as an estimate.
	s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
	s.send("POST", chatPath, chatBody(), withBearer(secret))
	e := w.next(t)
	if !e.CostKnown || !e.CostEstimated || e.CostMicro != reservation {
		t.Errorf("event %+v, want an estimated cost of %d", e, reservation)
	}
}

func TestACostThatCannotBeKnownIsMarkedUnknownNotZero(t *testing.T) {
	cases := map[string]struct {
		meter bool
		body  string
	}{
		"no meter":              {false, chatBody()},
		"a model with no price": {true, strings.Replace(chatBody(), `"m"`, `"no-such-model"`, 1)},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			w := watch(t, events.Options{})
			s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{"ok":true}`), `{}`, c.meter)
			s.send("POST", chatPath, c.body, withBearer(secret))
			if e := w.next(t); e.Kind != events.KindRequest || e.CostKnown {
				t.Errorf("event %+v, want a forwarded request with an unknown cost", e)
			}
		})
	}
}

func TestARefusedRequestEmitsABlockedEvent(t *testing.T) {
	w := watch(t, events.Options{})
	s, _, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
	resp, _ := s.send("POST", chatPath, `{"model":"m"}`, http.Header{"Authorization": {"Bearer kmv_nope"}})
	if resp.StatusCode != 401 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.Kind != events.KindBlocked || e.BlockedCode != "invalid_key" || e.Status != 401 || e.KeyID != "" || e.Priority {
		t.Errorf("event %+v, want a blocked invalid_key 401 with no key, in the ordinary lane", e)
	}
	if e.CostKnown {
		t.Errorf("a refused request has no cost: %+v", e)
	}
}

func TestAPolicyRefusalNamesTheKeyAndItsCode(t *testing.T) {
	w := watch(t, events.Options{})
	s, secret, keyID, _ := eventsBehind(t, w, answering("application/json", `{}`), `{"allowed_models":["only-this"]}`, true)
	resp, _ := s.send("POST", chatPath, chatBody(), withBearer(secret))
	if resp.StatusCode != 403 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.Kind != events.KindBlocked || e.BlockedCode != "model_not_allowed" || e.KeyID != keyID || e.UpstreamID != upstreamID || e.Priority {
		t.Errorf("event %+v", e)
	}
}

func TestADisabledKeyEventNamesTheKeyAndTakesThePriorityLane(t *testing.T) {
	w := watch(t, events.Options{})
	s, secret, keyID, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, false)
	spec := specOfRoute(t, s)
	k, ok := s.routes.Lookup(keyID)
	if !ok {
		t.Fatal("no key")
	}
	disabled := *k.Key
	disabled.Status = "disabled"
	s.publish(spec, disabled)
	resp, _ := s.send("POST", chatPath, chatBody(), withBearer(secret))
	if resp.StatusCode != 403 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.Kind != events.KindBlocked || e.BlockedCode != "key_disabled" || e.KeyID != keyID || !e.Priority {
		t.Errorf("event %+v, want a priority blocked key_disabled event for the key", e)
	}
}

func TestACanaryEventNamesTheKeyAndTakesThePriorityLane(t *testing.T) {
	w := watch(t, events.Options{})
	s := newStack(t, func(g *gateway.Options) { g.Events = w.bus })
	canary, secret := newKey(t)
	canary.CredentialID = "" // a canary has no credential
	s.publish(specOf(t, "http://127.0.0.1:1"), canary)
	resp, _ := s.send("GET", "/v1/models", "", withBearer(secret))
	if resp.StatusCode != 401 {
		t.Fatalf("status %d, a canary answers like any bad key", resp.StatusCode)
	}
	e := w.next(t)
	if e.KeyID != canary.ID || !e.Priority || !e.Canary || e.Kind != events.KindBlocked {
		t.Errorf("event %+v, want a priority canary event naming the canary", e)
	}
}

// A key whose credential is gone is refused like a canary, but it is not one.
func TestAKeyWhoseCredentialWasDeletedIsNotACanaryEvent(t *testing.T) {
	w := watch(t, events.Options{})
	s := newStack(t, func(g *gateway.Options) { g.Events = w.bus })
	k, secret := newKey(t)
	k.CredentialID = "cred_gone" // set, but no such credential is published
	s.publish(specOf(t, "http://127.0.0.1:1"), k)
	resp, _ := s.send("GET", "/v1/models", "", withBearer(secret))
	if resp.StatusCode != 401 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.KeyID != k.ID || e.Priority || e.Canary || e.BlockedCode != "invalid_key" {
		t.Errorf("event %+v, want a plain invalid_key event, not a canary", e)
	}
}

func TestAnUnreachableUpstreamIsAForwardedRequestAnswered502(t *testing.T) {
	w := watch(t, events.Options{})
	s := newStack(t, func(g *gateway.Options) { g.Events = w.bus })
	k, secret := newKey(t)
	s.publish(specOf(t, "http://127.0.0.1:1"), k) // nothing listens there
	resp, _ := s.send("GET", "/v1/models", "", withBearer(secret))
	if resp.StatusCode != 502 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	e := w.next(t)
	if e.Kind != events.KindRequest || e.Status != 502 || e.BlockedCode != "upstream_unavailable" || e.KeyID != k.ID {
		t.Errorf("event %+v", e)
	}
}

// SPEC §9 and invariant 3: an event never holds request or response content, or a secret.
func TestAnEventHoldsNoContentAndNoSecret(t *testing.T) {
	w := watch(t, events.Options{})
	up := http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		rw.Header().Set("Content-Type", "application/json")
		rw.Header().Set("X-Secret-Header", "RESPONSE-HEADER-SENTINEL")
		io.WriteString(rw, `{"model":"m","choices":[{"message":{"content":"RESPONSE-SENTINEL"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	})
	s, secret, _, _ := eventsBehind(t, w, up, `{}`, true)
	h := withBearer(secret)
	h.Set("X-Request-Header", "REQUEST-HEADER-SENTINEL")
	h.Set("User-Agent", "my-app/1.4 (REQUEST-UA-SENTINEL; "+secret+")")
	body := `{"model":"m","messages":[{"role":"user","content":"REQUEST-SENTINEL"}]}`
	s.send("POST", chatPath+"?q=QUERY-SENTINEL", body, h)
	e := w.next(t)
	if e.Client != "my-app/1" {
		t.Errorf("client %q, want the User-Agent's product and major version and no more", e.Client)
	}
	dump := fmt.Sprintf("%+v %#v", e, e)
	for _, leak := range []string{"SENTINEL", secret, credential} {
		if strings.Contains(dump, leak) {
			t.Errorf("the event holds %q: %s", leak, dump)
		}
	}
}

func TestAnAppChosenModelNameIsNotCarriedUnlessItIsPlain(t *testing.T) {
	w := watch(t, events.Options{})
	s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
	s.send("POST", chatPath, `{"model":"evil\n\"model with spaces & content\""}`, withBearer(secret))
	if e := w.next(t); e.Model != "" {
		t.Errorf("model %q, want none for a name that is not a plain id", e.Model)
	}
}

// SPEC invariant 5 and the request path: a full queue never makes a request wait,
// and what was dropped can be seen.
func TestAFullEventQueueNeverBlocksTheRequestPathAndTheDropsAreVisible(t *testing.T) {
	b := events.New(events.Options{Capacity: 2, PriorityCapacity: 2}) // never run: nothing leaves the queue
	s, _ := behind(t, answering("application/json", `{}`), func(g *gateway.Options) { g.Events = b })
	k, sec := newKey(t)
	s.publish(specOfRoute(t, s), k)
	const requests = 20
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range requests {
			resp, _ := s.send("GET", "/v1/models", "", withBearer(sec))
			if resp.StatusCode != 200 {
				t.Errorf("status %d, want the request served though the queue is full", resp.StatusCode)
			}
		}
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("requests blocked on a full event queue")
	}
	// The gateway emits an event in a deferred call, after the handler has written
	// the response, so the client can have the last response before its event is
	// counted. Wait for every event rather than read Stats too early.
	var st events.Stats
	for deadline := time.Now().Add(5 * time.Second); ; {
		st = b.Stats()
		if int64(st.Queued)+st.Dropped+st.DroppedPriority >= requests || time.Now().After(deadline) {
			break
		}
		runtime.Gosched()
	}
	if st.Queued != 2 || st.Dropped != 18 {
		t.Errorf("stats %+v, want 2 queued and 18 dropped", st)
	}
}

func TestAGatewayWithNoEventBusStillServes(t *testing.T) {
	s, secret := behind(t, answering("application/json", `{}`))
	if resp, _ := s.send("GET", "/v1/models", "", withBearer(secret)); resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
}

func TestAnEventNamesTheClientThatMadeTheRequest(t *testing.T) {
	for _, c := range []struct {
		name   string
		header http.Header // sent in place of the User-Agent the test client would add
		want   string
	}{
		{"an official SDK", http.Header{"User-Agent": {"OpenAI/Python 3.49.0"}}, "openai-python/3"},
		{"curl", http.Header{"User-Agent": {"curl/8.5.0"}}, "curl/8"},
		{"no User-Agent", http.Header{"User-Agent": {""}}, "none"},
		{"something that is not a product", http.Header{"User-Agent": {"alice@example.com"}}, "unknown"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := watch(t, events.Options{})
			s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
			h := withBearer(secret)
			h["User-Agent"] = c.header["User-Agent"]
			s.send("GET", "/v1/models", "", h)
			if e := w.next(t); e.Client != c.want {
				t.Errorf("client %q, want %q", e.Client, c.want)
			}
		})
	}
}

func TestARefusalOfAKeyKmanDoesNotKnowStillNamesItsClient(t *testing.T) {
	w := watch(t, events.Options{})
	s, _, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
	s.send("POST", chatPath, `{"model":"m"}`, http.Header{"Authorization": {"Bearer kmv_nope"}, "User-Agent": {"python-requests/2.31.0"}})
	if e := w.next(t); e.KeyID != "" || e.Client != "python-requests/2" {
		t.Errorf("event %+v, want a request with no key from python-requests/2: probing is worth seeing by its client", e)
	}
}

func TestAUserAgentThatHoldsAKeyNeverReachesAnEvent(t *testing.T) {
	w := watch(t, events.Options{})
	s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{}`), `{}`, true)
	for _, ua := range []string{secret, "my-app/1 " + secret, "x-" + secret + "/2"} {
		h := withBearer(secret)
		h.Set("User-Agent", ua)
		s.send("GET", "/v1/models", "", h)
		e := w.next(t)
		if dump := fmt.Sprintf("%+v %#v", e, e); strings.Contains(dump, secret) || strings.Contains(dump, "kmn_") {
			t.Errorf("a User-Agent of %q reached the event: %s", ua, dump)
		}
	}
}

// An event keeps what the app asked for, which is what its key's policy is held
// to, not the model the provider answered with, which can be a dated snapshot of
// it, or one on a request that named none.
func TestAnEventKeepsTheModelAskedForNotTheOneAnswered(t *testing.T) {
	w := watch(t, events.Options{})
	s, secret, _, _ := eventsBehind(t, w, answering("application/json", `{"model":"m-2024-08-06","usage":{"prompt_tokens":1,"completion_tokens":1}}`), `{}`, true)
	s.send("POST", chatPath, `{"model":"m"}`, withBearer(secret))
	if e := w.next(t); e.Model != "m" {
		t.Errorf("model %q, want the one asked for", e.Model)
	}
	s.send("GET", "/v1/responses/resp_1", "", withBearer(secret))
	if e := w.next(t); e.Model != "" {
		t.Errorf("model %q, want none for a request that named none", e.Model)
	}
}
