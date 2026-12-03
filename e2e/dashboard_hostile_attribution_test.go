package e2e_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

// attribution keeps the answers the dashboard gave to a hostile page apart from
// the ones it gave to its own, which can arrive at any time: the signed-in
// page's event stream can be answered after the tab has begun to leave it
// (#194). So an answer belongs to whoever asked, known by the request's id. A
// request is an attacker's if a document of another origin made it, if it is a
// preflight (a page never needs one for its own origin, and the browser reports
// it under the target's URL), or if it is a navigation (reported under the
// target's URL too, and no page of the dashboard makes one while the gate
// runs). An answer to a request made before the listener began is not counted.
type attribution struct {
	origin string // the dashboard's

	mu      sync.Mutex
	hostile map[network.RequestID]bool
	answers []*network.Response // to the attackers' requests
}

// watchAnswers attributes what the tab of ctx asks for from here on.
func watchAnswers(t *testing.T, ctx context.Context, origin string) *attribution {
	t.Helper()
	a := &attribution{origin: origin, hostile: map[network.RequestID]bool{}}
	if _, err := chromedp.Call(ctx, network.Enable, network.EnableParams{}); err != nil {
		t.Fatal(err)
	}
	if err := chromedp.Listen(ctx, func(ev any) {
		a.mu.Lock()
		defer a.mu.Unlock()
		switch ev := ev.(type) {
		case *network.EventRequestWillBeSent:
			a.hostile[ev.RequestID] = !strings.HasPrefix(ev.DocumentURL, a.origin+"/") ||
				ev.Type == network.ResourceTypeDocument ||
				(ev.Initiator != nil && ev.Initiator.Type == network.InitiatorTypePreflight)
		case *network.EventResponseReceived:
			if a.hostile[ev.RequestID] {
				a.answers = append(a.answers, ev.Response)
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	return a
}

func (a *attribution) mark() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.answers)
}

// unrefusedSince lists the answers under /ui/ given to attackers since start
// that were not refusals.
func (a *attribution) unrefusedSince(start int) []*network.Response {
	a.mu.Lock()
	defer a.mu.Unlock()
	var through []*network.Response
	for _, r := range a.answers[start:] {
		// A header a page may not send without asking first is asked for by
		// OPTIONS, which carries no cookie and which kman does not answer.
		if strings.HasPrefix(r.URL, a.origin+"/ui/") && r.Status != http.StatusForbidden && r.Status != http.StatusMethodNotAllowed {
			through = append(through, r)
		}
	}
	return through
}

// The hostile-page gate passes only because kman refuses, so it is tried against
// a stand-in dashboard that refuses nothing: every answer to another origin's
// page must be caught, and the answer to the stand-in's own page, held back
// until after the mark, must not (#194).
func TestDashboardBrowserHostileGateAttribution(t *testing.T) {
	ctx := dashboardBrowser(t)
	asked, answer := make(chan struct{}), make(chan struct{})
	dashboard := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if from := r.Header.Get("Origin"); from != "" {
			w.Header().Set("Access-Control-Allow-Origin", from)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Allow-Headers", "HX-Request")
		}
		w.Header().Set("Content-Type", "text/html")
		switch {
		case r.Method == http.MethodOptions:
			w.WriteHeader(http.StatusNoContent)
		case r.URL.Path == "/ui/":
			fmt.Fprint(w, `<script>fetch('/ui/own').then(() => { window.__answered = true; });</script>`)
		case r.URL.Path == "/ui/own":
			close(asked)
			select {
			case <-answer:
			case <-r.Context().Done():
			}
		}
	}))
	t.Cleanup(dashboard.Close)
	origin := strings.Replace(dashboard.URL, "127.0.0.1", "kman.localhost", 1)
	attack := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		switch r.URL.Path {
		case "/script":
			fmt.Fprintf(w, `<script>fetch(%q, {method: 'POST', headers: {'HX-Request': 'true'}}).then(() => { window.__answered = true; });</script>`, origin+"/ui/script")
		case "/form":
			fmt.Fprintf(w, `<form id="f" method="post" action="%s/ui/form"></form><script>f.submit()</script>`, origin)
		}
	}))
	t.Cleanup(attack.Close)
	from := strings.Replace(attack.URL, "127.0.0.1", "localhost", 1)

	seen := watchAnswers(t, ctx, origin)
	browserRun(t, ctx, chromedp.Navigate(origin+"/ui/"))
	select {
	case <-asked:
	case <-time.After(10 * time.Second):
		t.Fatal("the stand-in's page asked for nothing")
	}
	start := seen.mark()
	close(answer)
	browserResult(t, ctx, chromedp.Poll[bool](`window.__answered`))
	browserRun(t, ctx, chromedp.Navigate(from+"/script"))
	browserResult(t, ctx, chromedp.Poll[bool](`window.__answered`))
	browserRun(t, ctx, chromedp.Navigate(from+"/form"))

	want := []string{"204 /ui/script", "200 /ui/script", "200 /ui/form"}
	var got []string
	for i := 0; i < 40 && len(got) < len(want); i++ {
		time.Sleep(250 * time.Millisecond)
		got = nil
		for _, r := range seen.unrefusedSince(start) {
			got = append(got, fmt.Sprintf("%d %s", r.Status, strings.TrimPrefix(r.URL, origin)))
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("the gate caught %q, want %q", got, want)
	}
}
