package e2e_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// Creating a key through the real binary and a browser (#158): the new key is
// shown once, with the lines to give an app; an app set up with those lines
// reaches the upstream; and where it called from, and what called, appear on the
// key's open page by themselves.
func TestDashboardBrowserCreatesAKeyAndWatchesItsFirstRequest(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	countries := geoiptest.Write(t, t.TempDir(), "c.mmdb", "DBIP-Country-Lite", geoiptest.Range{Network: "203.0.113.0/24", Country: "FR"})
	h.appendConfig(t, "\ngeoip:\n  country_db: "+countries+"\ntrusted_proxies:\n  - 127.0.0.1\n")
	s := h.serve(t)
	h.login(t, s)
	mock := newMock(t, "generic-json-thrice")
	h.addUpstream(t, "mock", mock.host, mock.port, "--sdk-env", "OPENAI_API_KEY", "--sdk-base-path", "/v1")

	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	// Several changes, each a second after its page, and the 5 s event batch.
	ctx := dashboardBrowserFor(t, 90*time.Second)
	signInBrowser(t, ctx, link)
	settled := `document.documentElement.hasAttribute('data-settled')`
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/keys"))
	until(t, ctx, `document.documentElement.dataset.link === 'live'`)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.list-head a[href="/ui/keys/new"]`)))
	// The pane takes the focus once it has arrived, so typing waits for that.
	until(t, ctx, `!!document.querySelector('.key-form') && document.activeElement.id === 'pane'`)
	// The one upstream is chosen already.
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#new-key-name`), "my-app"))
	until(t, ctx, settled)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.key-form button[type=submit]`)))
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	until(t, ctx, settled)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.pane-body [data-confirm] button[type=submit]`)))
	until(t, ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
	secret := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
	lines := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#modal .app-lines [data-copy-source]').textContent`))
	if !strings.HasPrefix(secret, "kmn_") {
		t.Fatal("the modal shows no key")
	}
	env := map[string]string{}
	for _, line := range strings.Split(lines, "\n") {
		name, value, ok := strings.Cut(strings.TrimPrefix(line, "export "), "=")
		if !ok || !strings.HasPrefix(line, "export ") {
			t.Fatalf("%d lines, one of them not an export", strings.Count(lines, "\n")+1)
		}
		env[name] = value
	}
	if env["OPENAI_API_KEY"] != secret || env["OPENAI_BASE_URL"] != "http://"+s.proxy+"/v1" {
		t.Fatalf("the lines set %d variables, the base URL %q, want the proxy at %s", len(env), env["OPENAI_BASE_URL"], s.proxy)
	}
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`[data-secret-done]`)))
	until(t, ctx, `!document.querySelector('#modal dialog')`)
	const everywhere = `document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state)`
	if strings.Contains(browserResult(t, ctx, chromedp.Evaluate[string](everywhere)), secret) {
		t.Error("the secret is still in the page after its modal closed")
	}
	until(t, ctx, `document.querySelector('[data-live-region="key-used"]')?.textContent.includes('Waiting for its first request')`)

	// The app runs, set up as the page said.
	resp, body := sendThrough(t, s, "POST", strings.TrimPrefix(env["OPENAI_BASE_URL"], "http://"+s.proxy)+"/things", strings.NewReader(`{"name":"x"}`),
		http.Header{"Authorization": {"Bearer " + env["OPENAI_API_KEY"]}, "User-Agent": {"my-sdk/4.2"}, "X-Forwarded-For": {"203.0.113.9"}})
	if resp.StatusCode != 201 {
		t.Fatalf("the app's request: %d %s", resp.StatusCode, body)
	}
	// The pane is not loaded again: its parts change by themselves. A part the
	// pointer or the focus is on waits to be asked for.
	browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`document.activeElement.blur(); window.stayed = true`))
	for _, region := range []string{"key-used", "key-callers"} {
		until(t, ctx, `(document.querySelector('[data-pane-changed]:not([hidden])')?.click(),
			['FR', 'my-sdk/4'].every((seen) => document.querySelector('[data-live-region="`+region+`"]').textContent.includes(seen)))`)
	}
	if !browserResult(t, ctx, chromedp.Evaluate[bool](`window.stayed === true`)) {
		t.Error("the page was loaded again")
	}
}
