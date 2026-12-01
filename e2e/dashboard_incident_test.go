package e2e_test

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// waitPlace waits until the key has been seen from a country: events reach the
// store in batches, every 5 seconds.
func (h *home) waitPlace(t *testing.T, key, country string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		out, _ := h.mustRun(t, "key", "places", key, "--json", "--kind", "country")
		if strings.Contains(out, `"`+country+`"`) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s never became a place of %s: %s", country, key, out)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// waitClient waits until the key has been seen called by a program.
func (h *home) waitClient(t *testing.T, key, client string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		out, _ := h.mustRun(t, "key", "places", key, "--json", "--kind", "client")
		if strings.Contains(out, `"`+client+`"`) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s never became a client of %s: %s", client, key, out)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// pageState is what explains a step that did not happen: where the page is,
// whether it may send, and what it told the operator.
const pageState = `JSON.stringify({
	path: location.pathname,
	link: document.documentElement.dataset.link,
	settled: 'settled' in document.documentElement.dataset,
	focus: document.activeElement?.outerHTML.slice(0, 120),
	confirmation: !!document.querySelector('.pane-body [data-confirm]'),
	toasts: document.querySelector('#toasts')?.textContent.trim(),
})`

// until waits for a condition to hold on the page.
func until(t *testing.T, ctx context.Context, condition string) {
	t.Helper()
	// A page that is loading has no document yet to ask: ask again.
	for started := time.Now(); ; {
		ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool]("!!document.body && !!("+condition+")"))
		if err == nil && ok {
			return
		}
		// While the browser still answers, say what the page shows instead.
		if time.Since(started) > 20*time.Second {
			t.Fatalf("waiting for %s; the page: %s", condition,
				browserResult(t, ctx, chromedp.Evaluate[string](pageState)))
		}
		if err := chromedp.Do(ctx, chromedp.Sleep(25*time.Millisecond)); err != nil {
			t.Fatalf("waiting for %s: %v", condition, err)
		}
	}
}

// takeStep opens an action of incident 1's checklist and confirms it, as an
// operator does: two clicks, each a second or more after the page appeared.
func takeStep(t *testing.T, ctx context.Context, action string) {
	t.Helper()
	until(t, ctx, `document.documentElement.hasAttribute('data-settled')`)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.checklist a.button[href="/ui/incidents/1/`+action+`"]`)))
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.pane-body [data-confirm] button[type=submit]`)))
}

func stepDone(t *testing.T, ctx context.Context, n string) {
	t.Helper()
	until(t, ctx, `document.querySelector('.checklist > li:nth-child(`+n+`)')?.classList.contains('step-done')`)
}

// The leak response through the real binary and a browser (#157): a key turns up
// in a new country, which opens an incident; from its page it is acknowledged,
// contained and rotated; the new secret is shown once, and is gone after the
// modal closes and after Back; the incident is resolved; and the audit log names
// the admin token the browser signed in with.
func TestDashboardBrowserLeakResponse(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	dir := t.TempDir()
	// The test client is 127.0.0.1; it names the address a request came from in
	// X-Forwarded-For, which kman believes from a trusted proxy.
	countries := geoiptest.Write(t, dir, "c.mmdb", "DBIP-Country-Lite",
		geoiptest.Range{Network: "127.0.0.0/8", Country: "US"}, geoiptest.Range{Network: "203.0.113.0/24", Country: "FR"})
	h.appendConfig(t, "\ngeoip:\n  country_db: "+countries+"\ntrusted_proxies:\n  - 127.0.0.1\n")
	s := h.serve(t)
	h.login(t, s)
	mock := newMock(t, "generic-json-thrice")
	h.addUpstream(t, "mock", mock.host, mock.port)
	out, _ := h.mustRun(t, "key", "create", "my-app", "--upstream", "mock", "--policy", `{"learning_period":"0s"}`, "--json")
	var key struct {
		Secret string
		Key    struct{ ID string }
	}
	if err := json.Unmarshal([]byte(out), &key); err != nil {
		t.Fatal(err)
	}
	from := func(secret, address string) (*http.Response, string) {
		t.Helper()
		return sendThrough(t, s, "POST", "/v1/things", strings.NewReader(`{"name":"x"}`),
			http.Header{"Authorization": {"Bearer " + secret}, "X-Forwarded-For": {address}})
	}
	for _, c := range []struct{ address, country string }{{"127.0.0.1", "US"}, {"203.0.113.9", "FR"}} {
		if resp, body := from(key.Secret, c.address); resp.StatusCode != 201 {
			t.Fatalf("= %d %s", resp.StatusCode, body)
		}
		h.waitPlace(t, "my-app", c.country)
	}
	if got := h.openIncidents(t); len(got) != 1 || got[0].ID != 1 || !slices.Contains(got[0].Rules, "new_country") {
		t.Fatalf("incidents = %+v, want incident 1 of a new country", got)
	}

	// Someone with an admin token of their own answers it.
	out, _ = h.mustRun(t, "admin-token", "create", "responder", "--json")
	var token struct{ Secret string }
	if err := json.Unmarshal([]byte(out), &token); err != nil {
		t.Fatal(err)
	}
	link := dashboardLink(t, h.with("KMAN_ADMIN_TOKEN="+token.Secret))
	origin := link.Scheme + "://" + link.Host
	// Five changes and two reloads, which a busy CI runner has taken over 30 s
	// to get through.
	ctx := dashboardBrowserFor(t, 90*time.Second)
	signInBrowser(t, ctx, link)
	browserRun(t, ctx,
		// The list leads to the incident.
		chromedp.WaitVisible(chromedp.CSS(`a.row[href="/ui/incidents/1"]`)),
		chromedp.Navigate(origin+"/ui/incidents/1"))
	until(t, ctx, `document.querySelector('[data-live-region="incident-evidence"]')?.textContent.includes('FR')`)

	takeStep(t, ctx, "acknowledge")
	stepDone(t, ctx, "1")
	takeStep(t, ctx, "disable")
	stepDone(t, ctx, "3")
	resp, body := from(key.Secret, "203.0.113.9")
	wantError(t, resp, body, http.StatusForbidden, "key_disabled")
	takeStep(t, ctx, "rotate")
	until(t, ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
	secret := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
	if !strings.HasPrefix(secret, "kmn_"+key.Key.ID+"_") || secret == key.Secret {
		t.Fatal("the modal shows no new secret of the key")
	}
	const everywhere = `document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state)`
	absent := func(when string) {
		t.Helper()
		if strings.Contains(browserResult(t, ctx, chromedp.Evaluate[string](everywhere)), secretBody(secret)) {
			t.Errorf("%s the secret is still in the page, its address or its storage", when)
		}
	}
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`[data-secret-done]`)))
	until(t, ctx, `!document.querySelector('#modal dialog')`)
	absent("after the modal closed")
	stepDone(t, ctx, "4")
	stepDone(t, ctx, "6")
	browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.back())`))
	until(t, ctx, `location.pathname !== '/ui/incidents/1' && document.documentElement.dataset.link === 'live'`)
	absent("after Back")
	browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.forward())`))
	until(t, ctx, `location.pathname === '/ui/incidents/1' && document.documentElement.dataset.link === 'live'`)
	stepDone(t, ctx, "6")
	absent("on the incident again")

	// The resolved incident still offers to enable the key, and the new secret
	// then works.
	takeStep(t, ctx, "enable")
	until(t, ctx, `document.querySelector('#toasts').textContent.includes('Key enabled')`)
	if resp, body := from(secret, "127.0.0.1"); resp.StatusCode != 201 {
		t.Errorf("the new secret: %d %s", resp.StatusCode, body)
	}

	out, _ = h.mustRun(t, "incident", "show", "1", "--json")
	var incident struct{ State, Resolution string }
	if err := json.Unmarshal([]byte(out), &incident); err != nil || incident.State != "resolved" || incident.Resolution != "confirmed" {
		t.Errorf("the incident is %+v, %v", incident, err)
	}
	out, _ = h.mustRun(t, "audit", "--json", "--limit", "100")
	var audit struct {
		Entries []struct{ Actor, Action string }
	}
	if err := json.Unmarshal([]byte(out), &audit); err != nil {
		t.Fatalf("audit --json printed %q: %v", out, err)
	}
	var done []string
	for _, e := range audit.Entries {
		if e.Actor == "responder" && !strings.HasPrefix(e.Action, "dashboard.") {
			done = append(done, e.Action)
		}
	}
	if want := []string{"incident.acknowledge", "key.disable", "key.rotate", "incident.resolve", "key.enable"}; !slices.Equal(done, want) {
		t.Errorf("the audit log has %v by responder, want %v", done, want)
	}
}
