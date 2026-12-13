package e2e_test

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/kiranscript/kman/internal/admin"
)

// The acceptance test of spec #208: the beginner's first hour, replayed on a
// fresh install through the real binary, a mock upstream and a browser. At each
// step it asserts what a beginner should now see, so that any one of the fixes
// the spec asks for coming undone fails it.
//
// The install is the one the quickstart leaves: a server, an upstream, a key and
// no alert channel. So "Alerts are off" stands in Needs attention, and a new
// incident reaches that list behind its "Update the list" pill: the test goes to
// the incident's page, as bare kman's next step says.
func TestDashboardBrowserBeginnersFirstHour(t *testing.T) {
	browserOrSkip(t)
	// A mock upstream that answers whatever it is asked, as OpenAI's profile reads.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"object":"list","data":[]}`)
	}))
	t.Cleanup(upstream.Close)
	host, port, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	number, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	h, s, api := serveWithAdmin(t)
	api.mustAddPlainUpstream(t, "mock", host, number, admin.UpstreamSettings{
		Profile:     ptr("openai"),
		InjectUsage: ptr(true),
	})
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "mock"})
	keyID := created.Key.ID
	p := &proxied{t: t, h: h, s: s, api: api, keyID: keyID, secret: string(created.Secret)}
	running := h.with("KMAN_ADMIN_URL=http://" + s.admin)

	link := api.mustDashboardLink(t)
	origin := link.Scheme + "://" + link.Host
	// Many steps, each a second after its page.
	ctx := dashboardBrowserFor(t, 120*time.Second)
	signInBrowser(t, ctx, link)
	settled := `document.documentElement.hasAttribute('data-settled')`
	click := func(selector string) {
		t.Helper()
		until(t, ctx, settled+` && !!document.querySelector('`+selector+`')`)
		browserRun(t, ctx, chromedp.Click(chromedp.CSS(selector)))
	}
	text := func(selector string) string {
		t.Helper()
		return browserResult(t, ctx, chromedp.Evaluate[string](
			`(document.querySelector('`+selector+`')?.textContent ?? '').replace(/\s+/g, ' ')`))
	}
	wantAll := func(what, got string, wants ...string) {
		t.Helper()
		for _, want := range wants {
			if !strings.Contains(got, want) {
				t.Errorf("%s lacks %q:\n%s", what, want, got)
			}
		}
	}

	// 1. Fresh install, no alert channel: both the terminal and the dashboard say
	// so, and the terminal names the step to take (#218).
	bare, _ := running.mustRun(t)
	wantAll("bare kman", bare, "No alert channel: kman will not tell you about a leak.", "Next: kman dashboard --next /ui/alerts/new", "kman channel add")
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/"))
	until(t, ctx, `document.documentElement.dataset.link === 'live' && document.querySelector('[data-live-list="attention"]')?.textContent.includes('Alerts are off')`)

	// 2. A canary with no name is used, by a program that names itself, from an
	// address that is hidden and a place that is not known.
	const planted = "the deploy repo's .env"
	canary := api.mustCreateCanary(t, admin.CreateCanaryRequest{Planted: planted})
	resp, body := sendThrough(t, s, "POST", "/v1/chat/completions", strings.NewReader(`{}`),
		http.Header{"Authorization": {"Bearer " + string(canary.Secret)}, "User-Agent": {"python-requests/2.31.0"}})
	wantError(t, resp, body, http.StatusUnauthorized, "invalid_key")
	api.mustWaitIncidents(t, "the canary's incident", func(l []admin.Incident) bool {
		return slices.ContainsFunc(l, func(i admin.Incident) bool { return i.ID == 1 && i.Severity == "critical" })
	})

	// The log tells of it, with its id, severity and rule, and no client address (#219).
	incidentLine := regexp.MustCompile(`(?m)^.*msg="incident opened" id=1 severity=critical rule=canary.*$`)
	var line string
	waitFor(t, "the log line of the incident", func() bool {
		line = incidentLine.FindString(s.logs.String())
		return line != ""
	})
	if strings.Contains(line, "127.0.0.1") || strings.Contains(line, "::1") {
		t.Errorf("the log line names the client address: %s", line)
	}
	if n := strings.Count(s.logs.String(), `msg="incident opened"`); n != 1 {
		t.Errorf("the log has %d incident lines, want 1:\n%s", n, s.logs)
	}

	// Bare kman leads with the incident, and points to its page (#217).
	bare, _ = running.mustRun(t)
	wantAll("bare kman", bare, "kman has 1 open incident: critical, canary planted at "+planted, "Next: kman dashboard --next /ui/incidents/1")
	if strings.Contains(bare, "kman is ready") {
		t.Errorf("bare kman says it is ready with a critical incident open:\n%s", bare)
	}

	// The incident's page: the canary is called by where it was planted (#215),
	// nobody was told (#212), the origin reads as a sentence (#213).
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/incidents/1"))
	until(t, ctx, `document.querySelector('[data-live-region="incident-evidence"]')?.textContent.includes('python-requests')`)
	wantAll("the incident's heading", text(`.incident-head .pane-head`), planted)
	if heading := text(`.incident-head .pane-head`); strings.Contains(strings.Split(heading, "·")[0], canary.Canary.ID) {
		t.Errorf("the heading names the canary by its id %s: %s", canary.Canary.ID, heading)
	}
	wantAll("the incident's page", text(`.pane`), "No alert channel took this: nobody was told.")
	evidence := text(`[data-live-region="incident-evidence"]`)
	wantAll("the evidence", evidence, "The request came from a program calling itself python-requests/2")
	if strings.Contains(evidence, "from from") {
		t.Errorf("the evidence says \"from from\": %s", evidence)
	}
	// Acknowledging a canary does not say that the key keeps working (#214).
	click(`.checklist a.button[href="/ui/incidents/1/acknowledge"]`)
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	confirm := text(`.pane-body [data-confirm]`)
	wantAll("the acknowledge panel", confirm, "The canary still refuses every request.")
	if strings.Contains(confirm, "The key keeps working") {
		t.Errorf("the acknowledge panel of a canary says the key keeps working: %s", confirm)
	}

	// 3. The key has made GET /v1/models, which a capped key refuses: the review
	// of a $5 daily cap says so, with the count (#209).
	if resp, body := p.send("GET", "/v1/models", nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models: %d %s", resp.StatusCode, body)
	}
	waitFor(t, "the request in the key's events", func() bool {
		events := api.mustListEvents(t, admin.EventQuery{Key: keyID})
		return slices.ContainsFunc(events.Events, func(e admin.Event) bool {
			return strings.Contains(e.Operation, "/v1/models")
		})
	})
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/keys/"+keyID))
	until(t, ctx, `document.documentElement.dataset.link === 'live'`)
	click(`.pane-head a[href="/ui/keys/` + keyID + `/edit"]`)
	until(t, ctx, `!!document.querySelector('#policy-form') && document.activeElement.id === 'pane'`)
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#policy-daily_cap`), "5"))
	click(`#policy-form button[type=submit]`)
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	wantAll("the review of the cap", text(`.pane-body [data-confirm] [role=alert]`),
		"This key made 1 request in the last 7 days that this change would refuse", "GET /v1/models", "unmetered_request")
	click(`.pane-body [data-confirm] button[type=submit]`)
	until(t, ctx, `location.pathname === '/ui/keys/`+keyID+`' && !!document.querySelector('#toasts .toast') && !!document.querySelector('[data-live-region="key-policy"]')`)
	// What the review said then happens.
	resp, body = p.send("GET", "/v1/models", nil)
	wantError(t, resp, body, http.StatusForbidden, "unmetered_request")

	// 4. The key is rotated, and its old secret is used: the refusal is the key's,
	// and an incident opens for it (#220), while the caller learns nothing more
	// than it does of any bad key.
	old := p.secret
	_, notAKey := sendThrough(t, s, "GET", "/v1/models", nil, http.Header{"Authorization": {"Bearer kmn_not-a-key"}})
	api.mustRotateKey(t, admin.RotateKeyRequest{ID: keyID})
	resp, body = sendThrough(t, s, "GET", "/v1/models", nil, http.Header{"Authorization": {"Bearer " + old}})
	wantError(t, resp, body, http.StatusUnauthorized, "invalid_key")
	if body != notAKey {
		t.Errorf("the old secret is answered %s, and what is no key %s", body, notAKey)
	}
	waitFor(t, "the refusal in the key's events", func() bool {
		events := api.mustListEvents(t, admin.EventQuery{Key: keyID, Kind: admin.EventRefused})
		return slices.ContainsFunc(events.Events, func(e admin.Event) bool {
			return e.RefusalCode == "invalid_key"
		})
	})
	var retired int64
	waitFor(t, "the retired-secret incident", func() bool {
		for _, i := range api.mustOpenIncidents(t) {
			if slices.Contains(i.Rules, "retired_secret") {
				retired = i.ID
			}
		}
		return retired != 0
	})
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/incidents/"+strconv.FormatInt(retired, 10)))
	until(t, ctx, `document.documentElement.dataset.link === 'live' && !!document.querySelector('.incident-head')`)
	wantAll("the retired-secret incident", text(`.pane`), "my-app", "Retired secret used")

	// 5. The retired secret is in a repo's history, twice. Scan counts one key,
	// and advises rotating, not revoking, which would end the new secret's key.
	history := "-API_KEY=" + old + "\n+API_KEY=\n...\n-export OPENAI_API_KEY=" + old + "\n"
	scanned, stderr, code := h.runWithInput(t, history, "scan", "-")
	if code != 3 {
		t.Fatalf("kman scan exited %d, want 3:\n%s%s", code, scanned, stderr)
	}
	wantAll("scan's report", scanned, "1 kman key found (2 matches) in 1 file.", "kman key show "+keyID, "kman key rotations "+keyID)
	if strings.Contains(scanned, "to end it") {
		t.Errorf("scan tells the operator to revoke the key:\n%s", scanned)
	}
	if rotate, revoke := strings.Index(scanned, "kman key rotate <key id>"), strings.Index(scanned, "kman key revoke <key id>"); rotate < 0 || revoke < rotate {
		t.Errorf("scan does not advise rotating before revoking:\n%s", scanned)
	}
	wantAll("scan's advice on revoking", scanned, "only if the key is no longer needed")
}

// waitFor polls a condition for as long as the work behind it can take: events
// reach the store in batches, every 5 seconds at most, and detection follows.
func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
