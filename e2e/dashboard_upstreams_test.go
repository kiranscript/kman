package e2e_test

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// everywhereInPage is all a page holds that a secret could linger in.
const everywhereInPage = `document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state) + [...document.querySelectorAll('input, textarea')].map((f) => f.value).join()`

// clickWhenSettled clicks a control once the page has stood long enough to take
// a change.
func clickWhenSettled(t *testing.T, ctx context.Context, selector string) {
	t.Helper()
	until(t, ctx, `document.documentElement.hasAttribute('data-settled') && !!document.querySelector('`+selector+`')`)
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(selector)))
}

// hostAndPort are those of a test server's URL.
func hostAndPort(t *testing.T, raw string) (string, int) {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	host, portText, err := net.SplitHostPort(u.Host)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	return host, port
}

// confirm confirms what a form's review shows, once it has taken the focus and
// so stands where it is clicked.
func confirm(t *testing.T, ctx context.Context) {
	t.Helper()
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	clickWhenSettled(t, ctx, `.pane-body [data-confirm] button[type=submit]:not([name])`)
}

// modalSecrets are the secrets the open modal shows.
func modalSecrets(t *testing.T, ctx context.Context) []string {
	t.Helper()
	until(t, ctx, `!!document.querySelector('#modal dialog:modal .secret-value')`)
	return browserResult(t, ctx, chromedp.Evaluate[[]string](`[...document.querySelectorAll('#modal .secret-value [data-copy-source]')].map((e) => e.textContent)`))
}

// A fresh install, through the real binary and a browser (#159, SPEC M3 done
// when "add an upstream with a first key"): the welcome leads to connecting a
// provider, whose three steps are saved one by one; the app is set up with the
// lines the page gives, and the page says it works by itself once the app's
// first request gets through.
func TestDashboardBrowserConnectsAProviderAndSeesItsFirstRequest(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	provider := newLeakyUpstream(t)
	host, port := hostAndPort(t, provider.srv.URL)

	link := dashboardLink(t, h)
	// Three changes, each a second after its page, and the 5 s event batch.
	ctx := dashboardBrowserFor(t, 90*time.Second)
	signInBrowser(t, ctx, link)

	until(t, ctx, `document.querySelector('.welcome h1')?.textContent === 'Welcome to kman'`)
	clickWhenSettled(t, ctx, `.welcome a[href="/ui/upstreams/new"]`)
	// The pane takes the focus once it has arrived, so typing waits for that.
	until(t, ctx, `!!document.querySelector('#upstream-preset') && document.activeElement.id === 'pane'`)
	// Choosing a preset fills in the rest, and choosing another replaces it.
	choose := func(preset string) {
		browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`{const s = document.querySelector('#upstream-preset'); s.value = '`+preset+`'; s.dispatchEvent(new Event('change', {bubbles: true}))}`))
	}
	filled := func(name, url string, custom bool) {
		t.Helper()
		until(t, ctx, `document.querySelector('#upstream-name').value === '`+name+`' && document.querySelector('#upstream-base-url').value === '`+url+`' && !!document.querySelector('#upstream-paths').offsetParent === `+strconv.FormatBool(custom))
	}
	choose("openai")
	filled("openai", "https://api.openai.com/v1", false)
	choose("anthropic")
	filled("anthropic", "https://api.anthropic.com", false)
	choose("custom")
	filled("", "", true)
	browserRun(t, ctx,
		chromedp.SendKeys(chromedp.CSS(`#upstream-name`), "my-provider"),
		chromedp.SendKeys(chromedp.CSS(`#upstream-base-url`), "http://"+host+":"+strconv.Itoa(port)+"/v1"),
		chromedp.SendKeys(chromedp.CSS(`#upstream-paths`), "POST /v1/things"))
	clickWhenSettled(t, ctx, `.key-form button[type=submit]`)
	confirm(t, ctx)

	// The second step takes the focus, in its masked field.
	const credential = "sk-typed-into-the-browser-0123456789abcdefghij"
	until(t, ctx, `document.activeElement.id === 'credential-secret'`)
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#credential-secret`), credential))
	// A reload goes on from here, without what was typed.
	browserRun(t, ctx, chromedp.Reload())
	until(t, ctx, `!!document.querySelector('#credential-secret') && document.documentElement.dataset.link === 'live'`)
	if got := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#credential-secret').value`)); got != "" {
		t.Error("what was typed is back after a reload")
	}
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#credential-secret`), credential))
	clickWhenSettled(t, ctx, `#add-credential-form button[type=submit]`)

	until(t, ctx, `!!document.querySelector('#new-key-name') && document.activeElement.id === 'pane'`)
	if strings.Contains(browserResult(t, ctx, chromedp.Evaluate[string](everywhereInPage)), credential) {
		t.Fatal("the provider's key is still in the page after it was saved")
	}
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#new-key-name`), "my-app"))
	clickWhenSettled(t, ctx, `.key-form button[type=submit]`)
	confirm(t, ctx)
	secrets := modalSecrets(t, ctx)
	if len(secrets) != 1 || !strings.HasPrefix(secrets[0], "kmn_") {
		t.Fatal("the modal shows no key")
	}
	secret := secrets[0]
	baseURL := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#modal .app-lines code:not([data-copy-source])').textContent.trim()`))
	if baseURL != "http://"+s.proxy+"/v1" {
		t.Fatalf("the base URL shown is %q, want the proxy at %s", baseURL, s.proxy)
	}
	clickWhenSettled(t, ctx, `[data-secret-done]`)
	until(t, ctx, `!document.querySelector('#modal dialog') && document.documentElement.dataset.link === 'live'`)
	until(t, ctx, `document.querySelector('[data-live-region="first-request"]').textContent.includes('Waiting for your app’s first request…')`)
	if page := browserResult(t, ctx, chromedp.Evaluate[string](everywhereInPage)); strings.Contains(page, secret) || strings.Contains(page, credential) {
		t.Fatal("a secret is still in the page after its modal closed")
	}
	if !browserResult(t, ctx, chromedp.Evaluate[bool](`window.stayed = true, document.querySelector('.first-request').textContent.includes('`+baseURL+`')`)) {
		t.Error("the base URL is not shown while waiting")
	}

	// The app runs, set up as the page said. The operator does nothing more.
	resp, body := sendThrough(t, s, "POST", strings.TrimPrefix(baseURL, "http://"+s.proxy)+"/things", strings.NewReader(`{"name":"x"}`),
		http.Header{"Authorization": {"Bearer " + secret}, "User-Agent": {"my-sdk/4.2"}})
	if resp.StatusCode != 200 {
		t.Fatalf("the app's request: %d %s", resp.StatusCode, body)
	}
	got := provider.requests()
	if len(got) != 1 || got[0].Header.Get("Authorization") != "Bearer "+credential {
		t.Fatalf("the provider got %d requests, not with its key", len(got))
	}
	until(t, ctx, `/Working: first request from my-sdk\/4 at \d/.test(document.querySelector('[data-live-region="first-request"]').textContent.replace(/\s+/g, ' '))`)
	if !browserResult(t, ctx, chromedp.Evaluate[bool](`window.stayed === true`)) {
		t.Error("the page was loaded again")
	}
	clickWhenSettled(t, ctx, `[data-live-region="first-request"] a`)
	until(t, ctx, `location.pathname.startsWith('/ui/keys/') && document.querySelector('.pane h1')?.textContent.includes('my-app')`)
}

// Credential compromise from an upstream's page, through the real binary and a
// browser (#159): every key on the credential is rotated, each new secret is
// shown once, and the audit log holds what was done.
func TestDashboardBrowserAnswersALeakedCredentialFromItsUpstream(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	provider := newLeakyUpstream(t)
	host, port := hostAndPort(t, provider.srv.URL)
	h.addUpstream(t, "mock", host, port)
	old := []string{h.createKey(t, "web", "mock"), h.createKey(t, "worker", "mock")}

	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	ctx := dashboardBrowserFor(t, 60*time.Second)
	signInBrowser(t, ctx, link)
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/upstreams/mock"))
	until(t, ctx, `document.documentElement.dataset.link === 'live'`)
	clickWhenSettled(t, ctx, `.credential a[href*="/compromise/"]`)
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	said := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('.pane-body [data-confirm]').textContent.replace(/\s+/g, ' ')`))
	for _, want := range []string{"Rotates the 2 virtual keys", "Revoke the leaked key at the provider first", "kman credential compromise mock"} {
		if !strings.Contains(said, want) {
			t.Errorf("the confirmation does not say %q", want)
		}
	}
	const fresh = "sk-the-new-provider-key-0123456789abcdefghijKLMN"
	const submit = `.pane-body [data-confirm] button[type=submit]`
	// The name is typed before the action is offered.
	until(t, ctx, `document.querySelector('`+submit+`').disabled`)
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#compromise-secret`), fresh), chromedp.SendKeys(chromedp.CSS(`#compromise-name`), "mock"))
	clickWhenSettled(t, ctx, submit+`:not(:disabled)`)
	secrets := modalSecrets(t, ctx)
	if len(secrets) != 2 || secrets[0] == secrets[1] || !strings.HasPrefix(secrets[0], "kmn_") || !strings.HasPrefix(secrets[1], "kmn_") {
		t.Fatalf("the modal shows %d new secrets, want 2", len(secrets))
	}
	clickWhenSettled(t, ctx, `[data-secret-done]`)
	until(t, ctx, `!document.querySelector('#modal dialog')`)
	until(t, ctx, `document.querySelector('.credential').textContent.includes('ends in KLMN')`)
	gone := func(when string) {
		t.Helper()
		page := browserResult(t, ctx, chromedp.Evaluate[string](everywhereInPage))
		for _, secret := range append(slices.Clone(secrets), fresh) {
			if strings.Contains(page, secret) {
				t.Errorf("a secret is in the page %s", when)
			}
		}
	}
	gone("after its modal closed")
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/audit"))
	until(t, ctx, `location.pathname === '/ui/audit' && document.documentElement.dataset.link === 'live'`)
	browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.back())`))
	until(t, ctx, `location.pathname === '/ui/upstreams/mock' && document.documentElement.dataset.link === 'live'`)
	gone("after Back")

	audit, _ := h.mustRun(t, "audit", "--limit", "100")
	if n := strings.Count(audit, "credential.compromise"); n != 1 {
		t.Errorf("%d credential.compromise entries in:\n%s", n, audit)
	}
	if n := strings.Count(audit, "key.rotate"); n != 2 {
		t.Errorf("%d key.rotate entries in:\n%s", n, audit)
	}
	send := func(secret string) int {
		resp, _ := sendThrough(t, s, "POST", "/v1/things", strings.NewReader(`{}`), http.Header{"Authorization": {"Bearer " + secret}})
		return resp.StatusCode
	}
	for _, secret := range old {
		if got := send(secret); got != 401 {
			t.Errorf("an old key answers %d", got)
		}
	}
	for _, secret := range secrets {
		if got := send(secret); got != 200 {
			t.Errorf("a new key answers %d", got)
		}
	}
	if got := provider.requests(); len(got) != 2 || got[0].Header.Get("Authorization") != "Bearer "+fresh {
		t.Errorf("the provider got %d requests, not with the new key", len(got))
	}
}
