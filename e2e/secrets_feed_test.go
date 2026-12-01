package e2e_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/chromedp/chromedp"
)

// The secrets of the live feed and the audit log: a key that makes requests,
// a secret an app puts in a request's query string, and admin tokens, whose
// making the audit log records.
func init() {
	const query = "sk-planted-in-a-query-string-Xk4Rm9Wq2Ln7Tb5Jd8Hf3Vc6Zs1Pa0Ye"
	var key, id string
	send := func(t *testing.T, d *dashboardSecrets, agent string) {
		sendThrough(t, d.s, "GET", "/v1/things?api_key="+query, nil, http.Header{"Authorization": {"Bearer " + key}, "User-Agent": {agent}})
	}
	token := func(t *testing.T, d *dashboardSecrets, name string) {
		t.Helper()
		out, _ := d.h.mustRun(t, "admin-token", "create", name, "--json")
		secret := jsonString(t, out, "secret")
		d.plant("admin token "+name, secret, secretBody(secret))
	}
	dashboardSecretSteps = append(dashboardSecretSteps, dashboardSecretStep{
		name: "feed",
		prepare: func(t *testing.T, d *dashboardSecrets) {
			out, _ := d.h.mustRun(t, "key", "create", "feed-app", "--upstream", "mock", "--json")
			key = jsonString(t, out, "secret")
			id = jsonString(t, jsonString(t, out, "key"), "id")
			d.plant("virtual key feed-app", key, secretBody(key))
			d.plant("secret in a query string", query, query[9:45])
			token(t, d, "feed-watcher")
		},
		pages: func(t *testing.T, d *dashboardSecrets, p *dashboardPages) {
			for _, path := range []string{"/ui/feed", "/ui/feed/outcome/refused", "/ui/feed/key/" + id, "/ui/audit",
				"/ui/audit/action/admin_token.create", "/ui/prices"} {
				p.get(path)
			}
			heard := p.follow("/ui/feed")
			send(t, d, "feed-pages/1")
			heard("feed-pages/1")
			heard = p.follow("/ui/audit")
			token(t, d, "feed-live-pages")
			heard("feed-live-pages")
		},
		browser: func(t *testing.T, d *dashboardSecrets, p *dashboardTab) {
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+"/ui/feed"))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			send(t, d, "feed-browser/2")
			until(t, p.ctx, `document.querySelector('[data-stream-rows]').textContent.includes('feed-browser/2')`)
			browserRun(t, p.ctx, chromedp.Navigate(p.origin+"/ui/audit"))
			until(t, p.ctx, `document.documentElement.dataset.link === 'live'`)
			token(t, d, "feed-live-browser")
			until(t, p.ctx, `document.querySelector('[data-stream-rows]').textContent.includes('feed-live-browser')`)
		},
	})
}

// jsonString is a field of a JSON object: a string as it is, anything else as
// JSON.
func jsonString(t *testing.T, object, field string) string {
	t.Helper()
	var all map[string]json.RawMessage
	if err := json.Unmarshal([]byte(object), &all); err != nil || all[field] == nil {
		t.Fatalf("no %s in the output: %v", field, err)
	}
	var text string
	if json.Unmarshal(all[field], &text) == nil {
		return text
	}
	return string(all[field])
}
