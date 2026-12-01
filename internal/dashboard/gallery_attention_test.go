package dashboard

// Needs attention and the incident pages: their parts in the gallery, and their
// states as pages, which the accessibility test reads and the screenshots show.

import (
	"net/url"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// aBusyInstall is an install with something in every group of Needs attention:
// incident 1 on web-chat-prod, incident 2 of a canary, keys at risk and a
// resolved incident.
func aBusyInstall(d *live) {
	d.upstream("openai")
	d.upstream("anthropic")
	web := d.key("web-chat-prod", "openai", safePolicy)
	note, tags := "The chat app’s servers, owned by Sam", []string{"team:web", "prod"}
	if _, err := d.svc.UpdateKey(d.asOwner(d.t.Context()), admin.KeyUpdate{ID: web.Key.ID, Note: &note, Tags: &tags}); err != nil {
		d.t.Fatal(err)
	}
	d.key("support-bot", "openai", safePolicy)
	d.called(web.Key.ID, "openai-python/1", 3*time.Hour)
	d.called(web.Key.ID, "python-requests/2", 4*time.Minute)
	d.spends(web.Key.ID, 4_120_000, 132_400_000)
	canary := d.canary("canary-dotenv", "the deploy repository’s .env file")
	d.fire(web.Key.ID, "new_country", store.SeverityHigh, 22*time.Minute, newCountry("SG"))
	d.fire(web.Key.ID, "new_client", store.SeverityMedium, 4*time.Minute, store.Evidence{Address: "128.199.40.17", Network: "128.199.40.0/24", Country: "SG", ASN: 14061, ASOrg: "DigitalOcean", Client: "python-requests/2",
		Observed: "new client python-requests/2", Baseline: "openai-python/1 (1840 requests)", Detail: "the request was refused (address_not_allowed)"})
	d.useCanary(canary.Canary.ID, store.Evidence{Country: "NL", ASN: 64501, ASOrg: "Example Hosting", Client: "curl/8", Detail: "Planted: the deploy repository’s .env file"})
	d.key("notebook-experiments", "openai", `{}`)
	near := d.key("batch-reports", "anthropic", safePolicy)
	d.spends(near.Key.ID, 8_700_000, 40_000_000)
	old := d.key("mobile-beta", "anthropic", safePolicy)
	gone := d.fire(old.Key.ID, "new_network", store.SeverityLow, 26*time.Hour, store.Evidence{Network: "203.0.113.0/24", Country: "DE", Client: "okhttp/4", Observed: "new network", Baseline: "2 usual networks"})
	d.resolve(gone.ID, "false_positive")
}

// aPage signs in over an install seed fills, and opens path.
func aPage(b *browser, path string, seed func(d *live)) *live {
	d := serveDashboard(b.t)
	seed(d)
	b.signIn(d)
	b.open(d, path)
	return d
}

func init() {
	busy := func(path string) func(b *browser) {
		return func(b *browser) { aPage(b, path, aBusyInstall) }
	}
	// making confirms an action of a page and waits for what it shows.
	making := func(path string, typed url.Values, until string) func(b *browser) {
		return func(b *browser) {
			aPage(b, path, aBusyInstall)
			b.settled()
			for name := range typed {
				b.do(chromedp.SendKeys(chromedp.CSS(`.pane-body [name="`+name+`"]`), typed.Get(name)))
			}
			b.click(submitButton)
			b.until(path, until)
		}
	}
	at("attention-new-install", func(b *browser) { aPage(b, "/ui/", func(*live) {}) })
	at("attention-all-clear", func(b *browser) {
		aPage(b, "/ui/", func(d *live) {
			d.upstream("openai")
			k := d.key("web-chat-prod", "openai", safePolicy)
			d.key("support-bot", "openai", safePolicy)
			d.called(k.Key.ID, "openai-python/1", 2*time.Minute)
		})
	})
	at("attention", busy("/ui/"))
	at("incident", busy("/ui/incidents/1"))
	at("incident-canary", busy("/ui/incidents/2"))
	at("incident-resolved", busy("/ui/incidents/3"))
	at("incident-confirm-acknowledge", busy("/ui/incidents/1/acknowledge"))
	at("incident-confirm-this-was-me", busy("/ui/incidents/1/this-was-me"))
	at("incident-confirm-disable", busy("/ui/incidents/1/disable"))
	at("incident-confirm-rotate", busy("/ui/incidents/1/rotate"))
	at("incident-confirm-revoke", busy("/ui/incidents/1/revoke"))
	at("incident-confirm-compromise", busy("/ui/incidents/1/compromise"))
	at("incident-confirm-resolve", busy("/ui/incidents/1/resolve"))
	at("incident-contained", making("/ui/incidents/1/disable", nil, `document.querySelector('#toasts .toast')`))
	at("incident-rotated-secret", making("/ui/incidents/1/rotate", nil, secretShown))
	at("incident-compromise-secrets", making("/ui/incidents/1/compromise",
		url.Values{"confirm_name": {"openai-prod"}, "secret": {"sk-replacement-0123456789abcdef"}}, secretShown))
	at("incident-after-rotating", func(b *browser) {
		making("/ui/incidents/1/rotate", nil, secretShown)(b)
		b.click(`[data-secret-done]`)
		b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	})
	at("incident-refused", func(b *browser) {
		d := aPage(b, "/ui/incidents/1/disable", aBusyInstall)
		b.settled()
		// Resolved elsewhere as the operator confirms: the update is held back from
		// the open confirmation, which has the focus.
		d.resolve(1, "confirmed")
		b.click(submitButton)
		b.until("why", `document.querySelector('.refusal')`)
	})
	at("incident-missing", busy("/ui/incidents/999"))

	exhibitOf("Attention list",
		part("headings, notes and rows", listPanel(listView{id: "gallery-attention", title: "Attention, in groups", note: "Most severe first", rows: []listRow{
			{ID: "g-incidents", block: groupHeading("Open incidents")},
			incidentListRow(admin.Incident{ID: 1, KeyName: "web-chat-prod", Rules: []string{"new_country"}, DetectionCount: 5, Severity: "high", State: "open", LastFiredAt: time.Now().Add(-4 * time.Minute)}),
			{ID: "g-risk", block: groupHeading("Keys at risk")},
			keyRiskRow("k1", "notebook-experiments", []string{"Open to any address", "No spend cap"}),
		}}, "/ui/incidents/1")),
		part("all clear", listPanel(listView{id: "gallery-clear", title: "Attention, all clear", rows: []listRow{
			{ID: "g-clear", block: allClear(attention{keys: 6, canaries: 1, lastRequest: &admin.Event{Time: time.Now().Add(-2 * time.Minute)}})},
		}}, "")),
	)
	exhibitOf("Refused change",
		part("why, and what to do", refusal(failure{title: "That was not done", happened: "incident 12 is already resolved (confirmed)", next: "This page shows how things stand now. Check it before you try again."})),
	)
}
