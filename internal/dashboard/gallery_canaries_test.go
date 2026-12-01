package dashboard

// Canaries and known sources: their parts in the gallery, and their states as
// pages, which the accessibility test reads and the screenshots show.

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// traps is an install with a canary in every state and known sources of every
// kind.
type traps struct {
	armed, fired, revoked string
	incident              int64
	source                int64
}

func someTraps(d *live) (made traps) {
	d.upstream("openai")
	web := d.key("web-chat-prod", "openai", safePolicy).Key.ID
	canary := func(name, planted string, ignore ...string) string {
		c, err := d.svc.CreateCanary(d.asOwner(d.t.Context()), admin.CreateCanaryRequest{Name: name, Planted: planted, Ignore: ignore, Tags: []string{"team:web"}})
		if err != nil {
			d.t.Fatal(err)
		}
		return c.Canary.ID
	}
	made.armed = canary("wiki-runbook", "the wiki page “Deploying the chat app”", "192.0.2.0/24")
	made.fired = canary("deploy-dotenv", "the deploy repository’s .env file")
	made.incident = d.useCanary(made.fired, store.Evidence{Country: "NL", ASN: 14061, ASOrg: "DigitalOcean, LLC", Client: "python-requests/2"}).ID
	made.revoked = canary("old-ci", "the old CI system’s secrets")
	if _, err := d.svc.RevokeKey(d.asOwner(d.t.Context()), containRequest(made.revoked)); err != nil {
		d.t.Fatal(err)
	}
	made.source = d.known("cidr", "203.0.113.0/24", "CI runners", "").ID
	d.known("country", "DE", "Berlin office", "")
	d.known("asn", "AS3320", "Home provider", web)
	d.known("client", "openai-python/1", "Our chat app", web)
	return made
}

func init() {
	// among opens a page of an install with traps.
	among := func(b *browser, path func(traps) string) (*live, traps) {
		d := serveDashboard(b.t)
		made := someTraps(d)
		b.signIn(d)
		b.open(d, path(made))
		return d, made
	}
	here := func(path string) func(b *browser) {
		return func(b *browser) { among(b, func(traps) string { return path }) }
	}
	// confirmed confirms what is open and waits for what follows.
	confirmed := func(b *browser, until string) {
		b.settled()
		b.click(submitButton)
		b.until("what follows", until)
	}
	toast := `!!document.querySelector('#toasts .toast')`

	at("canaries", here(canariesPath))
	at("canaries-empty", func(b *browser) { aPage(b, canariesPath, func(*live) {}) })
	at("canary-armed", func(b *browser) { among(b, func(m traps) string { return keyPath(m.armed) }) })
	at("canary-fired", func(b *browser) { among(b, func(m traps) string { return keyPath(m.fired) }) })
	at("canary-fired-resolved", func(b *browser) {
		d := serveDashboard(b.t)
		made := someTraps(d)
		d.resolve(made.incident, "confirmed")
		b.signIn(d)
		b.open(d, keyPath(made.fired))
	})
	at("canary-revoked", func(b *browser) { among(b, func(m traps) string { return keyPath(m.revoked) }) })
	at("canary-confirm-reset", func(b *browser) { among(b, func(m traps) string { return keyPath(m.fired) + "/reset" }) })
	at("canary-confirm-revoke", func(b *browser) { among(b, func(m traps) string { return keyPath(m.fired) + "/revoke" }) })
	at("canary-armed-again", func(b *browser) {
		among(b, func(m traps) string { return keyPath(m.fired) + "/reset" })
		confirmed(b, toast)
	})
	at("canary-incident-resolved", func(b *browser) {
		d := serveDashboard(b.t)
		made := someTraps(d)
		d.resolve(made.incident, "confirmed")
		b.signIn(d)
		b.open(d, incidentPath(made.incident))
	})

	// filling opens the form of a new canary and types into it.
	filling := func(b *browser, typed url.Values) {
		aPage(b, newCanaryPath, func(d *live) { d.canary("taken", "a wiki page") })
		b.settled()
		if typed.Has("var") || typed.Has("ignore") {
			b.click(`.more-options > summary`)
		}
		for name := range typed {
			b.do(chromedp.SendKeys(chromedp.CSS(`.key-form [name="`+name+`"]`), typed.Get(name)))
		}
	}
	review := func(b *browser, typed url.Values) {
		filling(b, typed)
		b.click(`.key-form button[type="submit"]`)
	}
	good := url.Values{"planted": {"the deploy repository’s .env file"}, "name": {"deploy-dotenv"}}
	at("canary-new", here(newCanaryPath))
	at("canary-new-options", func(b *browser) {
		among(b, func(traps) string { return newCanaryPath })
		b.settled()
		b.click(`.more-options > summary`)
	})
	at("canary-new-invalid", func(b *browser) {
		review(b, url.Values{"name": {"taken"}, "ignore": {"10.0.0.0/8"}})
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	at("canary-new-review", func(b *browser) {
		review(b, good)
		b.until("the review", `document.querySelector('.pane-body [data-confirm]')`)
	})
	at("canary-new-secret", func(b *browser) {
		review(b, good)
		b.confirming()
		confirmed(b, secretShown)
	})
	at("canary-new-secret-mcp", func(b *browser) {
		filling(b, good)
		b.run(`document.querySelector('#canary-format').value = 'mcp'`)
		b.click(`.key-form button[type="submit"]`)
		b.confirming()
		confirmed(b, secretShown)
	})
	at("canary-new-refused", func(b *browser) {
		d := aPage(b, newCanaryPath, func(*live) {})
		b.settled()
		b.do(chromedp.SendKeys(chromedp.CSS(`.key-form [name="planted"]`), "a wiki page"), chromedp.SendKeys(chromedp.CSS(`.key-form [name="name"]`), "wiki"))
		b.click(`.key-form button[type="submit"]`)
		b.confirming()
		d.canary("wiki", "taken meanwhile") // elsewhere, as the operator confirms
		confirmed(b, `document.querySelector('.refusal')`)
	})

	removing := func(m traps) string { return sourcePath(m.source) }
	at("known-sources", here(sourcesPath))
	at("known-sources-empty", func(b *browser) { aPage(b, sourcesPath, func(*live) {}) })
	at("known-source-confirm-remove", func(b *browser) { among(b, removing) })
	at("known-source-removed", func(b *browser) {
		among(b, removing)
		confirmed(b, toast)
	})
	at("known-source-remove-refused", func(b *browser) {
		d, made := among(b, removing)
		b.settled()
		if _, err := d.svc.RemoveKnownSource(d.asOwner(b.t.Context()), admin.KnownSourceRef{ID: made.source}); err != nil {
			b.t.Fatal(err)
		}
		confirmed(b, `document.querySelector('.refusal')`)
	})
	at("known-source-missing", here(sourcePath(999)))
	typing := func(b *browser, kind, value, label string) {
		among(b, func(traps) string { return newSourcePath })
		b.settled()
		b.run(`document.querySelector('#source-kind').value = ` + quoteJS(kind))
		for selector, text := range map[string]string{`#source-value`: value, `#source-label`: label} {
			if text != "" {
				b.do(chromedp.SendKeys(chromedp.CSS(selector), text))
			}
		}
		b.click(`.key-form button[type="submit"]`)
	}
	at("known-source-new", here(newSourcePath))
	at("known-source-new-invalid", func(b *browser) {
		typing(b, "cidr", "10.0.0.0/8", "")
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	at("known-source-new-review", func(b *browser) {
		typing(b, "cidr", "198.51.100.0/24", "Office VPN")
		b.until("the review", `document.querySelector('.pane-body [data-confirm]')`)
	})
	at("known-source-added", func(b *browser) {
		typing(b, "country", "FR", "Paris office")
		b.confirming()
		confirmed(b, toast)
	})

	now := time.Now()
	used := now.Add(-time.Minute)
	made := func(state string, change func(c *admin.Canary)) *keyPage {
		c := admin.Canary{ID: "g9Canary", Name: "gallery-decoy", State: state, Planted: "the wiki page “Deploying”", CreatedAt: now.Add(-24 * time.Hour), ArmedAt: now.Add(-24 * time.Hour)}
		if state != admin.CanaryArmed {
			c.Fires, c.FiredAt, c.LastFiredAt = 3, &used, &used
			c.LastUse = &admin.CanaryOrigin{Country: "NL", ASN: 14061, ASOrg: "DigitalOcean, LLC", Client: "curl/8", AddressWithheld: true}
		}
		if change != nil {
			change(&c)
		}
		return &keyPage{now: now, key: admin.Key{ID: c.ID, Name: c.Name, Kind: canaryKind, Status: admin.KeyActive}, canary: &c}
	}
	exhibitOf("Canaries",
		part("listed in each state", canaryList(admin.CanaryList{Canaries: []admin.Canary{*made("fired", nil).canary, *made("armed", func(c *admin.Canary) { c.ID, c.Name = "g10", "gallery-quiet" }).canary}})),
		part("an armed one", canaryStanding(made("armed", nil))),
		part("a fired one", canaryStanding(made("fired", nil))),
		part("a revoked one", canaryStanding(made("revoked", nil))),
		part("what it recorded", canaryFacts(made("fired", func(c *admin.Canary) { c.ID = "g11" }))),
		part("where to plant it", plantingAdvice(canaryFormats[0])),
	)
	exhibitOf("Canary forms",
		part("the form, with fields to correct", canaryFormBody(&canaryForm{typed: newCanary{planted: "", baseURL: "http://127.0.0.1:8080/v1"},
			problems: map[string]string{"planted": "Say where the canary is planted: an alert names the place."}})),
	)
	exhibitOf("Known sources",
		part("listed", knownList([]knownSource{{ID: 901, Kind: "country", Value: "DE", Label: "Gallery office", CreatedBy: "owner", CreatedAt: now},
			{ID: 902, Kind: "client", Value: "curl/8", Label: "Gallery check", Scope: "g2", KeyName: "gallery-api", CreatedBy: "owner", CreatedAt: now}})),
	)
	exhibitOf("Under Keys", part("the links of the list", keysMore()), part("what the pane says with no key selected", keysTraps(fleet{canaries: []admin.Canary{{State: "fired"}}, known: 2})))
}

func TestTheGalleryShowsTheCanaryAndKnownSourceParts(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{`class="canary-list"`, "Armed: its next use", "Somebody read the place", "Revoked: it raises nothing", `class="planting"`,
		`class="source-list"`, `class="keys-more"`, `class="traps"`, `name="planted"`} {
		if !strings.Contains(page, mark) {
			t.Errorf("no %q in the gallery", mark)
		}
	}
}
