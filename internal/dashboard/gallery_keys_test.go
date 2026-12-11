package dashboard

// The key pages: their parts in the gallery, and their states as pages, which
// the accessibility test reads and the screenshots show.

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// aKeyring is an install with a key of every kind.
func aKeyring(d *live) (ids map[string]string) {
	d.upstream("openai")
	d.upstream("github")
	ids = map[string]string{}
	add := func(name, upstream, policy string) string {
		k := d.key(name, upstream, policy)
		ids[name] = k.Key.ID
		return k.Key.ID
	}
	ctx := d.asOwner(d.t.Context())
	web := add("web-chat-prod", "openai", watchedPolicy)
	note, tags := "The chat app’s servers, owned by Sam", []string{"team:web", "prod"}
	if _, err := d.svc.UpdateKey(ctx, admin.KeyUpdate{ID: web, Note: &note, Tags: &tags}); err != nil {
		d.t.Fatal(err)
	}
	for _, s := range []admin.AddKnownSourceRequest{{Kind: "country", Value: "DE", Label: "Home country"}, {Kind: "client", Value: "openai-python/1", Label: "Our app", Key: web}} {
		if _, err := d.svc.AddKnownSource(ctx, s); err != nil {
			d.t.Fatal(err)
		}
	}
	d.events(
		store.EventRow{Time: time.Now().Add(-3 * 24 * time.Hour), Kind: "request", KeyID: web, ClientIP: "203.0.113.7", Country: "DE", ASN: 3320, ASOrg: "Deutsche Telekom AG", Client: "openai-python/1", Status: 200},
		store.EventRow{Time: time.Now().Add(-4 * time.Minute), Kind: "blocked", KeyID: web, ClientIP: "128.199.40.17", Country: "SG", ASN: 14061, ASOrg: "DigitalOcean, LLC", Client: "python-requests/2", Status: 403, BlockedCode: "address_not_allowed"},
	)
	earlier := d.fire(web, "new_network", store.SeverityLow, 48*time.Hour, newCountry("DE"))
	d.resolve(earlier.ID, "false-positive")
	if _, err := d.svc.RotateKey(ctx, admin.RotateKeyRequest{ID: web, GraceSeconds: 24 * 3600}); err != nil {
		d.t.Fatal(err)
	}
	d.fire(web, "new_country", store.SeverityHigh, 4*time.Minute, newCountry("SG"))
	d.spends(web, 8_620_000, 132_400_000)
	add("notebook-experiments", "openai", `{}`)
	support := add("support-bot", "openai", safePolicy)
	d.seen(support, "DE", "openai-node/6", 20*time.Minute)
	add("repo-bot", "github", `{"allowed_cidrs":["203.0.113.0/24"]}`)
	add("batch-reports", "openai", safePolicy)
	off := add("old-importer", "openai", safePolicy)
	if _, err := d.svc.DisableKey(ctx, containRequest(off)); err != nil {
		d.t.Fatal(err)
	}
	gone := add("mobile-beta", "openai", safePolicy)
	d.seen(gone, "FR", "okhttp/4", 26*24*time.Hour)
	if _, err := d.svc.RevokeKey(ctx, containRequest(gone)); err != nil {
		d.t.Fatal(err)
	}
	past := add("demo-day", "openai", safePolicy)
	d.expire(past, time.Now().Add(-3*time.Hour))
	ids["canary"] = d.canary("canary-dotenv", "the deploy repository’s .env file").Canary.ID
	d.useCanary(ids["canary"], store.Evidence{Country: "NL", Client: "curl/8"})
	return ids
}

func init() {
	// keyAt opens a page of a key's, by its name.
	keyAt := func(name, below string) func(b *browser) {
		return func(b *browser) {
			d := serveDashboard(b.t)
			ids := aKeyring(d)
			b.signIn(d)
			b.open(d, "/ui/keys/"+ids[name]+below)
		}
	}
	list := func(b *browser, path string) *live { return aPage(b, path, func(d *live) { aKeyring(d) }) }
	at("keys", func(b *browser) { list(b, "/ui/keys") })
	at("keys-empty", func(b *browser) { aPage(b, "/ui/keys", func(d *live) { d.upstream("openai") }) })
	at("keys-no-upstream", func(b *browser) { aPage(b, "/ui/keys", func(*live) {}) })
	at("keys-filtered", func(b *browser) {
		list(b, "/ui/keys")
		b.choose(`[data-filter-risk]`, "on")
		b.until("the count", `document.querySelector('[data-filter-count]').textContent.includes(' of ')`)
	})
	at("keys-filtered-none", func(b *browser) {
		list(b, "/ui/keys")
		b.do(chromedp.SendKeys(chromedp.CSS(`[data-filter-search]`), "zzz"))
		b.until("why", `document.querySelector('[data-filter-none]').getClientRects().length > 0`)
	})
	at("key", keyAt("web-chat-prod", ""))
	at("key-with-addresses", func(b *browser) {
		d := serveDashboard(b.t)
		ids := aKeyring(d)
		on := true
		if _, err := d.svc.UpdateSettings(d.asOwner(b.t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			b.t.Fatal(err)
		}
		b.signIn(d)
		b.open(d, "/ui/keys/"+ids["web-chat-prod"])
	})
	at("key-never-used", keyAt("notebook-experiments", ""))
	at("key-unmetered", keyAt("repo-bot", ""))
	at("key-disabled", keyAt("old-importer", ""))
	at("key-revoked", keyAt("mobile-beta", ""))
	at("key-expired", keyAt("demo-day", ""))
	at("key-canary", keyAt("canary", ""))
	at("key-missing", func(b *browser) { list(b, "/ui/keys/nokey123") })
	at("key-confirm-disable", keyAt("web-chat-prod", "/disable"))
	at("key-confirm-enable", keyAt("old-importer", "/enable"))
	at("key-confirm-rotate", keyAt("web-chat-prod", "/rotate"))
	at("key-confirm-revoke", keyAt("web-chat-prod", "/revoke"))
	at("key-disabled-just-now", func(b *browser) {
		keyAt("support-bot", "/disable")(b)
		b.settled()
		b.click(submitButton)
		b.until("the word", `document.querySelector('#toasts .toast')`)
	})
	at("key-rotated-secret", func(b *browser) {
		keyAt("web-chat-prod", "/rotate")(b)
		b.settled()
		b.click(submitButton)
		b.until("the secret", secretShown)
	})
	at("key-refused", func(b *browser) {
		d := serveDashboard(b.t)
		ids := aKeyring(d)
		b.signIn(d)
		b.open(d, "/ui/keys/"+ids["support-bot"]+"/disable")
		b.settled()
		// Revoked elsewhere as the operator confirms.
		if _, err := d.svc.RevokeKey(d.asOwner(b.t.Context()), containRequest(ids["support-bot"])); err != nil {
			b.t.Fatal(err)
		}
		// The page hears of it through a live update that redraws the key's
		// head, which now says it is revoked and pushes the confirmation below
		// it down. A click aimed before that lands on whatever moved under it,
		// so wait for the update, not for a time.
		b.until("the page to hear of the revocation", `document.querySelector('.key-head .callout')?.textContent.includes('Revoked')`)
		b.click(submitButton)
		b.until("why", `document.querySelector('.refusal')`)
	})

	// filling opens the form of a new key and types into it.
	filling := func(b *browser, typed url.Values) {
		list(b, newKeyPath)
		b.settled()
		for name := range typed {
			if name == "credential" {
				b.run(`const s = document.querySelector('#new-key-credential'); s.value = [...s.options].find((o) => o.textContent === ` + quoteJS(typed.Get(name)) + `).value`)
				continue
			}
			b.do(chromedp.SendKeys(chromedp.CSS(`.key-form [name="`+name+`"]`), typed.Get(name)))
		}
	}
	review := func(b *browser, typed url.Values) {
		filling(b, typed)
		b.click(`.key-form button[type="submit"]`)
	}
	full := url.Values{"name": {"billing-worker"}, "credential": {"openai"}, "note": {"The billing service"}, "tags": {"team:billing, prod"}}
	at("new-key", func(b *browser) { list(b, newKeyPath) })
	at("new-key-no-upstream", func(b *browser) { aPage(b, newKeyPath, func(*live) {}) })
	at("new-key-invalid", func(b *browser) {
		review(b, url.Values{"name": {"support-bot"}, "tags": {"Prod"}, "credential": {"openai"}})
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	at("new-key-review", func(b *browser) {
		review(b, full)
		b.until("the review", `document.querySelector('.pane-body [data-confirm]')`)
	})
	// The cap the form started with is left out where kman cannot price.
	at("new-key-review-unpriced-upstream", func(b *browser) {
		aPage(b, newKeyPath, func(d *live) { d.upstream("github"); d.upstream("openai") })
		b.settled()
		b.run(`const s = document.querySelector('#new-key-credential'); s.value = [...s.options].find((o) => o.textContent === 'github').value`)
		b.click(`.key-form button[type="submit"]`)
		b.until("the review", `document.querySelector('.pane-body [data-confirm]')`)
	})
	created := func(b *browser) {
		review(b, full)
		b.confirming()
		b.settled()
		b.click(submitButton)
		b.until("the secret", secretShown)
	}
	at("new-key-secret", created)
	at("new-key-created", func(b *browser) {
		created(b)
		b.click(`[data-secret-done]`)
		b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	})
	at("new-key-refused", func(b *browser) {
		d := aPage(b, newKeyPath, func(d *live) { d.upstream("openai") })
		b.settled()
		b.run(`document.querySelector('#new-key-ttl').value = '365d'`)
		b.click(`.key-form button[type="submit"]`)
		b.confirming()
		// The longest lifetime is lowered elsewhere as the operator confirms.
		week := int64(7 * 24 * 3600)
		if _, err := d.svc.UpdateSettings(d.asOwner(b.t.Context()), admin.SettingsUpdate{DefaultKeyTTLSeconds: &week, MaxKeyLifetimeSeconds: &week}); err != nil {
			b.t.Fatal(err)
		}
		b.settled()
		b.click(submitButton)
		b.until("why", `document.querySelector('.refusal')`)
	})

	made := func(change func(p *keyPage)) *keyPage {
		now := time.Now()
		p := &keyPage{now: now,
			key: admin.Key{ID: "g7Qm2xPa", Name: "gallery-api", Status: admin.KeyActive, Upstream: "openai", Credential: "openai-gallery", Note: "The gallery’s API", Tags: []string{"team:web"},
				Policy: []byte(`{}`), ExpiresAt: now.Add(3 * 24 * time.Hour), CreatedAt: now.Add(-40 * 24 * time.Hour),
				LastSeen: &admin.KeyLastSeen{At: now.Add(-2 * time.Minute), Country: "DE", Client: "curl/8"},
				Spend: &admin.KeySpend{Today: admin.SpendPeriod{CostMicro: 9_100_000, CapMicro: 10_000_000, UnmeteredRequests: 3},
					Month: admin.SpendPeriod{CostMicro: 40_000_000, ProjectedMicro: 180_000_000}, WarnPercents: []int{50, 80}}},
			upstream: admin.Upstream{ID: "u1", Profile: "openai", SDKEnv: "OPENAI_API_KEY", BaseURL: "http://127.0.0.1:8080/v1"},
			policy:   keyPolicy{DailyCapMicro: 10_000_000, MonthlyBudgetMicro: 200_000_000, unknown: true},
			places: admin.KeyPlaces{NetworksWithheld: true, Places: []admin.Place{
				{Kind: "country", Value: "DE", Requests: 4000, FirstSeen: now.Add(-30 * 24 * time.Hour), LastSeen: now.Add(-2 * time.Minute), Known: []admin.SourceMatch{{Label: "Office"}}},
				{Kind: "client", Other: true, Refused: 12, FirstSeen: now.Add(-time.Hour), LastSeen: now.Add(-time.Hour)},
			}},
			callers:   admin.KeyCallers{Total: 80, AddressesWithheld: true, Callers: []admin.KeyCaller{{Requests: 3, LastSeen: now}}},
			incidents: admin.IncidentList{More: true, Incidents: []admin.Incident{{ID: 41, State: "acknowledged", Severity: "medium", Rules: []string{"new_client"}, DetectionCount: 2, LastFiredAt: now}}},
			known:     []admin.KnownSource{{Kind: "asn", Value: "3320", Label: "Home provider"}},
			rotations: admin.KeyRotations{Total: 60, Rotations: []admin.KeyRotation{
				{At: now.Add(-time.Hour), Actor: "owner", GraceSeconds: 7 * 24 * 3600, IncidentID: 41, OldSecretUntil: now.Add(6 * 24 * time.Hour), OldSecretKeptUntil: now.Add(36 * 24 * time.Hour)},
				{At: now.Add(-90 * 24 * time.Hour), Actor: "owner", OldSecretUntil: now.Add(-90 * 24 * time.Hour), OldSecretKeptUntil: now.Add(-60 * 24 * time.Hour)},
			}}}
		p.risked, _ = admin.KeyRisks(p.key, p.metered(), now)
		if change != nil {
			change(p)
		}
		return p
	}
	exhibitOf("Key list rows and filters",
		part("filters", keyFilters()),
		part("rows", listPanel(listView{id: "gallery-keys", title: "Keys, as listed", rows: fleet{keys: []listedKey{
			{key: made(nil).key, risks: []admin.KeyRisk{{Reason: admin.RiskOpenToEveryAddress}, {Reason: admin.RiskNoSpendCap}}, incident: &admin.Incident{Severity: "critical"}},
			{key: admin.Key{ID: "g2", Name: "gallery-idle", Status: admin.KeyDisabled, Upstream: "openai"}},
		}}.rows(withClock(context.Background(), time.Now))}, "")),
	)
	exhibitOf("Key head",
		part("active", keyHead(made(nil))),
		part("at risk", keyRisks(made(nil))),
		part("risks could not be worked out", keyRisks(made(func(p *keyPage) { p.risked, p.riskErr = nil, errors.New("not shown") }))),
		part("disabled", keyHead(made(func(p *keyPage) { p.key.Status = admin.KeyDisabled }))),
		part("revoked", keyHead(made(func(p *keyPage) { p.key.Status = admin.KeyRevoked }))),
		part("expired", keyHead(made(func(p *keyPage) { p.key.Expired, p.key.ExpiresAt = true, p.now.Add(-time.Hour) }))),
		part("its open incident", keyIncidentCallout(made(nil))),
	)
	exhibitOf("Where a key is used",
		part("places and a known source", keyPlaces(made(nil))),
		part("waiting for the first request", keyPlaces(made(func(p *keyPage) { p.places = admin.KeyPlaces{} }))),
		part("callers, cut short", keyCallers(made(nil))),
		part("incidents", keyIncidents(made(nil))),
	)
	exhibitOf("Spend, policy and history",
		part("gauges, with a soft budget and a projection", keySpend(made(nil))),
		part("unmetered", keySpend(made(func(p *keyPage) { p.upstream.Profile = "generic" }))),
		part("policy", keyPolicySection(made(nil))),
		part("known sources", keyKnown(made(nil))),
		part("rotations", keyRotations(made(nil))),
		part("a canary", canaryFacts(made(func(p *keyPage) { p.canary = &admin.Canary{ID: "g9", Planted: "the wiki page “Deploying”"} }))),
	)
	typed := newKey{name: "gallery new", choice: "c1", typedTags: "Prod"}
	exhibitOf("New key",
		part("the form, with a field to correct", keyFormBody(&keyForm{flow: keyFlow{path: galleryOrigin, back: galleryOrigin}, typed: typed,
			choices:  []keyChoice{{upstream: admin.Upstream{Name: "openai"}, credential: admin.Credential{ID: "c1", Name: "openai-gallery"}}},
			problems: map[string]string{"name": "Use small letters, digits, dots, hyphens and underscores."}})),
		part("the lines for an app", appLinesBlock(appLines("ANTHROPIC_API_KEY", "http://127.0.0.1:8080", sampleSecret))),
		part("lines once the key cannot be shown, and a base URL to configure", appLinesBlock(appLines("GITHUB_TOKEN", "https://kman.example", ""))),
		part("an upstream that names no variable", appLinesBlock(appLines("", "https://kman.example", sampleSecret))),
	)
}

func TestTheGalleryShowsTheKeyPagesParts(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{"list-tools", "data-filter-none", "badge-risk", `class="key-about"`, "first-use", `class="known"`, `class="table callers"`,
		`class="incident-list"`, "gauge-projected", `class="settings"`, `class="table rotations"`, `class="field-error"`, `class="app-lines"`, `class="planted"`} {
		if !strings.Contains(page, mark) {
			t.Errorf("no %q in the gallery", mark)
		}
	}
}
