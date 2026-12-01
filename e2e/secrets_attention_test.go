package e2e_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// The secrets of an incident's page: a rotated key's new secret, the new
// credential typed into a compromise and the secrets it makes.
func init() {
	const (
		replacement = "sk-planted-dashboard-replacement-Qm7Xc2Lv9Ta4Rd8Wk1Hn5Zs3Pf6Jb0Ye"
		refused     = "sk-planted-dashboard-refused-Vb3Nk8Ty1Wc6Lm0Rq5Jh9Xd2Fs7Pa4Ze"
		typed       = "sk-planted-dashboard-typed-Hg5Kd9Mw2Xr7Bn4Lc1Qv8Ty6Js3Fp0Za"
	)
	var overHTTP, inTheBrowser string // the incidents of two keys turned up somewhere new
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "incident",
		prepare: func(t *testing.T, d *dashboardSecrets) {
			// A key used by one program, then by another, with no learning period,
			// opens an incident.
			// They are on two credentials, so that a compromise of one leaves the
			// other's incident to be answered in the browser.
			var keys []string
			for _, on := range [][2]string{{"leak-pages", "mock"}, {"leak-browser", "basic"}} {
				name := on[0]
				out, _ := d.h.mustRun(t, "key", "create", name, "--upstream", on[1], "--policy", `{"learning_period":"0s"}`, "--json")
				var created struct{ Secret string }
				if err := json.Unmarshal([]byte(out), &created); err != nil || created.Secret == "" {
					t.Fatalf("key create: %v", err)
				}
				d.plant("virtual key "+name, created.Secret, secretBody(created.Secret))
				keys = append(keys, created.Secret)
			}
			use := func(agent string) {
				for _, key := range keys {
					sendThrough(t, d.s, "GET", "/v1/things", nil, http.Header{"Authorization": {"Bearer " + key}, "User-Agent": {agent}})
				}
			}
			use("first-app/1")
			d.h.waitClient(t, "leak-browser", "first-app/1")
			use("second-app/2")
			incidents := map[string]string{}
			for deadline := time.Now().Add(20 * time.Second); len(incidents) < 2; time.Sleep(200 * time.Millisecond) {
				out, _ := d.h.mustRun(t, "incidents", "--open", "--json")
				var list struct {
					Incidents []struct {
						ID      int64
						KeyName string `json:"key_name"`
					}
				}
				if err := json.Unmarshal([]byte(out), &list); err != nil {
					t.Fatal(err)
				}
				for _, i := range list.Incidents {
					if strings.HasPrefix(i.KeyName, "leak-") {
						incidents[i.KeyName] = strconv.FormatInt(i.ID, 10)
					}
				}
				if time.Now().After(deadline) {
					t.Fatalf("incidents of the leaked keys: %v", incidents)
				}
			}
			overHTTP, inTheBrowser = incidents["leak-pages"], incidents["leak-browser"]
		},
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			incident := "/ui/incidents/" + overHTTP
			for _, path := range []string{"/ui/", "/ui/keys", "/ui/upstreams", "/ui/feed", "/ui/audit", incident,
				incident + "/acknowledge", incident + "/this-was-me", incident + "/disable", incident + "/rotate", incident + "/revoke",
				incident + "/compromise", incident + "/resolve"} {
				p.get(path)
			}
			heard := p.follow(incident)
			newKeys := func(modal string, what string, want int) {
				t.Helper()
				found := shownKey.FindAllString(modal, -1)
				if len(found) < want {
					t.Fatalf("%s showed %d new secrets", what, len(found))
				}
				for i, secret := range found {
					d.plant(what+" secret "+strconv.Itoa(i+1), secret, secretBody(secret))
				}
			}
			newKeys(p.post(incident+"/rotate", url.Values{"for_incident": {overHTTP}}, 200), "dashboard rotation's", 1)
			// A compromise refused for its name, then one that is made.
			d.plant("credential typed into a refused compromise", refused, refused[8:40])
			p.post(incident+"/compromise", url.Values{"confirm_name": {"wrong"}, "secret": {refused}}, 400)
			d.plant("credential given to a compromise", replacement, replacement[8:40])
			newKeys(p.post(incident+"/compromise", url.Values{"confirm_name": {"mock"}, "secret": {replacement}}, 200), "dashboard compromise's", 2)
			heard("was replaced")
			for _, path := range []string{"/ui/", incident, incident + "/compromise"} {
				p.get(path)
			}
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			path := "/ui/incidents/" + inTheBrowser
			p.showing[path+"/rotate"] = true
			d.plant("credential typed in the browser and not sent", typed, typed[8:40])
			everywhere := func(when string) {
				t.Helper()
				got := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state) + [...document.querySelectorAll('input, textarea')].map((f) => f.value).join()`))
				d.said.add("browser's page "+when, got)
			}
			confirm := func(action string) {
				t.Helper()
				until(t, p.ctx, `document.documentElement.hasAttribute('data-settled')`)
				browserRun(t, p.ctx, chromedp.Click(chromedp.CSS(`.checklist a.button[href="`+path+`/`+action+`"]`)))
				until(t, p.ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
			}
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+path))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			confirm("rotate")
			browserRun(t, p.ctx, chromedp.Click(chromedp.CSS(`.pane-body [data-confirm] button[type=submit]`)))
			until(t, p.ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
			secret := browserResult(t, p.ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
			if !shownKey.MatchString(secret) {
				t.Fatal("the browser showed no new secret")
			}
			d.plant("secret rotated in the browser", secret, secretBody(secret))
			browserRun(t, p.ctx, chromedp.Click(chromedp.CSS(`[data-secret-done]`)))
			until(t, p.ctx, `!document.querySelector('#modal dialog')`)
			everywhere("after the modal closed")
			// A credential typed and left goes with the page.
			confirm("compromise")
			browserRun(t, p.ctx, chromedp.SendKeys(chromedp.CSS(`.pane-body input[name="secret"]`), typed),
				chromedp.Evaluate[chromedp.Void](`location.assign('/ui/audit')`))
			until(t, p.ctx, `location.pathname === '/ui/audit' && document.documentElement.dataset.link === 'live'`)
			everywhere("on another page")
			browserRun(t, p.ctx, chromedp.Evaluate[chromedp.Void](`history.back()`))
			until(t, p.ctx, `location.pathname === '`+path+`/compromise' && document.documentElement.dataset.link === 'live'`)
			everywhere("after Back")
		},
	})
}
