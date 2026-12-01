package e2e_test

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// The secrets of canaries (#161): a new canary's key, shown once in the lines to
// plant, and used against the proxy while its pages and their live updates are
// read. Known sources hold no secret: their pages are searched with the rest.
func init() {
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "canaries",
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			const create = "/ui/keys/canaries/new"
			p.get(create)
			typed := url.Values{"name": {"trap-on-the-page"}, "planted": {"a wiki page"}, "format": {"mcp"},
				"base_url": {"http://" + d.s.proxy + "/v1"}, "step": {"review"}}
			p.post(create, typed, 200)
			typed.Set("step", "create")
			modal := p.post(create, typed, 200)
			secret := shownKey.FindString(modal)
			if secret == "" {
				t.Fatal("dashboard creation of a canary showed no lines to plant")
			}
			d.plant("dashboard canary's secret", secret, secretBody(secret))
			canary := "/ui/keys/" + secret[len("kmn_"):len("kmn_")+8]
			heard := p.follow("/ui/keys/canaries")
			resp, body := sendThrough(t, d.s, "POST", "/v1/chat/completions", strings.NewReader(`{}`), http.Header{"Authorization": {"Bearer " + secret}})
			wantError(t, resp, body, 401, "invalid_key")
			heard("Fired")
			for _, path := range []string{"/ui/", "/ui/keys", "/ui/keys/canaries", canary, canary + "/reset", canary + "/revoke", "/ui/audit", "/ui/feed"} {
				p.get(path)
			}
			p.post(canary+"/reset", url.Values{}, 200)
			p.post(canary+"/revoke", url.Values{"confirm_name": {"trap-on-the-page"}}, 200)
			source := url.Values{"kind": {"country"}, "value": {"DE"}, "label": {"made on the page"}, "step": {"review"}}
			p.get("/ui/keys/known-sources/new")
			p.post("/ui/keys/known-sources/new", source, 200)
			source.Set("step", "create")
			p.post("/ui/keys/known-sources/new", source, 200)
			p.get("/ui/keys/known-sources")
			for _, path := range []string{"/ui/keys/canaries", canary} {
				p.get(path)
			}
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			const create = "/ui/keys/canaries/new"
			// The answer to the confirmed form shows the secret. The review before it is
			// searched over HTTP, since both go to one address.
			p.showing[create] = true
			click := func(selector string) {
				t.Helper()
				until(t, p.ctx, `document.documentElement.hasAttribute('data-settled') && !!document.querySelector('`+selector+`')`)
				browserRun(t, p.ctx, chromedp.Click(chromedp.CSS(selector)))
			}
			everywhere := func(when string) {
				t.Helper()
				got := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state) + [...document.querySelectorAll('input, textarea')].map((f) => f.value).join()`))
				d.said.add("browser's page "+when, got)
			}
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+create))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`document.querySelector('#canary-planted').value = 'a CI secret'`))
			click(`.key-form button[type=submit]`)
			until(t, p.ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
			click(`.pane-body [data-confirm] button[type=submit]:not([name])`)
			until(t, p.ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
			shown := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
			secret := shownKey.FindString(shown)
			if secret == "" {
				t.Fatal("the browser showed no canary to plant")
			}
			d.plant("secret of a canary created in the browser", secret, secretBody(secret))
			click(`[data-secret-done]`)
			until(t, p.ctx, `!document.querySelector('#modal dialog')`)
			everywhere("after the canary's modal closed")
			until(t, p.ctx, `location.pathname !== '`+create+`'`)
			canary := browserResult(t, p.ctx, chromedp.Evaluate[string](`location.pathname`))
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => location.assign('/ui/keys/known-sources'))`))
			until(t, p.ctx, `location.pathname === '/ui/keys/known-sources' && document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.back())`))
			until(t, p.ctx, `location.pathname === '`+canary+`' && document.documentElement.dataset.link === 'live'`)
			everywhere("after Back to the canary")
		},
	})
}
