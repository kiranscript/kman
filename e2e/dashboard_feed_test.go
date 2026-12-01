package e2e_test

import (
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// The live feed through the real binary and a browser (#160): a request through
// the proxy appears within a second; paused, the feed holds the next back and
// counts it; resumed, it shows it.
func TestDashboardBrowserLiveFeed(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	up := newLeakyUpstream(t)
	host, portText, err := net.SplitHostPort(up.srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	h.addUpstream(t, "mock", host, port)
	key := h.createKey(t, "my-app", "mock")
	send := func(agent string) {
		t.Helper()
		if resp, body := sendThrough(t, s, "GET", "/v1/things", nil, http.Header{"Authorization": {"Bearer " + key}, "User-Agent": {agent}}); resp.StatusCode != http.StatusOK {
			t.Fatalf("= %d %s", resp.StatusCode, body)
		}
	}

	ctx := dashboardBrowser(t)
	link := dashboardLink(t, h)
	signInBrowser(t, ctx, link)
	browserRun(t, ctx, chromedp.Navigate(link.Scheme+"://"+link.Host+"/ui/feed"))
	until(t, ctx, `document.documentElement.dataset.link === 'live' && document.documentElement.hasAttribute('data-settled')`)
	// shows says how many rows read a program's name.
	shows := func(agent string, n int) string {
		return `[...document.querySelectorAll('[data-stream-rows] > tr')].filter((tr) => tr.textContent.includes('` + agent + `')).length === ` + strconv.Itoa(n)
	}

	start := time.Now()
	send("first-app/1")
	until(t, ctx, shows("first-app/1", 1))
	if took := time.Since(start); took > time.Second {
		t.Errorf("the request took %v to appear", took)
	}
	until(t, ctx, `document.querySelector('[data-stream-rows] tr').textContent.includes('GET /v1/things') && document.querySelector('[data-stream-rows] tr').textContent.includes('200 Forwarded')`)

	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`[data-stream-pause]`)))
	send("second-app/2")
	until(t, ctx, `document.querySelector('[data-stream-held]').textContent === '1 new while paused'`)
	if !browserResult(t, ctx, chromedp.Evaluate[bool](shows("second-app/2", 0))) {
		t.Error("paused, the feed shows the request")
	}
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`[data-stream-pause]`)))
	until(t, ctx, shows("second-app/2", 1)+` && `+shows("first-app/1", 1))
	// Once the events are stored, each is still shown once, and reloading shows
	// the same from the store.
	h.waitClient(t, "my-app", "second-app/2")
	browserRun(t, ctx, chromedp.Reload())
	until(t, ctx, `document.documentElement.dataset.link === 'live' && `+shows("first-app/1", 1)+` && `+shows("second-app/2", 1))
	out, _ := h.mustRun(t, "events", "--forwarded", "--limit", "10")
	if !strings.Contains(out, "first-app/1") || !strings.Contains(out, "second-app/2") {
		t.Errorf("kman events does not list what the feed shows:\n%s", out)
	}
}
