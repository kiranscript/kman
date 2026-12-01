package e2e_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// Editing a key's policy through the real binary and a browser (#162): a daily
// cap and an address lock saved from the form hold the next request; taking them
// away again warns that the key would be at risk; and a change made from the
// terminal while the form is open is found on saving, and not written over.
func TestDashboardBrowserEditsAPolicy(t *testing.T) {
	browserOrSkip(t)
	p := behindKmanAs(t, "openai-chat", "openai")
	policyOf := func() map[string]any {
		t.Helper()
		out, _ := p.h.mustRun(t, "key", "show", "my-app", "--json")
		var k struct {
			ID     string         `json:"id"`
			Policy map[string]any `json:"policy"`
		}
		if err := json.Unmarshal([]byte(out), &k); err != nil {
			t.Fatal(err)
		}
		k.Policy["id"] = k.ID
		return k.Policy
	}
	id := policyOf()["id"].(string)

	link := dashboardLink(t, p.h)
	origin := link.Scheme + "://" + link.Host
	// Several changes, each a second after its page.
	ctx := dashboardBrowserFor(t, 90*time.Second)
	signInBrowser(t, ctx, link)
	settled := `document.documentElement.hasAttribute('data-settled')`
	click := func(selector string) {
		t.Helper()
		until(t, ctx, settled)
		browserRun(t, ctx, chromedp.Click(chromedp.CSS(selector)))
	}
	// openForm opens the form from the key's page, and waits for it to have the
	// focus, so that typing goes into it.
	openForm := func() {
		t.Helper()
		click(`.pane-head a[href="/ui/keys/` + id + `/edit"]`)
		until(t, ctx, `!!document.querySelector('#policy-form') && document.activeElement.id === 'pane'`)
	}
	fill := func(field, value string) {
		t.Helper()
		browserRun(t, ctx, chromedp.Evaluate[chromedp.Void](`document.querySelector('#policy-`+field+`').value = ''`),
			chromedp.SendKeys(chromedp.CSS(`#policy-`+field), value))
	}
	review := func() {
		t.Helper()
		click(`#policy-form button[type=submit]`)
		until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	}
	save := func() { click(`.pane-body [data-confirm] button[type=submit]`) }
	saved := `location.pathname === '/ui/keys/` + id + `' && !!document.querySelector('#toasts .toast') && !!document.querySelector('[data-live-region="key-policy"]')`

	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/keys/"+id))
	until(t, ctx, `document.documentElement.dataset.link === 'live'`)
	openForm()
	fill("daily_cap", "5")
	fill("cidrs", "203.0.113.0/24")
	review()
	save()
	until(t, ctx, saved)
	if got := policyOf(); got["daily_cap_micro"] != 5e6 || got["allowed_cidrs"].([]any)[0] != "203.0.113.0/24" {
		t.Fatalf("stored: %v", got)
	}
	// The app is outside the lock, and is told so.
	resp, body := p.send("POST", "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}`))
	wantError(t, resp, body, http.StatusForbidden, "address_not_allowed")

	// Taking the cap and the lock away warns before it is saved.
	openForm()
	fill("daily_cap", "")
	fill("cidrs", "")
	review()
	warned := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('.pane-body [data-confirm] [role=alert]')?.textContent ?? ''`))
	for _, want := range []string{"key at risk", "No spend cap", "Open to any address"} {
		if !strings.Contains(warned, want) {
			t.Errorf("the warning lacks %q: %q", want, warned)
		}
	}
	click(`.pane-body [data-confirm] a.button`) // Cancel
	until(t, ctx, `!!document.querySelector('[data-live-region="key-policy"]')`)

	// The terminal changes the key while the form is open.
	openForm()
	fill("daily_cap", "50")
	p.h.mustRun(t, "key", "update", id, "--policy", `{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":2000000}`)
	until(t, ctx, `document.querySelector('[data-edit-differs]')?.getClientRects().length > 0`)
	if typed := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#policy-daily_cap').value`)); typed != "50" {
		t.Errorf("the live update changed the form: %q", typed)
	}
	click(`#policy-form button[type=submit]`)
	until(t, ctx, `!!document.querySelector('.edit-conflict')`)
	both := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('.edit-conflict').textContent.replace(/\s+/g, ' ')`))
	for _, want := range []string{"Nothing was saved", "$5.00", "$2.00", "50"} {
		if !strings.Contains(both, want) {
			t.Errorf("the conflict lacks %q: %s", want, both)
		}
	}
	if got := policyOf(); got["daily_cap_micro"] != 2e6 {
		t.Errorf("the terminal's change was written over: %v", got)
	}
	// Having seen both, the operator saves theirs.
	review()
	save()
	until(t, ctx, saved)
	if got := policyOf(); got["daily_cap_micro"] != 50e6 {
		t.Errorf("stored: %v", got)
	}
}
