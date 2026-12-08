package gateway_test

import (
	"encoding/json"
	"testing"

	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/registry"
)

// A trial of a policy and the proxy itself must not disagree (kman's warnings
// before a policy is saved are made of trials), so every case is asked of both.
func TestATrialAnswersAsTheProxyDoes(t *testing.T) {
	requests := []struct{ method, path, model string }{
		{"POST", chatPath, "m"},
		{"POST", chatPath, "m-2"},
		{"POST", chatPath, "no-such-model"},
		{"POST", chatPath, ""},
		{"GET", "/v1/models", ""},
		{"GET", "/v1/files/a%20b", ""},
	}
	policies := []string{
		`{}`,
		`{"daily_cap_micro":5000000}`,
		`{"monthly_cap_micro":5000000}`,
		`{"allowed_models":["m"]}`,
		`{"allowed_paths":["POST /v1/chat/completions"]}`,
		`{"allowed_paths":["GET /v1/**"]}`,
		`{"soft_budget_micro":1}`,
	}
	refused := 0
	for _, profile := range []string{registry.ProfileOpenAI, registry.ProfileGeneric} {
		for _, pol := range policies {
			s := spendingBehind(t, answering("application/json", `{}`), pol)
			spec := specOfRoute(t, s.stack)
			spec.Profile = profile
			k, secret := newKey(t)
			k.Policy = pol
			s.publish(spec, k)
			route, ok := s.routes.Registry.Lookup(k.ID)
			if !ok {
				t.Fatal("the key was not published")
			}
			trial := meter.New(meter.Options{Prices: priceTable(t)})
			for _, r := range requests {
				body := ""
				if r.model != "" {
					b, _ := json.Marshal(map[string]string{"model": r.model})
					body = string(b)
				}
				resp, _ := s.send(r.method, r.path, body, withBearer(secret))
				proxy := resp.Header.Get("X-Kman-Error")
				if proxy != "" {
					refused++
				}
				path := r.path
				if path == "/v1/files/a%20b" {
					path = "/v1/files/a b" // as an event keeps it, decoded
				}
				if said := gateway.WouldRefuse(route, trial, t0, r.method, path, r.model); said != proxy {
					t.Errorf("%s upstream with policy %s, %s %s %q: the trial says %q, the proxy %q", profile, pol, r.method, r.path, r.model, said, proxy)
				}
			}
		}
	}
	if refused == 0 {
		t.Error("no case was refused: this test checks nothing")
	}
}
