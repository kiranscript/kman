package e2e_test

import (
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// The secrets of the upstream pages: a provider's key typed into the second step
// of connecting it and into a compromise, which goes one way and is shown
// nowhere; a password typed into a base URL by mistake; and the first key and
// the rotated ones, shown once.
func init() {
	var provider *leakyUpstream
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "upstreams",
		prepare: func(t *testing.T, _ *dashboardSecrets) {
			provider = newLeakyUpstream(t)
		},
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			typed := func(what, secret string) string {
				d.plant(what, secret, secret[len(secret)-24:])
				return secret
			}
			host, port := hostAndPort(t, provider.srv.URL)
			base := "http://" + host + ":" + strconv.Itoa(port) + "/v1"
			p.get("/ui/upstreams/new")
			password := typed("password typed into a base URL", "base-url-password-Qm3Zt8Vb1Rk6Wd0Hs5Ny2Lc7")
			form := url.Values{"step": {"review"}, "preset": {"custom"}, "name": {"made-on-the-page"},
				"base_url": {"http://me:" + password + "@" + host + "/v1"}, "paths": {"POST /v1/things"}}
			p.post("/ui/upstreams/new", form, 400)
			form.Set("base_url", base)
			p.post("/ui/upstreams/new", form, 200)
			form.Set("step", "create")
			p.post("/ui/upstreams/new", form, 200)
			id := regexp.MustCompile(`href="(/ui/upstreams/new/up_[0-9A-Za-z]+)"|/ui/upstreams/new/(up_[0-9A-Za-z]+)`).FindStringSubmatch(p.get("/ui/upstreams/made-on-the-page"))
			if id == nil {
				t.Fatal("the new upstream's page does not lead to its next step")
			}
			setup := id[1]
			if setup == "" {
				setup = "/ui/upstreams/new/" + id[2]
			}
			p.get(setup)
			credential := typed("provider key typed on the dashboard", "sk-typed-on-the-page-Hd7Kq2Xw9Mz4Pb6Tn1Vf8Lc3Rg5Sj0")
			// Refused, and then saved: neither answer gives it back.
			p.post(setup+"/credential", url.Values{"name": {"made-on-the-page"}, "secret": {credential + "\n" + credential}}, 400)
			p.post(setup+"/credential", url.Values{"name": {"made-on-the-page"}, "secret": {credential}}, 200)
			p.post(setup+"/credential", url.Values{"name": {"made-on-the-page"}, "secret": {credential}}, 409)
			chosen := regexp.MustCompile(`<option value="(cr_[^"]+)"`).FindStringSubmatch(p.get(setup))
			if chosen == nil {
				t.Fatal("the third step offers no key")
			}
			key := url.Values{"name": {"first-on-the-page"}, "credential": {chosen[1]}, "step": {"review"}}
			p.post(setup, key, 200)
			key.Set("step", "create")
			made := shownKey.FindString(p.post(setup, key, 200))
			if made == "" {
				t.Fatal("the first key was not shown")
			}
			d.plant("first key made on an upstream's page", made, secretBody(made))
			waiting := setup + "/" + made[len("kmn_"):len("kmn_")+8]
			heard := p.follow(waiting)
			resp, body := sendThrough(t, d.s, "POST", "/v1/things", strings.NewReader(`{}`), http.Header{"Authorization": {"Bearer " + made}})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("the first request: %d %s", resp.StatusCode, body)
			}
			heard("Working: ")
			for _, path := range []string{"/ui/upstreams", "/ui/upstreams/made-on-the-page", setup, waiting} {
				p.get(path)
			}
			compromise := regexp.MustCompile(`href="(/ui/upstreams/made-on-the-page/compromise/cr_[0-9A-Za-z]+)"`).FindStringSubmatch(p.get("/ui/upstreams/made-on-the-page"))
			if compromise == nil {
				t.Fatal("the upstream's page offers no compromise")
			}
			p.get(compromise[1])
			next := typed("provider key typed into a compromise on an upstream's page", "sk-after-the-leak-Wn4Bs9Qe2Yk7Dm1Xc6Rt3Fv8Pg5Hz0Ja")
			confirmed := url.Values{"confirm_name": {"made-on-the-page"}, "secret": {next}}
			p.post(compromise[1], url.Values{"confirm_name": {"another"}, "secret": {next}}, 400)
			modal := p.post(compromise[1], confirmed, 200)
			rotated := shownKey.FindString(modal)
			if rotated == "" || strings.Contains(modal, next) {
				t.Fatal("the compromise showed no new key, or the credential")
			}
			d.plant("key rotated from an upstream's page", rotated, secretBody(rotated))
			p.get("/ui/upstreams/made-on-the-page")
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			everywhere := func(when string) {
				t.Helper()
				d.said.add("browser's page "+when, browserResult(t, p.ctx, chromedp.Evaluate[string](everywhereInPage)))
			}
			save := func(what string) {
				t.Helper()
				secrets := modalSecrets(t, p.ctx)
				for _, secret := range secrets {
					d.plant(what, secret, secretBody(secret))
				}
				clickWhenSettled(t, p.ctx, `[data-secret-done]`)
				until(t, p.ctx, `!document.querySelector('#modal dialog')`)
				everywhere("after the modal of the " + what + " closed")
			}
			// type fills a masked field with a provider's key.
			typeKey := func(selector, what, secret string) {
				t.Helper()
				d.plant(what, secret, secret[len(secret)-24:])
				until(t, p.ctx, `!!document.querySelector('`+selector+`')`)
				browserRun(t, p.ctx, chromedp.SendKeys(chromedp.CSS(selector), secret))
			}
			host, port := hostAndPort(t, provider.srv.URL)
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+"/ui/upstreams/new"))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`{const s = document.querySelector('#upstream-preset'); s.value = 'custom'; s.dispatchEvent(new Event('change', {bubbles: true}))}`),
				chromedp.SendKeys(chromedp.CSS(`#upstream-name`), "made-in-the-browser"),
				chromedp.SendKeys(chromedp.CSS(`#upstream-base-url`), "http://"+host+":"+strconv.Itoa(port)),
				chromedp.SendKeys(chromedp.CSS(`#upstream-paths`), "* /**"))
			clickWhenSettled(t, p.ctx, `.key-form button[type=submit]`)
			confirm(t, p.ctx)
			until(t, p.ctx, `location.pathname.startsWith('/ui/upstreams/new/up_')`)
			setup := browserResult(t, p.ctx, chromedp.Evaluate[string](`location.pathname`))
			typeKey(`#credential-secret`, "provider key typed into the browser", "sk-typed-in-the-browser-Tg8Wm3Kd6Qs1Zx9Bn4Vr7Hy2Lc5Pf0")
			clickWhenSettled(t, p.ctx, `#add-credential-form button[type=submit]`)
			until(t, p.ctx, `!!document.querySelector('#new-key-name') && document.activeElement.id === 'pane'`)
			everywhere("after the provider key was saved")
			// The review and the creation go to one address, whose answers show the
			// secret: the review is searched over HTTP.
			p.showing[setup] = true
			clickWhenSettled(t, p.ctx, `.key-form button[type=submit]`)
			confirm(t, p.ctx)
			save("first key made in the browser on an upstream's page")
			clickWhenSettled(t, p.ctx, `.first-request a[href="/ui/upstreams"], .rail-item[data-section="upstreams"]`)
			until(t, p.ctx, `location.pathname === '/ui/upstreams'`)
			clickWhenSettled(t, p.ctx, `a.row[href="/ui/upstreams/made-in-the-browser"]`)
			until(t, p.ctx, `!!document.querySelector('.credential a[href*="/compromise/"]')`)
			p.showing[browserResult(t, p.ctx, chromedp.Evaluate[string](`document.querySelector('.credential a[href*="/compromise/"]').getAttribute('href')`))] = true
			clickWhenSettled(t, p.ctx, `.credential a[href*="/compromise/"]`)
			typeKey(`#compromise-secret`, "provider key typed into a compromise in the browser", "sk-leak-answered-in-browser-Mb5Xq0Rt7Ks2Vw9Dn4Fj1Gh6Yc3")
			browserRun(t, p.ctx, chromedp.SendKeys(chromedp.CSS(`#compromise-name`), "made-in-the-browser"))
			clickWhenSettled(t, p.ctx, `.pane-body [data-confirm] button[type=submit]:not(:disabled)`)
			save("key rotated in the browser from an upstream's page")
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`location.assign('/ui/audit')`))
			until(t, p.ctx, `location.pathname === '/ui/audit' && document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.back())`))
			until(t, p.ctx, `location.pathname === '/ui/upstreams/made-in-the-browser' && document.documentElement.dataset.link === 'live'`)
			everywhere("after Back to the upstream")
		},
	})
}
