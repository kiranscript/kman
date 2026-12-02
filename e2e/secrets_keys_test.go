package e2e_test

import (
	"net/url"
	"regexp"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// The secrets of the key pages: a new key's, shown once with the lines for an
// app, and the new secret of a key rotated from its page.
func init() {
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "keys",
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			form := p.get("/ui/keys/new")
			credential := regexp.MustCompile(`<option value="(cr_[^"]+)"[^>]*>mock</option>`).FindStringSubmatch(form)
			if credential == nil {
				t.Fatal("the form offers no key on the mock upstream")
			}
			typed := url.Values{"name": {"made-on-the-page"}, "credential": {credential[1]}, "step": {"review"}}
			p.post("/ui/keys/new", typed, 200)
			// planted takes the secrets a modal shows, which the lines for the app
			// show again.
			planted := func(modal, what string) string {
				t.Helper()
				found := shownKey.FindString(modal)
				if found == "" {
					t.Fatalf("%s showed no new secret", what)
				}
				d.plant(what+" secret", found, secretBody(found))
				return found
			}
			typed.Set("step", "create")
			modal := p.post("/ui/keys/new", typed, 200)
			made := planted(modal, "dashboard creation's")
			if !strings.Contains(modal, "=http://") && !strings.Contains(modal, "base URL") {
				t.Error("the new key came with nothing to give an app")
			}
			key := "/ui/keys/" + made[len("kmn_"):len("kmn_")+8]
			for _, path := range []string{"/ui/keys", key, key + "/disable", key + "/rotate", key + "/revoke"} {
				p.get(path)
			}
			heard := p.follow(key)
			planted(p.post(key+"/rotate", url.Values{}, 200), "dashboard key page rotation's")
			heard("Stopped working at once")
			p.post(key+"/disable", url.Values{}, 200)
			p.post(key+"/revoke", url.Values{"confirm_name": {"made-on-the-page"}}, 200)
			for _, path := range []string{"/ui/keys", key, "/ui/keys/new"} {
				p.get(path)
			}
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			// The answer to the confirmed form shows the secret. The review before it is
			// searched over HTTP, since both go to one address.
			p.showing["/ui/keys/new"] = true
			everywhere := func(when string) {
				t.Helper()
				got := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state) + [...document.querySelectorAll('input, textarea')].map((f) => f.value).join()`))
				d.said.add("browser's page "+when, got)
			}
			click := func(selector string) {
				t.Helper()
				until(t, p.ctx, `document.documentElement.hasAttribute('data-settled') && !!document.querySelector('`+selector+`')`)
				browserRun(t, p.ctx, chromedp.Click(chromedp.CSS(selector)))
			}
			// save takes the secret a modal shows, and closes it.
			save := func(what string) {
				t.Helper()
				until(t, p.ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
				secret := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
				if !shownKey.MatchString(secret) {
					t.Fatal("the browser showed no new secret")
				}
				d.plant(what, secret, secretBody(secret))
				click(`[data-secret-done]`)
				until(t, p.ctx, `!document.querySelector('#modal dialog')`)
				everywhere("after the modal of the " + what + " closed")
			}
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+"/ui/keys/new"))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`const s = document.querySelector('#new-key-credential'); s.value = [...s.options].find((o) => o.textContent === 'mock').value`))
			click(`.key-form button[type=submit]`)
			until(t, p.ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
			click(`.pane-body [data-confirm] button[type=submit]:not([name])`)
			save("secret of a key created in the browser")
			until(t, p.ctx, `location.pathname !== '/ui/keys/new'`)
			key := browserResult(t, p.ctx, chromedp.Evaluate[string](`location.pathname`))
			p.showing[key+"/rotate"] = true
			click(`.key-page .actions a[href="` + key + `/rotate"]`)
			until(t, p.ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
			click(`.pane-body [data-confirm] button[type=submit]`)
			save("secret rotated on a key's page in the browser")
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`location.assign('/ui/audit')`))
			until(t, p.ctx, `location.pathname === '/ui/audit' && document.documentElement.dataset.link === 'live'`)
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`history.back()`))
			until(t, p.ctx, `location.pathname === '`+key+`' && document.documentElement.dataset.link === 'live'`)
			everywhere("after Back to the key")
		},
	})
}
