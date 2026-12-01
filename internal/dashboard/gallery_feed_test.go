package dashboard

// The live feed, the audit log and the price notes: their parts in the
// gallery, and their states as pages.

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// aBusyFeed is a busy install with traffic of each kind the feed tells apart,
// all of it stored.
func aBusyFeed(d *live) {
	aBusyInstall(d)
	keys, err := d.svc.ListKeys(d.asOwner(d.t.Context()), admin.KeyQuery{})
	if err != nil {
		d.t.Fatal(err)
	}
	id := map[string]string{}
	for _, k := range keys.Keys {
		id[k.Name] = k.ID
	}
	canaries, err := d.svc.ListCanaries(d.asOwner(d.t.Context()))
	if err != nil {
		d.t.Fatal(err)
	}
	home := func(key string, ago time.Duration) store.EventRow {
		e := aRequest(key, ago)
		e.ClientIP, e.Country, e.ASN, e.ASOrg, e.Client = "203.0.113.24", "US", 16509, "Amazon.com, Inc.", "openai-python/1"
		return e
	}
	away := aRequest(id["web-chat-prod"], 3*time.Minute)
	away.ClientIP, away.Country, away.ASN, away.ASOrg, away.Client = "128.199.40.17", "SG", 14061, "DigitalOcean", "python-requests/2"
	awayRefused := away
	awayRefused.Time, awayRefused.Kind, awayRefused.Status, awayRefused.BlockedCode = time.Now().Add(-2*time.Minute), "blocked", 403, "address_not_allowed"
	capped := aRefusal(id["support-bot"], "spend_cap_reached", 100*time.Second)
	capped.Country, capped.ASN, capped.ASOrg, capped.Client = "US", 16509, "Amazon.com, Inc.", "openai-node/4"
	probe := aRefusal("", "invalid_key", 80*time.Second)
	probe.Status, probe.ClientIP, probe.Country, probe.ASN, probe.ASOrg, probe.Client, probe.Operation, probe.Model = 401, "192.0.2.44", "", 0, "", "none", "GET /v1/models", ""
	down := home(id["support-bot"], 60*time.Second)
	down.Status, down.BlockedCode = 502, "upstream_unavailable"
	used := aRefusal(canaries.Canaries[0].ID, "invalid_key", 40*time.Second)
	used.Status, used.ClientIP, used.Country, used.ASN, used.ASOrg, used.Client, used.Operation, used.Model = 401, "198.51.100.200", "NL", 64501, "Example Hosting", "curl/8", "GET /v1/models", ""
	long := home(id["batch-reports"], 20*time.Second)
	long.Operation, long.Model = "POST /v1/organization/projects/proj_0123456789abcdef/service_accounts", "claude-sonnet-with-a-very-long-model-name-20261130"
	d.record(home(id["web-chat-prod"], 9*time.Minute), home(id["support-bot"], 6*time.Minute), away, awayRefused, capped, probe, down, used, long, home(id["web-chat-prod"], 5*time.Second))
}

// aBusyLog is a busy install whose log also holds changes by others.
func aBusyLog(d *live) {
	aBusyInstall(d)
	ctx := admin.WithCaller(d.t.Context(), admin.Caller{Actor: "ci-bot", ClientIP: "192.0.2.77"})
	keys, err := d.svc.ListKeys(ctx, admin.KeyQuery{Name: "support-bot"})
	if err != nil {
		d.t.Fatal(err)
	}
	note := "answers the support inbox"
	if _, err := d.svc.UpdateKey(ctx, admin.KeyUpdate{ID: keys.Keys[0].ID, Note: &note}); err != nil {
		d.t.Fatal(err)
	}
	if _, err := d.svc.DisableKey(ctx, admin.ContainKeyRequest{ID: keys.Keys[0].ID}); err != nil {
		d.t.Fatal(err)
	}
}

// withUnpriced is a quiet install with models that have no price.
func withUnpriced(d *live) {
	d.upstream("openai")
	web := d.key("web-chat-prod", "openai", safePolicy).Key.ID
	batch := d.key("batch-reports", "openai", safePolicy).Key.ID
	d.record(unpricedRequest(web, "gpt-6-preview", 3*time.Hour), unpricedRequest(batch, "gpt-6-preview", 2*time.Hour),
		unpricedRequest(web, "ft:gpt-5.4:acme::a1b2c3d4", time.Minute), unpricedRequest(batch, "", 26*time.Hour))
}

func init() {
	page := func(path string, seed func(d *live)) func(*browser) {
		return func(b *browser) { aPage(b, path, seed) }
	}
	at("feed", page("/ui/feed", aBusyFeed))
	at("feed-addresses", page("/ui/feed", func(d *live) {
		aBusyFeed(d)
		on := true
		if _, err := d.svc.UpdateSettings(d.asOwner(d.t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			d.t.Fatal(err)
		}
	}))
	at("feed-addresses-hidden-open", func(b *browser) {
		aPage(b, "/ui/feed", aBusyFeed)
		b.settled()
		b.click(`.hidden-addresses summary`)
	})
	at("feed-narrowed", page("/ui/feed/outcome/refused", aBusyFeed))
	at("feed-empty", page("/ui/feed", func(d *live) { d.upstream("openai") }))
	at("feed-nothing-matches", page("/ui/feed/outcome/refused", func(d *live) { d.upstream("openai") }))
	// following opens the feed of one key and has requests happen on it.
	following := func(b *browser) (*live, string) {
		d := aPage(b, "/ui/feed", aBusyFeed)
		keys, err := d.svc.ListKeys(d.asOwner(b.t.Context()), admin.KeyQuery{Name: "support-bot"})
		if err != nil {
			b.t.Fatal(err)
		}
		return d, keys.Keys[0].ID
	}
	at("feed-paused", func(b *browser) {
		d, key := following(b)
		b.settled()
		b.click(`[data-stream-pause]`)
		b.pointAt(1, 1)
		for i := range 12 {
			d.emit(key, "gpt-5.4-"+strconv.Itoa(i))
		}
		b.until("the count", `document.querySelector('[data-stream-held]').textContent.includes('12 new')`)
	})
	at("feed-new-held", func(b *browser) {
		d, key := following(b)
		b.run(`document.querySelector('[data-stream-rows] a').focus()`)
		for i := range 3 {
			d.emit(key, "gpt-5.4-"+strconv.Itoa(i))
		}
		b.until("the button", `(`+entryPill+`) === '3 new'`)
	})
	at("feed-missed", func(b *browser) {
		d := serveInstall(b.t, func(o *admin.Options) { o.StreamBuffer = 1 })
		d.upstream("openai")
		key := d.key("web-chat-prod", "openai", safePolicy).Key.ID
		lock := slowly(d)
		b.signIn(d)
		b.open(d, "/ui/feed")
		lock.Lock()
		for i := range 300 {
			d.emit(key, "gpt-5.4-"+strconv.Itoa(i))
		}
		d.handedOn()
		lock.Unlock()
		b.until("the count", `document.querySelector('[data-stream-missed]').textContent.includes('missed')`)
	})
	at("feed-full", func(b *browser) {
		d := serveInstall(b.t, func(o *admin.Options) { o.StreamBuffer = 1000 })
		d.upstream("openai")
		key := d.key("web-chat-prod", "openai", safePolicy).Key.ID
		b.signIn(d)
		b.open(d, "/ui/feed")
		for i := range keptEntries + 20 {
			d.emit(key, "gpt-5.4-"+strconv.Itoa(i))
		}
		b.until("the oldest to go", `document.querySelector('[data-stream-state]').textContent.includes('newest 500')`)
	})
	at("feed-not-live", func(b *browser) {
		d := aPage(b, "/ui/feed", aBusyFeed)
		d.stop()
		b.until("the notice", `document.querySelector('[data-notice="unreachable"]')`)
		b.until("the page to say so", `document.querySelector('[data-stream-state]').textContent.includes('Not live')`)
	})

	at("audit", page("/ui/audit", aBusyLog))
	at("audit-open", func(b *browser) {
		aPage(b, "/ui/audit", aBusyLog)
		b.run(`[...document.querySelectorAll('.changes')].slice(0, 3).forEach((d) => { d.open = true })`)
	})
	at("audit-narrowed", page("/ui/audit/actor/ci-bot", aBusyLog))
	at("audit-nothing-matches", page("/ui/audit/actor/nobody", aBusyLog))
	at("audit-older", page("/ui/audit/before/8", aBusyLog))
	at("audit-new-held", func(b *browser) {
		d := aPage(b, "/ui/audit", aBusyLog)
		b.run(`document.querySelector('[data-stream-rows] summary').focus()`)
		d.aChange("deploy")
		b.until("the button", `(`+entryPill+`) === '1 new'`)
	})

	at("attention-models-without-a-price", page("/ui/", withUnpriced))
	at("attention-old-price-data", func(b *browser) {
		d := serveDashboard(b.t)
		d.priceAge = 73 * 24 * time.Hour
		d.upstream("openai")
		d.called(d.key("web-chat-prod", "openai", safePolicy).Key.ID, "openai-python/1", time.Minute)
		b.signIn(d)
		b.open(d, "/ui/")
	})
	at("prices", page("/ui/prices", withUnpriced))
	at("prices-none", page("/ui/prices", func(d *live) { d.upstream("openai") }))

	now := time.Now()
	event := func(kind, key, name, code string, status int) admin.Event {
		return admin.Event{Time: now.Add(-time.Minute), Kind: kind, KeyID: key, KeyName: name, UnidentifiedKey: key == "", Country: "SG", ASN: 14061, ASNLabel: "DigitalOcean",
			ClientAddressWithheld: true, Client: "python-requests/2", Operation: "POST /v1/chat/completions", Model: "gpt-5.4", Status: status, RefusalCode: code}
	}
	feedLines := []eventLine{
		{"g-canary", event("refused", "k7Qm2xPa", "canary-dotenv", "invalid_key", 401), &mark{"critical", "Used a canary key: incident 13", "/ui/incidents/13"}},
		{"g-like", event("forwarded", "k7Qm2xPa", "ci-deploy", "", 200), &mark{"critical", "Like incident 12: new country, new network operator, new client", "/ui/incidents/12"}},
		{"g-refused", event("refused", "k7Qm2xPa", "ci-deploy", "address_not_allowed", 403), &mark{"warn", "Refused: the key may not be used from this address", "/ui/keys/k7Qm2xPa"}},
		{"g-none", event("refused", "", "", "invalid_key", 401), &mark{tone: "warn", why: "No key kman knows: not a valid kman key"}},
		{"g-failed", event("forwarded", "k7Qm2xPa", "ci-deploy", "upstream_unavailable", 502), nil},
		{"g-hostile", admin.Event{Time: now, Kind: "forwarded", KeyID: "k7Qm2xPa", KeyName: hostile, Client: hostile, ASN: 1, ASNLabel: hostile, ClientAddress: hostile, Operation: hostile, Model: hostile, Status: 200}, nil},
	}
	exhibitOf("Feed table",
		part("rows: each mark, a failure and hostile text", entryTable(feedPage{lines: feedLines}.table())),
		part("empty", entryTable(feedPage{}.table())),
	)
	exhibitOf("Feed notices",
		part("requests missed", feedMissed(12, galleryOrigin)),
		part("addresses hidden", addressesHidden()),
	)
	exhibitOf("Feed filters", part("narrowed", feedFilters(feedPage{filter: feedFilter{"k7Qm2xPa", admin.EventRefused}, keys: []keyOption{{"k7Qm2xPa", "ci-deploy (k7Qm2xPa)"}}})))
	entry := admin.AuditEntry{ID: 41, Time: now.Add(-time.Minute), Actor: "owner", Action: "key.update", TargetKind: "key", TargetID: "k7Qm2xPa", IncidentID: 12, ClientIP: "127.0.0.1",
		Before: json.RawMessage(`{"note":"","name":"ci-deploy"}`), After: json.RawMessage(`{"note":"the deploy pipeline","name":"ci-deploy"}`)}
	audit := auditPage{filter: auditFilter{actor: "owner"}, more: true, names: admin.AuditNames{Actors: []string{"owner", "system:detect"}, Actions: []string{"key.update"}},
		lines: []auditLine{
			{entry, auditTarget{kind: "key", name: "ci-deploy", id: "k7Qm2xPa", path: "/ui/keys/k7Qm2xPa"}},
			{admin.AuditEntry{ID: 40, Time: now.Add(-time.Hour), Actor: "system:detect", Action: "incident.open", TargetKind: "incident", TargetID: "12", IncidentID: 12}, auditTarget{name: "incident 12", path: "/ui/incidents/12"}},
			{admin.AuditEntry{ID: 39, Time: now.Add(-2 * time.Hour), Actor: hostile, Action: hostile, TargetKind: "setting", TargetID: hostile, After: json.RawMessage(`"<b>x</b>"`)}, auditTarget{kind: "setting", name: hostile}},
		}}
	exhibitOf("Audit table", part("rows: a change, kman’s own and hostile text", entryTable(audit.table())))
	exhibitOf("Audit filters", part("narrowed", auditFilters(audit)))
	exhibitOf("Models without a price",
		part("two, one of them with a name kman does not keep", pricesBody([]unpricedModel{
			{model: "gpt-6-preview", upstream: "openai", refused: 12, keys: []keyOption{{"k7Qm2xPa", "ci-deploy"}}, last: now.Add(-time.Minute)},
			{upstream: "openai", refused: 1, keys: []keyOption{{"k7Qm2xPa", "ci-deploy"}}, last: now.Add(-time.Hour)},
		})),
		part("none", pricesBody(nil)),
		part("price data grown old", stalePrices(staleTitle(admin.PriceDataStatus{AgeDays: 73, Stale: true}))),
	)
}

func TestTheGalleryShowsTheFeedAuditAndPriceParts(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{`class="mark tone-critical"`, `class="mark tone-warn"`, "No request yet", "12 requests missed", "hidden-addresses", "entries-feed",
		"entries-audit", `class="changes"`, `class="section unpriced"`, "Price data is 73 days old", "Every model your keys have asked for has a price"} {
		if !strings.Contains(page, mark) {
			t.Errorf("no %q in the gallery", mark)
		}
	}
}
