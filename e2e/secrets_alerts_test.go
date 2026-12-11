package e2e_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// The secrets of the alert channel pages (#218): a channel's address, typed into
// the confirmation that adds it, which goes one way and is shown nowhere, not
// even when it is refused or the channel does not answer; and a webhook's
// signing secret, shown once.
var shownSigningSecret = regexp.MustCompile(`kmwhsec_[0-9a-f]{64}`)

func init() {
	var receiver *httptest.Server
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "alert channels",
		prepare: func(t *testing.T, _ *dashboardSecrets) {
			receiver = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(http.StatusNotFound)
			}))
			t.Cleanup(receiver.Close)
		},
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			const create = "/ui/alerts/new"
			typed := func(what, path string) string {
				d.plant(what, path, path[len(path)-24:])
				return receiver.URL + "/" + path
			}
			address := typed("channel address typed on the dashboard", "services-typed-on-the-page-Qm3Zt8Vb1Rk6Wd0Hs5Ny2Lc7")
			form := url.Values{"name": {"made-on-the-page"}, "kind": {"webhook"}, "min_severity": {"medium"}, "step": {"review"}}
			p.get("/ui/alerts")
			p.get(create)
			p.post(create, form, 200)
			form.Set("step", "create")
			// Refused, then added, then refused for its name: no answer gives it back.
			form.Set("url", strings.Replace(address, "http://", "http://me:pass@", 1))
			p.post(create, form, 400)
			form.Set("url", address)
			signing := shownSigningSecret.FindString(p.post(create, form, 200))
			if signing == "" {
				t.Fatal("the webhook's signing secret was not shown")
			}
			d.plant("signing secret of a webhook added on the page", signing, signing[len(signing)-24:])
			p.post(create, form, 409)
			id := regexp.MustCompile(`/ui/alerts/(ch_[0-9A-Za-z]+)/test`).FindStringSubmatch(p.get("/ui/alerts"))
			if id == nil {
				t.Fatal("the new channel is not listed")
			}
			channel := "/ui/alerts/" + id[1]
			p.get(channel + "/test")
			p.post(channel+"/test", url.Values{}, 400) // it answers 404
			p.get(channel + "/remove")
			p.post(channel+"/remove", url.Values{"confirm_name": {"another"}}, 400)
			p.post(channel+"/remove", url.Values{"confirm_name": {"made-on-the-page"}}, 200)
			for _, path := range []string{"/ui/", "/ui/alerts", "/ui/audit"} {
				p.get(path)
			}
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			const create = "/ui/alerts/new"
			// The answer to the confirmed form shows the signing secret.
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
			path := "services-typed-in-the-browser-Hd7Kq2Xw9Mz4Pb6Tn1Vf8Lc3"
			d.plant("channel address typed in the browser", path, path[len(path)-24:])
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+create))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`document.querySelector('#channel-name').value = 'browser-hook'; document.querySelector('#channel-kind').value = 'webhook'`))
			click(`.key-form button[type=submit]`)
			until(t, p.ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
			browserRun(t, p.ctx, chromedp.SendKeys(chromedp.CSS(`#channel-url`), receiver.URL+"/"+path))
			click(`.pane-body [data-confirm] button[type=submit]:not([name])`)
			until(t, p.ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
			signing := shownSigningSecret.FindString(browserResult(t, p.ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`)))
			if signing == "" {
				t.Fatal("the browser showed no signing secret")
			}
			d.plant("signing secret of a webhook added in the browser", signing, signing[len(signing)-24:])
			click(`[data-secret-done]`)
			until(t, p.ctx, `!document.querySelector('#modal dialog')`)
			everywhere("after the signing secret's modal closed")
		},
	})
}
