package e2e_test

// Security review of v0.3.0: a hostile web page in the same browser, tried with
// a real browser against the real binary (THREAT-MODEL.md, "A hostile web page
// in the same browser"). The operator is signed in. Pages on another port of
// the machine, under every loopback name a browser knows, try to change
// something, to read something and to frame the dashboard; and a name that
// resolves to loopback, as a rebinding attack makes one, asks for the
// dashboard.

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

func TestDashboardBrowserHostilePagesChangeAndReadNothing(t *testing.T) {
	ctx := dashboardBrowserFor(t, 90*time.Second, chromedp.Flag("host-resolver-rules", "MAP rebind.test 127.0.0.1"))
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	signInBrowser(t, ctx, link)
	cookie := browserCookie(t, ctx, origin)
	session := cookie.Name + "=" + cookie.Value

	// What a thief would like done with the session: to end it, and to make a
	// known source, which silences a place.
	attack := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		switch r.URL.Path {
		case "/form":
			fmt.Fprintf(w, `<form id="f" method="post" action="%s/ui/keys/known-sources/new"><input name="step" value="create"><input name="kind" value="country"><input name="value" value="XX"></form><script>f.submit()</script>`, origin)
		case "/logout":
			fmt.Fprintf(w, `<form id="f" method="post" action="%s/ui/logout"></form><script>f.submit()</script>`, origin)
		case "/script":
			// What a page can try without navigating anywhere.
			fmt.Fprintf(w, `<script>
				const o = %q;
				const tried = [];
				const attempts = {
					'fetch GET': () => fetch(o + '/ui/keys', {credentials: 'include'}),
					'fetch GET no-cors': () => fetch(o + '/ui/keys', {credentials: 'include', mode: 'no-cors'}),
					'fetch POST no-cors': () => fetch(o + '/ui/logout', {method: 'POST', credentials: 'include', mode: 'no-cors'}),
					'fetch POST with the htmx header': () => fetch(o + '/ui/keys/known-sources/new', {method: 'POST', credentials: 'include', headers: {'HX-Request': 'true'}, body: 'step=create&kind=country&value=XX'}),
					'EventSource': () => new Promise((resolve, reject) => { const e = new EventSource(o + '/ui/stream?page=AAAAAAAAAAAAAAAAAAAAAAAAAA', {withCredentials: true}); e.onerror = () => { e.close(); reject(new Error('refused')); }; e.addEventListener('ready', () => { e.close(); resolve('OPEN'); }); }),
					'script src': () => new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = o + '/ui/'; s.onload = () => resolve('LOADED'); s.onerror = () => reject(new Error('blocked')); document.head.append(s); }),
					'stylesheet': () => new Promise((resolve, reject) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = o + '/ui/keys'; l.onload = () => resolve('LOADED'); l.onerror = () => reject(new Error('blocked')); document.head.append(l); }),
					'image': () => new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve('LOADED'); i.onerror = () => reject(new Error('blocked')); i.src = o + '/ui/keys'; }),
				};
				Promise.allSettled(Object.entries(attempts).map(([name, go]) => Promise.resolve().then(go).then(
					(v) => tried.push(name + ': got ' + (v && v.status !== undefined ? v.status + ' ' + v.type : v)),
					() => tried.push(name + ': failed')))).then(() => { window.__tried = tried; });
			</script>`, origin)
		case "/frame":
			fmt.Fprintf(w, `<iframe id="dash" src="%s/ui/" width="800" height="600"></iframe>`, origin)
		}
	}))
	t.Cleanup(attack.Close)
	_, port, _ := strings.Cut(strings.TrimPrefix(attack.URL, "http://"), ":")
	attackers := []string{
		"http://kman.localhost:" + port, // the dashboard's own site, another port
		"http://localhost:" + port,      // another site, on the same machine
		"http://127.0.0.1:" + port,
	}

	var mu sync.Mutex
	var seen []*network.Response
	if _, err := chromedp.Call(ctx, network.Enable, network.EnableParams{}); err != nil {
		t.Fatal(err)
	}
	if err := chromedp.Listen(ctx, func(ev any) {
		if r, ok := ev.(*network.EventResponseReceived); ok {
			mu.Lock()
			seen = append(seen, r.Response)
			mu.Unlock()
		}
	}); err != nil {
		t.Fatal(err)
	}
	// refusedSince says every answer the dashboard gave since start was a refusal.
	refusedSince := func(label string, start int) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		for _, r := range seen[start:] {
			// A header a page may not send without asking first is asked for by
			// OPTIONS, which carries no cookie and which kman does not answer.
			if strings.HasPrefix(r.URL, origin+"/ui/") && r.Status != http.StatusForbidden && r.Status != http.StatusMethodNotAllowed {
				t.Errorf("%s: %s was answered %d, not refused", label, r.URL, r.Status)
			}
		}
	}
	mark := func() int { mu.Lock(); defer mu.Unlock(); return len(seen) }
	unharmed := func(label string) {
		t.Helper()
		status, _, ended := dashboardRequest(t, s.admin, link.Host, "GET", "/ui/", session)
		if status != 200 || ended != "" {
			t.Errorf("%s: the session ended (status %d)", label, status)
		}
		if out, _ := h.mustRun(t, "known-source", "list"); strings.Contains(out, "XX") {
			t.Errorf("%s: a known source was made:\n%s", label, out)
		}
	}

	for _, from := range attackers {
		// A form posted from the page, which the browser follows: the dashboard's
		// answer, in the top-level window, is a refusal.
		for _, path := range []string{"/form", "/logout"} {
			start := mark()
			browserRun(t, ctx, chromedp.Navigate(from+path))
			// The page submits its form by itself, which replaces the page.
			var body string
			for i := 0; i < 40 && !strings.Contains(body, "refused"); i++ {
				time.Sleep(250 * time.Millisecond)
				if text, err := chromedp.Run(ctx, chromedp.Evaluate[string](`document.body.innerText`)); err == nil {
					body = text
				}
			}
			if !strings.Contains(body, "Cross-origin request refused") {
				t.Errorf("%s%s: the dashboard answered %q", from, path, body)
			}
			refusedSince(from+path, start)
			unharmed(from + path)
		}

		// Everything a script can try.
		start := mark()
		browserRun(t, ctx, chromedp.Navigate(from+"/script"))
		tried := browserResult(t, ctx, chromedp.Poll[[]string](`window.__tried`))
		if len(tried) != 8 {
			t.Errorf("%s: %d attempts were made, want 8: %v", from, len(tried), tried)
		}
		for _, line := range tried {
			if strings.Contains(line, "LOADED") || strings.Contains(line, "OPEN") || (strings.Contains(line, "got") && !strings.Contains(line, "got 0 opaque")) {
				t.Errorf("%s: a hostile script got through: %s", from, line)
			}
		}
		time.Sleep(500 * time.Millisecond) // the last of the answers
		refusedSince(from+"/script", start)
		unharmed(from + "/script")

		// Framing: the dashboard is not shown in a frame.
		browserRun(t, ctx, chromedp.Navigate(from+"/frame"), chromedp.WaitVisible(`#dash`))
		var shown, settled bool
		for i := 0; i < 40 && !settled; i++ {
			result, err := chromedp.Call(ctx, page.GetFrameTree, cdp.Empty{})
			if err != nil {
				t.Fatal(err)
			}
			for _, child := range result.FrameTree.ChildFrames {
				shown = child.Frame.URL == origin+"/ui/" && child.Frame.UnreachableURL == ""
				settled = settled || child.Frame.UnreachableURL != "" || strings.HasPrefix(child.Frame.URL, "chrome-error:")
			}
			if !settled {
				time.Sleep(250 * time.Millisecond)
			}
		}
		if shown {
			t.Errorf("%s: the dashboard was shown in a frame", from)
		}
		unharmed(from + "/frame")
	}

	// A name that resolves to loopback, as a rebinding attack makes one, reaches
	// kman with its own Host: kman refuses it before anything else.
	_, adminPort, _ := strings.Cut(s.admin, ":")
	rebound := "http://rebind.test:" + adminPort
	browserRun(t, ctx, chromedp.Navigate(rebound+"/ui/"))
	body := browserResult(t, ctx, chromedp.Evaluate[string](`document.body.innerText`))
	if !strings.Contains(body, "Misdirected Request") {
		t.Errorf("a rebound name was answered %q", body)
	}
	if cookies, err := chromedp.Call(ctx, network.GetCookies, network.GetCookiesParams{URLs: []string{rebound}}); err != nil || len(cookies.Cookies) != 0 {
		t.Errorf("a rebound name was given a cookie: %v %v", cookies, err)
	}
}
