package dashboard

// Every page state, each with the way to reach it. The accessibility test and
// the screenshots walk this list.

import (
	"net/http"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"

	"github.com/kiranscript/kman/internal/admin"
)

// A pageState is one thing a page can look like. reach starts a dashboard and
// brings the tab to it.
type pageState struct {
	name  string
	reach func(b *browser)
}

var pageStates []pageState

func at(name string, reach func(b *browser)) {
	pageStates = append(pageStates, pageState{name, reach})
}

// onSample signs in to a dashboard serving the sample and opens path.
func onSample(b *browser, path string) (*live, *sample) {
	f := newSample()
	d := serveDashboard(b.t, f.install)
	b.signIn(d)
	b.open(d, path)
	return d, f
}

func init() {
	at("gallery", func(b *browser) {
		d := serveDashboard(b.t, withGallery)
		b.signIn(d)
		b.open(d, "/ui/gallery")
	})
	// The empty frame: the dashboard as it is, before its pages are built.
	for _, page := range []struct{ name, path string }{
		{"frame-attention", "/ui/"}, {"frame-keys", "/ui/keys"}, {"frame-upstreams", "/ui/upstreams"},
		{"frame-feed", "/ui/feed"}, {"frame-audit", "/ui/audit"}, {"frame-not-found", "/ui/nothing"},
	} {
		at(page.name, func(b *browser) {
			d := serveDashboard(b.t)
			b.signIn(d)
			b.open(d, page.path)
		})
	}
	at("sample-summary", func(b *browser) { onSample(b, "/ui/") })
	at("sample-incident", func(b *browser) { onSample(b, "/ui/incidents/1") })
	at("sample-key", func(b *browser) { onSample(b, "/ui/keys/k1") })
	at("sample-error", func(b *browser) { onSample(b, "/ui/incidents/broken") })
	at("sample-loading", func(b *browser) {
		_, f := onSample(b, "/ui/")
		b.t.Cleanup(func() { close(f.slow) })
		b.run(`const a = document.querySelector('a.row'); a.setAttribute('hx-get', '/ui/incidents/slow'); a.setAttribute('href', '/ui/incidents/slow'); htmx.process(a)`)
		b.click("a.row")
		b.until("the skeleton", `document.querySelector('#pane .loading .skeleton')`)
	})
	at("sample-new-rows", func(b *browser) {
		_, f := onSample(b, "/ui/incidents/1")
		if err := f.change(b.t.Context(), func(rows []listRow) []listRow {
			return append([]listRow{incidentRow(20, "just-opened")}, rows...)
		}); err != nil {
			b.t.Fatal(err)
		}
		b.until("the pill", `document.querySelector('[data-new-pill]:not([hidden])')`)
	})
	at("sample-secret", func(b *browser) {
		onSample(b, "/ui/keys/k1")
		b.settled()
		b.click(`.pane-head button`)
		b.until("the secret", `document.querySelector('#modal dialog:modal')`)
	})
	at("sample-shortcuts", func(b *browser) {
		onSample(b, "/ui/incidents/1")
		b.press("?")
		b.until("the sheet", `document.querySelector('#shortcuts:popover-open')`)
	})
	at("sample-hint", func(b *browser) {
		onSample(b, "/ui/incidents/1")
		b.click(".hint-term")
		b.until("the hint", `document.querySelector('.hint-body:popover-open')`)
	})
	at("state-lost", func(b *browser) {
		d, held := serveDashboard(b.t), make(chan struct{})
		b.t.Cleanup(func() { close(held) })
		d.stop()
		d.wrap = holding(alivePath, held)
		d.resume()
		b.signIn(d)
		b.open(d, "/ui/")
		endStreams(d)
		b.until("the notice", `document.querySelector('[data-notice="lost"]')`)
	})
	at("state-unreachable", func(b *browser) {
		d, _ := onSample(b, "/ui/incidents/1")
		d.stop()
		b.until("the notice", `document.querySelector('[data-notice="unreachable"]')`)
	})
	at("state-restarted", func(b *browser) {
		d, _ := onSample(b, "/ui/incidents/1")
		d.restart()
		b.until("the notice", `document.querySelector('[data-notice="restarted"]')`)
	})
	at("state-off", func(b *browser) {
		f := newSample()
		d := serveDashboard(b.t, f.install, func(s *Server) { s.streams.perSession = 0 })
		b.signIn(d)
		b.do(chromedp.Navigate(d.url + "/ui/incidents/1"))
		b.until("the notice", `document.querySelector('[data-notice="off"]')`)
	})
	at("state-resumed", func(b *browser) {
		d, _ := onSample(b, "/ui/incidents/1")
		d.stop()
		b.until("the loss", `document.querySelector('[data-notice="unreachable"]')`)
		d.resume()
		b.until("the toast", `document.querySelector('[data-toast="resumed"]')`)
	})
	at("state-ended", func(b *browser) {
		d, _ := onSample(b, "/ui/incidents/1")
		b.do(chromedp.SendKeys(chromedp.CSS("#note"), "checked the CI runner list"))
		if _, err := d.svc.RotateAdminToken(d.asOwner(b.t.Context()), admin.AdminTokenName{Name: "owner"}); err != nil {
			b.t.Fatal(err)
		}
		b.until("the notice", `document.querySelector('[data-notice="ended"]')`)
		b.press(kb.Tab)
	})
	at("state-too-soon", func(b *browser) {
		onSample(b, "/ui/keys/k1")
		b.run(`document.querySelector('.pane-head button').click()`)
		b.until("the toast", `document.querySelector('[data-toast="settle"]')`)
	})
	signInPage := func(name, path, wait string, prepare func(b *browser, d *live)) {
		at(name, func(b *browser) {
			d := serveDashboard(b.t)
			if prepare != nil {
				prepare(b, d)
				return
			}
			b.do(chromedp.Navigate(d.url+path), chromedp.WaitVisible(chromedp.CSS(wait)))
		})
	}
	signInPage("signin-paste", "/ui/login?next=/ui/keys/k1", "details", nil)
	signInPage("signin-wrong-token", "", "", func(b *browser, d *live) {
		b.do(chromedp.Navigate(d.url+"/ui/login"), chromedp.Click(chromedp.CSS("summary")),
			chromedp.SendKeys(chromedp.ID("token"), "wrong"), chromedp.Click(chromedp.CSS("details button[type=submit]")),
			chromedp.WaitVisible(chromedp.CSS("[role=alert]")))
	})
	signInPage("signin-link", "", "", func(b *browser, d *live) {
		ctx := admin.WithAdminTokenProof(d.asOwner(b.t.Context()), d.owner)
		link, err := d.svc.CreateDashboardLoginLink(ctx, admin.CreateDashboardLoginLinkRequest{})
		if err != nil {
			b.t.Fatal(err)
		}
		b.do(chromedp.Navigate(link.URL), chromedp.WaitVisible(chromedp.CSS("button[type=submit]")))
	})
	signInPage("signin-expired", "/ui/login/unknown", "h1", nil)
	signInPage("signin-other-host", "", "", func(b *browser, d *live) {
		b.do(chromedp.Navigate("http://"+d.addr+"/ui/"), chromedp.WaitVisible(chromedp.CSS("a")))
	})
	// The page that reloads a link from another site runs one script that moves
	// on at once, so it is shown with scripts off.
	signInPage("signin-reload", "", "", func(b *browser, d *live) {
		d.stop()
		d.wrap = func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				r.Header.Set("Sec-Fetch-Site", "cross-site")
				next.ServeHTTP(w, r)
			})
		}
		d.resume()
		if _, err := chromedp.Call(b.ctx, emulation.SetScriptExecutionDisabled, emulation.SetScriptExecutionDisabledParams{Value: true}); err != nil {
			b.t.Fatal(err)
		}
		b.do(chromedp.Navigate(d.url+"/ui/keys"), chromedp.WaitVisible(chromedp.CSS("h1")))
	})
}

// holding answers path only once released is closed.
func holding(path string, released <-chan struct{}) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == path {
				select {
				case <-released:
				case <-r.Context().Done():
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// endStreams cuts the live streams the way a lost connection does.
func endStreams(d *live) {
	ui := d.dashboard()
	ui.streams.mu.Lock()
	defer ui.streams.mu.Unlock()
	for _, open := range ui.streams.open {
		open.end()
	}
}
