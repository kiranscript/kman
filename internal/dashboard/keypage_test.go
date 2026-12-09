package dashboard

import (
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

const watchedPolicy = `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["DE"],"allowed_models":["gpt-5.4*"],"rpm_limit":60,
"daily_cap_micro":10000000,"monthly_cap_micro":200000000,"monthly_budget_micro":150000000,"learning_period":"3d","detect":{"new_client":false}}`

// aWatchedKey is a key with a past: used from home and, lately, from somewhere
// new, which is an open incident; an earlier incident resolved; rotated once;
// and known sources.
func aWatchedKey(d *live) (key admin.CreatedKey) {
	d.upstream("openai")
	key = d.key("web-chat-prod", "openai", watchedPolicy)
	id := key.Key.ID
	ctx := d.asOwner(d.t.Context())
	note, tags := "The chat app’s servers", []string{"team:web", "prod"}
	if _, err := d.svc.UpdateKey(ctx, admin.KeyUpdate{ID: id, Note: &note, Tags: &tags}); err != nil {
		d.t.Fatal(err)
	}
	d.events(
		store.EventRow{Time: time.Now().Add(-3 * 24 * time.Hour), Kind: "request", KeyID: id, ClientIP: "203.0.113.7", Country: "DE", ASN: 3320, ASOrg: "Home Telecom", Client: "openai-python/1", Status: 200},
		store.EventRow{Time: time.Now().Add(-10 * time.Minute), Kind: "blocked", KeyID: id, ClientIP: "128.199.40.17", Country: "SG", ASN: 14061, ASOrg: "DigitalOcean", Client: "python-requests/2", Status: 403, BlockedCode: "address_not_allowed"},
	)
	for _, s := range []admin.AddKnownSourceRequest{
		{Kind: "country", Value: "DE", Label: "Home country"},
		{Kind: "client", Value: "openai-python/1", Label: "Our app", Key: id},
	} {
		if _, err := d.svc.AddKnownSource(ctx, s); err != nil {
			d.t.Fatal(err)
		}
	}
	old := d.fire(id, "new_network", store.SeverityLow, 48*time.Hour, newCountry("DE"))
	d.resolve(old.ID, "false-positive")
	if _, err := d.svc.RotateKey(ctx, admin.RotateKeyRequest{ID: id, GraceSeconds: 3600}); err != nil {
		d.t.Fatal(err)
	}
	d.fire(id, "new_country", store.SeverityHigh, 10*time.Minute, newCountry("SG"))
	d.spends(id, 4_120_000, 132_400_000)
	return key
}

var sectionStart = regexp.MustCompile(`<section class="section"[^>]*>\s*<h2[^>]*>`)

// sectionsOf are the titles of a pane's sections, in order, and what each reads.
func sectionsOf(pane string) (titles []string, read map[string]string) {
	read = map[string]string{}
	at := sectionStart.FindAllStringIndex(pane, -1)
	for i, m := range at {
		end := len(pane)
		if i+1 < len(at) {
			end = at[i+1][0]
		}
		title, _, _ := strings.Cut(pane[m[1]:end], "</h2>")
		titles = append(titles, readable(title))
		read[readable(title)] = readable(pane[m[0]:end])
	}
	return titles, read
}

func TestAKeysPageLeadsWithWhatMattersForWatchingIt(t *testing.T) {
	d := serveDashboard(t)
	k := aWatchedKey(d)
	id := k.Key.ID
	page := d.operator().get("/ui/keys/" + id)
	if page.status != 200 {
		t.Fatalf("the key's page: %d", page.status)
	}
	pane := paneOf(page.body)
	head, _, _ := strings.Cut(pane, "<section")
	checkReads(t, head, "web-chat-prod", "Active", id, "openai", "last seen 10 min ago from SG, AS14061 DigitalOcean, python-requests/2",
		"The chat app’s servers", "team:web", "prod", "Disable", "Rotate", "Revoke",
		"Open incident 2", "New country", "High", "Respond to this incident")
	if !strings.Contains(pane, `href="/ui/incidents/2"`) {
		t.Error("no way to the open incident")
	}
	for _, action := range []string{"disable", "rotate", "revoke"} {
		if !strings.Contains(pane, `href="/ui/keys/`+id+"/"+action+`"`) {
			t.Errorf("no way to %s the key", action)
		}
	}
	if strings.Contains(pane, "/enable") {
		t.Error("an active key is offered to be enabled")
	}

	titles, read := sectionsOf(pane)
	want := []string{"Where it is used", "Callers, last 7 days", "Incidents", "Spend and expiry", "Policy", "Known sources", "Rotation history"}
	if strings.Join(titles, "|") != strings.Join(want, "|") {
		t.Fatalf("sections %q, want %q", titles, want)
	}
	for title, words := range map[string][]string{
		"Where it is used": {"Countries", "SG", "DE", "Known: Home country", "Network operators", "AS14061 DigitalOcean", "Programs", "openai-python/1", "Known: Our app",
			"First seen", "Last seen", "Forwarded", "Refused", "3 days ago", "10 min ago",
			"Networks are hidden", "kman settings set expose_client_addresses true"},
		"Callers, last 7 days": {"python-requests/2", "SG", "AS14061 DigitalOcean", "openai-python/1", "Known: Home country", "Known: Our app"},
		"Incidents":            {"Incident 2", "High", "New country", "Open", "Incident 1", "New network", "Resolved: false positive"},
		"Spend and expiry": {"Today", "$4.12", "of $10.00", "This month", "$132.40", "of $200.00", "Soft budget $150.00", "warns at 50%, 80% and 100% of it",
			"Expires", "in 89 days", "Locked to 203.0.113.0/24 and the country DE"},
		"Policy": {"Used from", "203.0.113.0/24", "DE", "Models", "gpt-5.4*", "Requests a minute", "60", "Spend caps", "$10.00 a day", "$200.00 a month",
			"Soft budgets", "$150.00 a month", "Learning period", "3d", "Rules turned off", "new client", "openai · credential openai-prod"},
		"Known sources":    {"Home country", "country DE", "Every key", "Our app", "program openai-python/1", "This key", "never silences a canary"},
		"Rotation history": {"owner", "1 hour", "just now", "key id never changes"},
	} {
		for _, w := range words {
			if !strings.Contains(read[title], w) {
				t.Errorf("%q lacks %q: %s", title, w, read[title])
			}
		}
	}
	for _, hidden := range []string{"128.199.40.17", "203.0.113.7<", "128.199.40.0/24"} {
		if strings.Contains(pane, hidden) {
			t.Errorf("the page shows %q while client addresses are off", hidden)
		}
	}

	on := true
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	pane = paneOf(d.operator().get("/ui/keys/" + id).body)
	_, read = sectionsOf(pane)
	for title, words := range map[string][]string{
		"Where it is used":     {"Networks", "128.199.40.0/24", "203.0.113.0/24"},
		"Callers, last 7 days": {"128.199.40.17", "203.0.113.7"},
	} {
		for _, w := range words {
			if !strings.Contains(read[title], w) {
				t.Errorf("with addresses on, %q lacks %q: %s", title, w, read[title])
			}
		}
	}
	if strings.Contains(pane, "expose_client_addresses") {
		t.Error("the page still says how to see addresses")
	}
}

func TestAKeyNotYetUsedSaysWhatToDoNext(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	id := d.key("web", "openai", safePolicy).Key.ID
	pane := paneOf(d.operator().get("/ui/keys/" + id).body)
	_, read := sectionsOf(pane)
	for _, w := range []string{"Waiting for its first request", "export OPENAI_BASE_URL=http://127.0.0.1:8080/v1", "export OPENAI_API_KEY=",
		"the key you saved when it was made", "kman cannot show it again", "rotate"} {
		if !strings.Contains(read["Where it is used"], w) {
			t.Errorf("lacks %q: %s", w, read["Where it is used"])
		}
	}
	for title, w := range map[string]string{"Callers, last 7 days": "No request in the last 7 days", "Incidents": "No incident", "Rotation history": "Never rotated",
		"Known sources": "No known source"} {
		if !strings.Contains(read[title], w) {
			t.Errorf("%q lacks %q: %s", title, w, read[title])
		}
	}
}

func TestAKeysPageSaysWhyItCannotBeUsedAndWhatCanBeDone(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.upstream("github")
	off := d.key("off", "openai", safePolicy).Key.ID
	gone := d.key("gone", "openai", safePolicy).Key.ID
	past := d.key("past", "openai", safePolicy).Key.ID
	open := d.key("open", "openai", `{}`).Key.ID
	bot := d.key("bot", "github", safePolicy).Key.ID
	canary := d.canary("decoy", "the deploy repo's .env").Canary.ID
	ctx := d.asOwner(t.Context())
	if _, err := d.svc.DisableKey(ctx, containRequest(off)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.svc.RevokeKey(ctx, containRequest(gone)); err != nil {
		t.Fatal(err)
	}
	d.expire(past, time.Now().Add(-time.Hour))
	o := d.operator()
	for _, tc := range []struct {
		name, id   string
		reads, not []string
		actions    []string
	}{
		{name: "disabled", id: off, reads: []string{"Disabled", "Every request with this key is refused until you enable it"}, actions: []string{"enable", "rotate", "revoke"}},
		{name: "revoked", id: gone, reads: []string{"Revoked", "refused for good", "Its history stays", "Rotation history"}, not: []string{"Waiting for its first request"}},
		{name: "expired", id: past, reads: []string{"Expired", "Every request with it is refused", "kman key update " + past + " --ttl 30d"}, actions: []string{"disable", "rotate", "revoke"}},
		{name: "at risk", id: open, reads: []string{"At risk", "Open to any address", "No spend cap", "Open to any address"}, actions: []string{"disable", "rotate", "revoke"}},
		{name: "unmetered", id: bot, reads: []string{"Not metered", "kman does not know what requests to this upstream cost"}, not: []string{"$0.00"}, actions: []string{"disable", "rotate", "revoke"}},
		{name: "a canary", id: canary, reads: []string{"decoy", "canary key", "Armed", "the deploy repo's .env", "kman canary show " + canary}, not: []string{"Rotation history", "Spend and expiry"},
			actions: []string{"revoke"}},
	} {
		got := o.get("/ui/keys/" + tc.id)
		pane := paneOf(got.body)
		if got.status != 200 {
			t.Errorf("%s: %d", tc.name, got.status)
		}
		checkReads(t, pane, tc.reads...)
		said := readable(pane)
		for _, w := range tc.not {
			if strings.Contains(said, w) {
				t.Errorf("%s says %q: %s", tc.name, w, said)
			}
		}
		for _, action := range []string{"enable", "disable", "rotate", "revoke"} {
			offered := strings.Contains(pane, `href="/ui/keys/`+tc.id+"/"+action+`"`)
			want := strings.Contains(" "+strings.Join(tc.actions, " ")+" ", " "+action+" ")
			if offered != want {
				t.Errorf("%s: %s offered = %v", tc.name, action, offered)
			}
		}
	}
	for _, path := range []string{"/ui/keys/nokey123", "/ui/keys/" + off + "/erase", "/ui/keys/" + off + "/disable/24h", "/ui/keys/" + off + "/rotate/1y", "/ui/keys/" + off + "/"} {
		got := o.get(path)
		if got.status != 404 {
			t.Errorf("%s: %d", path, got.status)
		}
		checkReads(t, paneOf(got.body), "No such key", "kman key list")
	}
}

func TestAKeysPageReloadsWhole(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	id := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	for _, path := range []string{"/ui/keys/" + id, "/ui/keys/" + id + "/revoke"} {
		whole := o.get(path).body
		if !strings.Contains(whole, `aria-label="Sections"`) || !strings.Contains(whole, `data-live-list="keys"`) || strings.Count(whole, "<h1") != 1 {
			t.Errorf("%s: not a whole page", path)
		}
		if !strings.Contains(whole, `aria-current="page"`) || !strings.Contains(whole, "kman dashboard --next /ui/keys/"+id) {
			t.Errorf("%s: signing in again does not return to the key", path)
		}
		fragment := o.do("GET", path, nil, "HX-Request", "true", "HX-Target", "pane").body
		if !strings.HasPrefix(fragment, "<title>Key web · kman</title>") || strings.Contains(fragment, "<main") {
			t.Errorf("%s: pane fragment %.200s", path, fragment)
		}
	}
}

func TestAKeyThatIsOverDoesNotCountDownToItsExpiry(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	id := d.key("gone", "openai", safePolicy).Key.ID
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), containRequest(id)); err != nil {
		t.Fatal(err)
	}
	_, read := sectionsOf(paneOf(d.operator().get("/ui/keys/" + id).body))
	spend := read["Spend and expiry"]
	if !strings.Contains(spend, "Revoked") || strings.Contains(spend, "Not soon") || strings.Contains(spend, "in 89 days") {
		t.Errorf("expiry of a revoked key: %s", spend)
	}
}

func TestAUsedCanaryDoesNotSayItWasNeverUsed(t *testing.T) {
	d := serveDashboard(t)
	id := d.canary("decoy", "a wiki page").Canary.ID
	o := d.operator()
	head := func() string {
		head, _, _ := strings.Cut(paneOf(o.get("/ui/keys/"+id).body), "<section")
		return readable(head)
	}
	if got := head(); !strings.Contains(got, "never used") {
		t.Errorf("before: %s", got)
	}
	// A use is recorded on the canary at once, ahead of its events.
	d.useCanary(id, store.Evidence{Client: "curl/8"})
	if got := head(); !strings.Contains(got, "last used just now") || strings.Contains(got, "never used") {
		t.Errorf("after: %s", got)
	}
}

// A key whose risks cannot be worked out says so: it is not shown as a key with
// none.
func TestAKeysPageSaysWhenItCannotWorkOutTheKeysRisks(t *testing.T) {
	d := serveDashboard(t, func(s *Server) {
		s.riskOf = func(admin.Key, bool, time.Time) ([]admin.KeyRisk, error) {
			return nil, errors.New("the policy is in pieces")
		}
	})
	k := aWatchedKey(d)
	page := d.operator().get("/ui/keys/" + k.Key.ID)
	pane := readable(paneOf(page.body))
	if page.status != 200 {
		t.Fatalf("the key's page: %d", page.status)
	}
	for _, want := range []string{"web-chat-prod", "could not work out whether a leak of this key would cost more than it should", "What to do:"} {
		if !strings.Contains(pane, want) {
			t.Errorf("the page does not say %q:\n%.800s", want, pane)
		}
	}
	for _, not := range []string{"the policy is in pieces", "At risk"} {
		if strings.Contains(pane, not) {
			t.Errorf("the page says %q:\n%.800s", not, pane)
		}
	}
	if !strings.Contains(d.log.String(), "key risks") {
		t.Errorf("the log does not say why:\n%s", d.log.String())
	}
}

// With no GeoIP database every caller and place is "Unknown", and the page says
// why and how to get the databases (#216). With the databases it says nothing of
// them, even of an address they do not hold.
func TestAKeyPageExplainsUnknownPlacesWhenKmanHasNoGeoIPDatabase(t *testing.T) {
	var have admin.GeoIP
	d := serveInstall(t, func(o *admin.Options) { o.GeoIP = func() admin.GeoIP { return have } })
	d.upstream("openai")
	id := d.key("web", "openai", safePolicy).Key.ID
	d.events(store.EventRow{Time: time.Now().Add(-time.Minute), Kind: "request", KeyID: id, ClientIP: "203.0.113.7", Client: "openai-python/1", Status: 200})
	note := func() string {
		_, read := sectionsOf(paneOf(d.operator().get("/ui/keys/" + id).body))
		return read["Callers, last 7 days"]
	}

	read := note()
	for _, w := range []string{"Unknown", "kman has no GeoIP database", "cannot say which country or network", "kman geoip update", "kman.yaml", "docs/operator-guide/geoip.md"} {
		if !strings.Contains(read, w) {
			t.Errorf("callers lack %q: %s", w, read)
		}
	}
	_, places := sectionsOf(paneOf(d.operator().get("/ui/keys/" + id).body))
	if !strings.Contains(places["Where it is used"], "kman geoip update") {
		t.Errorf("places do not say how to get a database: %s", places["Where it is used"])
	}

	have = admin.GeoIP{Country: true}
	if read := note(); !strings.Contains(read, "no GeoIP ASN database") || strings.Contains(read, "no GeoIP database") {
		t.Errorf("with only a country database: %s", read)
	}
	have = admin.GeoIP{Country: true, ASN: true}
	if read := note(); strings.Contains(read, "GeoIP") || !strings.Contains(read, "Unknown") {
		t.Errorf("with both databases the page speaks of GeoIP, or lost its Unknown: %s", read)
	}
}
