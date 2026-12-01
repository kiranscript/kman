package dashboard

// The hostile-data harness (THREAT-MODEL.md, "Script injection from data an
// attacker chooses"). Every field someone else can choose is written straight
// into the store with payloads, past the checks of the admin commands, and every
// page that shows one is opened in a browser: no script runs, the content
// security policy refuses nothing, the page asks for nothing the test did not,
// the text reads as it was written, and the layout holds.
//
// A page's ticket appends its pages to hostilePages from an init function in a
// hostile_<section>_test.go of its own, naming the fields each shows. All the
// fields are seeded already: a page that needs more of the install than they
// hold adds it in its reach.

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// A hostileField is a value someone else can choose.
type hostileField string

const (
	hostileKeyName    hostileField = "key-name"
	hostileKeyNote    hostileField = "key-note"
	hostileKeyTag     hostileField = "key-tag"
	hostileUpstream   hostileField = "upstream-name"
	hostileCredential hostileField = "credential-name"
	hostileCanaryName hostileField = "canary-name"
	hostilePlanted    hostileField = "planted"
	// What a request carries, as events keep it.
	hostileClient hostileField = "client"
	hostileMethod hostileField = "method"
	hostilePath   hostileField = "path"
	hostileModel  hostileField = "model"
	hostileASOrg  hostileField = "as-org"
	// The code of a refusal, which is kman's own and shown as hostile all the same.
	hostileCode hostileField = "refusal-code"
	// What a detection saw, and the names of rules.
	hostileCountry    hostileField = "country"
	hostileAddress    hostileField = "address"
	hostileNetwork    hostileField = "network"
	hostileUsual      hostileField = "usual-networks"
	hostileObserved   hostileField = "observed"
	hostileBaseline   hostileField = "baseline"
	hostileDetail     hostileField = "detail"
	hostileRule       hostileField = "rule"
	hostileSourceName hostileField = "known-source-label"
	hostileSource     hostileField = "known-source-value"
	// The audit log's.
	hostileActor  hostileField = "actor"
	hostileAction hostileField = "action"
	hostileBefore hostileField = "audit-before"
	hostileAfter  hostileField = "audit-after"
)

// payload is the field's text: markup that would run or ask for something if it
// were taken as markup, template and script syntax, characters that reorder or
// hide, and a word too long for any column. Each field's names itself, so that
// one shown in another's place is not mistaken for it.
func payload(f hostileField) string {
	name := string(f)
	return "<script>window.pwned='" + name + "'</script>" +
		`"><img src=/ui/pwned/` + name + ` onerror="window.pwned=1">` +
		`</bdi></code></div><a href="javascript:window.pwned=1">j</a>` +
		`<div hx-get="/ui/pwned/` + name + `" hx-trigger="load" hx-on::load="window.pwned=1">h</div>` +
		" {{.Secret}} ${7*7} <% x %> " +
		"\u202eevil\u202c\u200b\r\n" +
		"שלום עולם " + strings.Repeat("W", 120) + " " + name
}

// A hostileInstall is an install holding the payloads.
type hostileInstall struct {
	d *live
	// The keys, and their incidents: a standard key's is open, a canary's too.
	key, canary              string
	incident, canaryIncident int64
}

func seedHostile(t *testing.T, d *live) hostileInstall {
	t.Helper()
	d.upstream("openai")
	key := d.key("web", "openai", `{}`).Key.ID
	d.key("worker", "openai", safePolicy)
	canary := d.canary("decoy", "a wiki page").Canary.ID
	ctx := d.asOwner(t.Context())
	on := true
	if _, err := d.svc.UpdateSettings(ctx, admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	h := hostileInstall{d: d, key: key, canary: canary}
	evidence := store.Evidence{
		Address: payload(hostileAddress), Network: payload(hostileNetwork), Usual: payload(hostileUsual), Country: payload(hostileCountry),
		ASN: 64500, ASOrg: payload(hostileASOrg), Client: payload(hostileClient), Observed: payload(hostileObserved),
		Baseline: payload(hostileBaseline), Detail: payload(hostileDetail),
	}
	now := time.Now()
	if err := d.db.Do(t.Context(), func(tx *store.Tx) error {
		upstreams, err := tx.Upstreams()
		if err != nil {
			return err
		}
		upstreams[0].Name = payload(hostileUpstream)
		if _, err := tx.UpdateUpstream(upstreams[0]); err != nil {
			return err
		}
		credentials, err := tx.Credentials()
		if err != nil {
			return err
		}
		credentials[0].Name = payload(hostileCredential)
		if _, err := tx.UpdateCredential(credentials[0]); err != nil {
			return err
		}
		k, err := tx.Key(key)
		if err != nil {
			return err
		}
		tags, err := json.Marshal([]string{payload(hostileKeyTag)})
		if err != nil {
			return err
		}
		k.Name, k.Note, k.TagsJSON = payload(hostileKeyName), payload(hostileKeyNote), string(tags)
		if _, err := tx.UpdateKey(k); err != nil {
			return err
		}
		c, err := tx.Key(canary)
		if err != nil {
			return err
		}
		c.Name = payload(hostileCanaryName)
		if _, err := tx.UpdateKey(c); err != nil {
			return err
		}
		if _, err := tx.UpdateCanary(canary, payload(hostilePlanted), "[]"); err != nil {
			return err
		}
		if err := tx.AddEvents([]store.EventRow{
			{Time: now.Add(-time.Minute), Kind: "request", KeyID: key, ClientIP: "198.51.100.9", Country: "FR", ASN: 64500, ASOrg: payload(hostileASOrg),
				Client: payload(hostileClient), Operation: payload(hostileMethod) + " " + payload(hostilePath), Model: payload(hostileModel), Status: 200},
			{Time: now.Add(-time.Second), Kind: "blocked", Client: payload(hostileClient), Operation: payload(hostileMethod) + " " + payload(hostilePath),
				Model: payload(hostileModel), Status: 401, BlockedCode: "invalid_key"},
		}); err != nil {
			return err
		}
		if _, err := tx.CreateKnownSource(store.KnownSource{Kind: store.SourceClient, Value: payload(hostileSource), Label: payload(hostileSourceName),
			CreatedBy: payload(hostileActor), CreatedAt: now}); err != nil {
			return err
		}
		incident := func(keyID string, rules []string, severity store.Severity) (int64, error) {
			raw, err := json.Marshal(rules)
			if err != nil {
				return 0, err
			}
			i, err := tx.CreateIncident(store.Incident{KeyID: keyID, Severity: severity, RulesJSON: string(raw), Detections: int64(len(rules)),
				OpenedAt: now.Add(-time.Hour), LastFiredAt: now.Add(-time.Minute)})
			if err != nil {
				return 0, err
			}
			i.State, i.AcknowledgedAt, i.AcknowledgedBy = store.IncidentAcknowledged, now, payload(hostileActor)
			if _, err := tx.UpdateIncident(i); err != nil {
				return 0, err
			}
			said, err := json.Marshal(evidence)
			if err != nil {
				return 0, err
			}
			for _, rule := range rules {
				if _, err := tx.AddDetection(store.Detection{IncidentID: i.ID, KeyID: keyID, At: now.Add(-time.Minute), Rule: rule, Severity: severity, EvidenceJSON: string(said)}); err != nil {
					return 0, err
				}
			}
			return i.ID, nil
		}
		if h.incident, err = incident(key, []string{"new_country", "new_asn", "new_network", "new_client", payload(hostileRule)}, store.SeverityHigh); err != nil {
			return err
		}
		if h.canaryIncident, err = incident(canary, []string{"canary"}, store.SeverityCritical); err != nil {
			return err
		}
		text := func(f hostileField) string {
			raw, _ := json.Marshal(map[string]string{"name": payload(f), payload(f): "x"})
			return string(raw)
		}
		for _, id := range []int64{h.incident, h.canaryIncident} {
			if _, err := tx.AppendAudit(store.AuditEntry{TS: now, Actor: payload(hostileActor), Action: payload(hostileAction), TargetKind: "key", TargetID: key,
				IncidentID: id, BeforeJSON: text(hostileBefore), AfterJSON: text(hostileAfter), ClientIP: "127.0.0.1"}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return h
}

// A hostilePage is a page of the dashboard that shows what others chose.
type hostilePage struct {
	name string
	// path is the page's, and also those it moves to as reach works it.
	path func(h hostileInstall) string
	also func(h hostileInstall) []string
	// shows are the fields the page holds, each of which must read as written.
	shows []hostileField
	// reach, when set, works the page to show more of itself.
	reach func(b *browser, h hostileInstall)
}

var hostilePages []hostilePage

// injected finds what a payload taken as markup would have made.
const injected = `[...document.querySelectorAll('img, iframe, frame, object, embed, base, meta[http-equiv], [onerror], [onload], [onclick], a[href^="javascript:" i], ' +
  '[href*="pwned"], [src*="pwned"], [action*="pwned"], [hx-get*="pwned"], [hx-post*="pwned"], .untrusted *:not(.hidden-char), script:not([src^="/ui/static/"])')].map((e) => e.outerHTML.slice(0, 200))`

// overflows are the parts of the page wider than their room.
const overflows = `[document.documentElement, ...document.querySelectorAll('.rail, .list-scroll, .pane, .secret-dialog, .secrets')]
  .filter((e) => e.scrollWidth > (e === document.documentElement ? innerWidth : e.clientWidth) + 1)
  .map((e) => e.tagName + '.' + e.className + ' is ' + e.scrollWidth + ' wide in ' + e.clientWidth)`

func TestDashboardHostileDataRunsNoScript(t *testing.T) {
	for _, page := range hostilePages {
		t.Run(page.name, func(t *testing.T) {
			b := openBrowser(t)
			d := serveDashboard(t)
			h := seedHostile(t, d)
			b.signIn(d)
			asked := b.requests()
			path := page.path(h)
			b.open(d, path)
			if page.reach != nil {
				page.reach(b, h)
			}
			// Long enough for a live update to arrive, and for what a payload
			// started to show itself.
			b.wait(1500 * time.Millisecond)

			if got := eval[string](b, `String(window.pwned)`); got != "undefined" {
				t.Errorf("a script ran: %s", got)
			}
			if got := eval[[]string](b, injected); len(got) != 0 {
				t.Errorf("text became markup: %q", got)
			}
			text := eval[string](b, `document.body.textContent`)
			for _, f := range page.shows {
				if !strings.Contains(text, visible(payload(f))) {
					t.Errorf("the %s does not read as written", f)
				}
			}
			pages := []string{path}
			if page.also != nil {
				pages = append(pages, page.also(h)...)
			}
			for _, request := range asked() {
				_, url, _ := strings.Cut(request, " ")
				rest, own := strings.CutPrefix(url, d.url)
				rest, _, _ = strings.Cut(rest, "?")
				if !own || strings.Contains(url, "pwned") || !(slices.Contains(pages, rest) || strings.HasPrefix(rest, "/ui/static/") ||
					rest == streamPath || rest == alivePath || rest == sessionPath) {
					t.Errorf("the page asked for %.200s", request)
				}
			}
			for _, width := range []int64{1440, 1024, 768} {
				b.do(chromedp.EmulateViewport(width, 900))
				if got := eval[[]string](b, overflows); len(got) != 0 {
					t.Errorf("at %d px: %v", width, got)
				}
			}
		})
	}
}

// Every field is shown by some page of the harness, or is one whose page is
// still to come.
func TestHostileFieldsAreShownSomewhere(t *testing.T) {
	// A page's ticket takes its fields off this list as it adds its rows.
	pending := []hostileField{hostileSourceName, hostileSource}
	for _, f := range []hostileField{hostileKeyName, hostileKeyNote, hostileKeyTag, hostileUpstream, hostileCredential, hostileCanaryName, hostilePlanted,
		hostileClient, hostileMethod, hostilePath, hostileModel, hostileASOrg, hostileCountry, hostileAddress, hostileNetwork, hostileUsual, hostileObserved,
		hostileBaseline, hostileDetail, hostileRule, hostileSourceName, hostileSource, hostileActor, hostileAction, hostileBefore, hostileAfter, hostileCode} {
		shown := slices.ContainsFunc(hostilePages, func(p hostilePage) bool { return slices.Contains(p.shows, f) })
		if !shown && !slices.Contains(pending, f) {
			t.Errorf("no page of the harness shows the %s", f)
		}
	}
}
