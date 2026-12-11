package e2e_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// A trap set in the browser and sprung against the real binary (#161): a canary
// is created, the lines it shows once are used against the proxy as a thief
// would use them, and a critical incident appears on Needs attention that names
// where the canary was planted.
func TestDashboardBrowserCatchesACanaryAtThePlaceItWasPlanted(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	// With no channel the list holds a row that says alerts are off, which the
	// incident would push down, and the list then waits to be asked.
	h.addWebhook(t, "pager", newSink(t, 200))

	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	// Several steps, each a second after its page.
	ctx := dashboardBrowserFor(t, 90*time.Second)
	signInBrowser(t, ctx, link)
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/keys"))
	until(t, ctx, `document.documentElement.dataset.link === 'live'`)
	click := func(selector string) {
		t.Helper()
		until(t, ctx, `document.documentElement.hasAttribute('data-settled') && !!document.querySelector('`+selector+`')`)
		browserRun(t, ctx, chromedp.Click(chromedp.CSS(selector)))
	}
	click(`.keys-more a[href="/ui/keys/canaries"]`)
	click(`.pane-head a[href="/ui/keys/canaries/new"]`)
	// The pane takes the focus once it has arrived, so typing waits for that.
	until(t, ctx, `!!document.querySelector('#canary-planted') && document.activeElement.id === 'pane'`)
	const planted = "the deploy repo's .env"
	browserRun(t, ctx, chromedp.SendKeys(chromedp.CSS(`#canary-planted`), planted))
	click(`.key-form button[type=submit]`)
	until(t, ctx, `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
	click(`.pane-body [data-confirm] button[type=submit]:not([name])`)
	until(t, ctx, `document.querySelector('#modal dialog:modal [data-copy-source]')`)
	lines := browserResult(t, ctx, chromedp.Evaluate[string](`document.querySelector('#modal [data-copy-source]').textContent`))
	click(`[data-secret-done]`)
	until(t, ctx, `!document.querySelector('#modal dialog')`)

	// What a thief reads, and does with it.
	env := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(lines), "\n") {
		name, value, ok := strings.Cut(line, "=")
		if !ok {
			t.Fatalf("a planted line that sets nothing, of %d", strings.Count(lines, "\n"))
		}
		env[name] = value
	}
	if env["OPENAI_BASE_URL"] != "http://"+s.proxy+"/v1" || !strings.HasPrefix(env["OPENAI_API_KEY"], "kmn_") {
		t.Fatalf("the lines set %d variables, the base URL %q, want the proxy at %s", len(env), env["OPENAI_BASE_URL"], s.proxy)
	}
	if strings.Contains(strings.ToLower(lines), "canary") {
		t.Error("the planted lines say what they are")
	}
	click(`.rail-item[data-section="attention"]`)
	until(t, ctx, `location.pathname === '/ui/' && !document.querySelector('[data-live-list="attention"]').textContent.includes('Critical')`)
	resp, body := sendThrough(t, s, "POST", strings.TrimPrefix(env["OPENAI_BASE_URL"], "http://"+s.proxy)+"/chat/completions", strings.NewReader(`{}`),
		http.Header{"Authorization": {"Bearer " + env["OPENAI_API_KEY"]}, "User-Agent": {"curl/8.5.0"}})
	wantError(t, resp, body, 401, "invalid_key")

	// The row arrives by itself, by the priority lane. A canary with no name is
	// called by where it was planted.
	until(t, ctx, `[...document.querySelectorAll('[data-live-list="attention"] a.row')].some((row) =>
		['Critical', 'Canary used', "`+planted+`"].every((words) => row.textContent.includes(words)))`)
	click(`[data-live-list="attention"] a.row[href^="/ui/incidents/"]`)
	until(t, ctx, `document.querySelector('.pane .planted')?.textContent.trim() === "`+planted+`"`)
}
