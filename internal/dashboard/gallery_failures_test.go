package dashboard

import "github.com/chromedp/chromedp"

// Every page when a read it makes fails: the designed error, with the next
// step, which the accessibility test reads and the screenshots show.

func init() {
	// failing opens path with the read name failing, over an install every page
	// has something in.
	failing := func(state, name string, path func(ids []string) string) {
		at(state, func(b *browser) {
			s := &unreadableState{called: map[string]bool{}}
			d := serveDashboard(b.t, func(ui *Server) { ui.auth = unreadable{ui.auth, s} })
			ids := unreadablePages(d)
			b.signIn(d)
			s.mu.Lock()
			s.fail = name
			s.mu.Unlock()
			// The page cannot keep up live updates over a read that fails: it says so.
			b.do(chromedp.Navigate(d.url + path(ids)))
			b.do(chromedp.WaitVisible(chromedp.CSS(`main .failure`)))
		})
	}
	// of picks the page of unreadablePages at an index.
	of := func(i int) func([]string) string { return func(ids []string) string { return ids[i] } }
	failing("failed-attention", "ListIncidents", of(0))
	failing("failed-incident", "GetIncident", of(1))
	failing("failed-prices", "ListPrices", of(2))
	failing("failed-keys", "ListKeys", of(3))
	failing("failed-key", "Places", of(4))
	failing("failed-edit-form", "GetKey", of(5))
	failing("failed-canary", "GetCanary", of(6))
	failing("failed-new-key", "ListUpstreams", of(7))
	failing("failed-canaries", "ListCanaries", of(8))
	failing("failed-known-sources", "ListKnownSources", of(10))
	failing("failed-upstreams", "ListUpstreams", of(12))
	failing("failed-upstream", "GetUpstream", of(13))
	failing("failed-connect-a-provider", "ListPresets", of(14))
	failing("failed-feed", "Events", of(15))
	failing("failed-audit", "Audit", of(16))
	failing("failed-alerts", "ListChannels", of(17))
}
