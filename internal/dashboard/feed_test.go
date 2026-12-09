package dashboard

import (
	"context"
	"maps"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

// record stores events, as the event writer does.
func (d *live) record(rows ...store.EventRow) {
	d.t.Helper()
	if err := d.db.Do(d.t.Context(), func(tx *store.Tx) error { return tx.AddEvents(rows) }); err != nil {
		d.t.Fatal(err)
	}
}

// aRequest is a forwarded request of a key, some time ago.
func aRequest(key string, ago time.Duration) store.EventRow {
	return store.EventRow{Time: time.Now().Add(-ago), Kind: "request", KeyID: key, ClientIP: "198.51.100.9", Country: "FR", ASN: 64500, ASOrg: "Example Net",
		Client: "curl/8", Operation: "POST /v1/chat/completions", Model: "gpt-5.4", Status: 200}
}

// aRefusal is a request kman refused. With no key, it identified none.
func aRefusal(key, code string, ago time.Duration) store.EventRow {
	e := aRequest(key, ago)
	e.Kind, e.Status, e.BlockedCode = "blocked", 403, code
	return e
}

// someTraffic is an install with a request of each kind the feed tells apart.
type someTraffic struct {
	key, quiet, canary string
}

// aFeed is an install whose key web has an open incident, with requests from
// before it and like it, a canary used, refusals and a request with no key.
func aFeed(d *live) someTraffic {
	d.upstream("openai")
	web := d.key("web", "openai", safePolicy).Key.ID
	worker := d.key("worker", "openai", safePolicy).Key.ID
	canary := d.canary("decoy", "a wiki page").Canary.ID
	d.fire(web, "new_country", store.SeverityHigh, 10*time.Minute, newCountry("FR"))
	home := func(ago time.Duration) store.EventRow {
		e := aRequest(web, ago)
		e.Country, e.ASN, e.ASOrg, e.Client = "US", 64496, "Home Net", "openai-python/1"
		return e
	}
	before := aRequest(web, time.Hour)
	before.Model = "from-before"
	like := aRequest(web, 5*time.Minute)
	usual := home(4 * time.Minute)
	refused := aRefusal(worker, "model_not_allowed", 3*time.Minute)
	refused.Country, refused.Model = "US", "gpt-5.4-pro"
	probe := aRefusal("", "invalid_key", 2*time.Minute)
	probe.Status, probe.Country, probe.ASN, probe.ASOrg, probe.Client, probe.Operation, probe.Model = 401, "", 0, "", "none", "GET /v1/models", ""
	d.record(before, like, usual, refused, probe)
	d.useCanary(canary, store.Evidence{Country: "NL", ASN: 64501, ASOrg: "Example Hosting", Client: "wget/1"})
	used := aRefusal(canary, "invalid_key", time.Second)
	used.Status, used.Country, used.ASN, used.ASOrg, used.Client, used.Model = 401, "NL", 64501, "Example Hosting", "wget/1", ""
	d.record(used)
	return someTraffic{web, worker, canary}
}

// markOf is what marks a row, as it reads, and where it leads.
var markPattern = regexp.MustCompile(`(?s)<span class="mark tone-([a-z]+)">(.*?)</span>\s*</td>`)
var hrefPattern = regexp.MustCompile(`href="([^"]*)"`)

func markOf(row string) (tone, words, link string) {
	m := markPattern.FindStringSubmatch(row)
	if m == nil {
		return "", "", ""
	}
	if href := hrefPattern.FindStringSubmatch(m[2]); href != nil {
		link = href[1]
	}
	return m[1], readable(m[2]), link
}

func TestTheFeedShowsEachRequestAsKmanEventsDoes(t *testing.T) {
	d := serveDashboard(t)
	k := aFeed(d)
	page := d.operator().get("/ui/feed")
	if page.status != 200 {
		t.Fatal(page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Live feed", "Every request kman sees, newest first", "Pause")
	if got := shownCommand(pane); got != "kman events --follow" {
		t.Errorf("command %q", got)
	}
	for _, column := range []string{"When", "Key and client", "From", "Request", "Result"} {
		if !strings.Contains(pane, `<th scope="col">`+column+`</th>`) {
			t.Errorf("no column %s", column)
		}
	}
	got := entriesOf(pane)
	if len(got) != 6 {
		t.Fatalf("%d rows: %q", len(got), got)
	}
	// Newest first: time, key, client, place, what was asked and what came of it.
	for i, want := range []string{"decoy", "(no key)", "worker", "web", "web", "from-before"} {
		if !strings.Contains(got[i], want) {
			t.Errorf("row %d lacks %q: %s", i, want, got[i])
		}
	}
	first := entryRows(pane)[3]
	checkReads(t, "<tr "+first, "4 min ago", "UTC", "web", "openai-python/1", "US · AS64496 Home Net", "address hidden", "POST /v1/chat/completions", "gpt-5.4", "200 Forwarded")
	if !strings.Contains(first, `href="/ui/keys/`+k.key+`"`) {
		t.Errorf("the key is not linked: %s", first)
	}
	if strings.Contains(entryRows(pane)[1], "<a ") {
		t.Errorf("a request with no key links somewhere: %s", entryRows(pane)[1])
	}
	// A refusal keeps its code, as kman events shows it, whatever marks it.
	checkReads(t, "<tr "+entryRows(pane)[0], "401 Refused · invalid_key", "Used a canary key")
	checkReads(t, "<tr "+entryRows(pane)[2], "403 Refused · model_not_allowed", "Refused: the key may not use this model")
	if strings.Contains(page.body, "198.51.100.9") {
		t.Error("an address is shown while expose_client_addresses is off")
	}
	// How to see addresses is said once.
	if n := strings.Count(pane, "kman settings set expose_client_addresses true"); n != 1 {
		t.Errorf("how to show addresses is said %d times", n)
	}
	checkReads(t, pane, "Older ones are in the stored events", "kman events --limit 1000")

	on := true
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	pane = paneOf(d.operator().get("/ui/feed").body)
	checkReads(t, "<tr "+entryRows(pane)[3], "198.51.100.9")
	if strings.Contains(pane, "expose_client_addresses") || strings.Contains(pane, "address hidden") {
		t.Error("nothing is withheld, so nothing is to be turned on")
	}
}

func TestTheFeedMarksWhatToLookAt(t *testing.T) {
	d := serveDashboard(t)
	k := aFeed(d)
	rows := entryRows(paneOf(d.operator().get("/ui/feed").body))
	for i, want := range []struct{ tone, words, link string }{
		{"critical", "Used a canary key: incident 2", "/ui/incidents/2"},
		{"warn", "No key kman knows: not a valid kman key", ""},
		{"warn", "Refused: the key may not use this model", "/ui/keys/" + k.quiet},
		{}, // the key's usual use, though its incident is open
		{"critical", "Like incident 1: new country", "/ui/incidents/1"},
		{}, // alike, but from before the incident opened
	} {
		tone, words, link := markOf(rows[i])
		if tone != want.tone || words != want.words || link != want.link {
			t.Errorf("row %d: %q %q to %q, want %q %q to %q", i, tone, words, link, want.tone, want.words, want.link)
		}
	}
	// Once an incident is resolved nothing looks like it, and a canary stays a
	// canary.
	d.resolve(1, "confirmed")
	d.resolve(2, "confirmed")
	rows = entryRows(paneOf(d.operator().get("/ui/feed").body))
	if tone, words, _ := markOf(rows[4]); tone != "" {
		t.Errorf("resolved, and still marked %q", words)
	}
	if _, words, link := markOf(rows[0]); words != "Used a canary key" || link != "/ui/keys/"+k.canary {
		t.Errorf("the canary: %q to %q", words, link)
	}
}

// A new network can be told only while addresses are shown.
func TestARequestFromAnIncidentsNewNetworkIsMarkedWhileAddressesAreShown(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	web := d.key("web", "openai", safePolicy).Key.ID
	d.fire(web, "new_network", store.SeverityLow, time.Minute, store.Evidence{Address: "198.51.100.77", Network: "198.51.100.0/24", Country: "FR", ASN: 64500})
	inside, outside, v6 := aRequest(web, 3*time.Second), aRequest(web, 2*time.Second), aRequest(web, time.Second)
	outside.ClientIP = "203.0.113.9"
	v6.ClientIP = "::ffff:198.51.100.4" // the same network, as IPv6 writes it
	d.record(inside, outside, v6)
	marks := func() (out []string) {
		for _, row := range entryRows(paneOf(d.operator().get("/ui/feed").body)) {
			_, words, _ := markOf(row)
			out = append(out, words)
		}
		return out
	}
	if got := strings.Join(marks(), "|"); got != "||" {
		t.Errorf("with addresses hidden: %q", got)
	}
	on := true
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	const like = "Like incident 1: new network"
	if got := marks(); len(got) != 3 || got[0] != like || got[1] != "" || got[2] != like {
		t.Errorf("with addresses shown: %q", got)
	}
}

func TestTheFeedIsNarrowedByKeyAndOutcome(t *testing.T) {
	d := serveDashboard(t)
	k := aFeed(d)
	o := d.operator()
	pane := paneOf(o.get("/ui/feed").body)
	for _, option := range []string{`<option value="` + k.key + `">web (` + k.key + `)`, `<option value="` + k.canary + `">decoy (` + k.canary + `, canary)`, `value="refused"`, `value="forwarded"`} {
		if !strings.Contains(pane, option) {
			t.Errorf("no option %s", option)
		}
	}
	chosen := o.do("GET", "/ui/feed?key="+k.key+"&outcome=refused", nil, "HX-Request", "true", "HX-Target", "pane")
	at := "/ui/feed/key/" + k.key + "/outcome/refused"
	if chosen.status != 200 || chosen.header.Get("HX-Push-Url") != at {
		t.Fatalf("choosing: %d, pushed %q", chosen.status, chosen.header.Get("HX-Push-Url"))
	}
	for path, want := range map[string]struct {
		rows    int
		command string
	}{
		"/ui/feed/outcome/refused":                     {3, "kman events --follow --refused"},
		"/ui/feed/outcome/forwarded":                   {3, "kman events --follow --forwarded"},
		"/ui/feed/key/" + k.key:                        {3, "kman events --follow --key " + k.key},
		"/ui/feed/key/" + k.quiet + "/outcome/refused": {1, "kman events --follow --key " + k.quiet + " --refused"},
	} {
		pane := paneOf(o.get(path).body)
		if got := entriesOf(pane); len(got) != want.rows {
			t.Errorf("%s: %d rows %q, want %d", path, len(got), got, want.rows)
		}
		if got := shownCommand(pane); got != want.command {
			t.Errorf("%s: command %q, want %q", path, got, want.command)
		}
		if older := "kman events --limit 1000" + strings.TrimPrefix(want.command, "kman events --follow"); !strings.Contains(readable(pane), older) {
			t.Errorf("%s: older requests are not shown by %q", path, older)
		}
	}
	nothing := paneOf(o.get("/ui/feed/key/" + k.quiet + "/outcome/forwarded").body)
	checkReads(t, nothing, "No request matches")
	for _, path := range []string{"/ui/feed/outcome/perhaps", "/ui/feed/key/nokey123", "/ui/feed/missing"} {
		if got := o.get(path); got.status != 404 {
			t.Errorf("%s: %d, want 404", path, got.status)
		}
	}
}

func TestAFeedWithNoRequestSaysWhatToDo(t *testing.T) {
	d := serveDashboard(t)
	pane := paneOf(d.operator().get("/ui/feed").body)
	checkReads(t, pane, "No request yet", "Send one through kman with one of your keys")
}

// Every refusal the proxy makes is said in words.
func TestEveryRefusalCodeIsSaidInWords(t *testing.T) {
	source, err := os.ReadFile("../gateway/errors.go")
	if err != nil {
		t.Fatal(err)
	}
	codes := regexp.MustCompile(`code\w+\s+code = "([a-z_]+)"`).FindAllStringSubmatch(string(source), -1)
	if len(codes) < 14 {
		t.Fatalf("found %d codes", len(codes))
	}
	for _, c := range codes {
		if refusalWords[c[1]] == "" {
			t.Errorf("no words for %s", c[1])
		}
	}
}

// An open feed holds the rows it showed, with the addresses of their clients.
// Once the install stops exposing addresses, the next update takes them out.
func TestAnOpenFeedDropsClientAddressesOnceTheyAreTurnedOff(t *testing.T) {
	d := serveDashboard(t)
	k := aFeed(d)
	set := func(on bool) {
		if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			t.Fatal(err)
		}
	}
	set(true)
	ctx, stop := context.WithCancel(d.asOwner(t.Context()))
	defer stop()
	first, updates, err := d.dashboard().feedLive(ctx, "/ui/feed")
	if err != nil {
		t.Fatal(err)
	}
	shown := map[string]string{} // the rows the page holds, by id
	apply := func(us []update) {
		for _, u := range us {
			if u.Reset {
				clear(shown)
			}
			for _, r := range u.Rows {
				shown[r.ID] = r.HTML
			}
		}
	}
	apply(first)
	if len(shown) == 0 || !strings.Contains(strings.Join(slices.Collect(maps.Values(shown)), ""), "198.51.100.9") {
		t.Fatalf("addresses are exposed, and the page shows none: %d rows", len(shown))
	}
	set(false)
	d.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindRequest, KeyID: k.key, ClientIP: netip.MustParseAddr("198.51.100.50"), Client: "curl/8",
		Method: "POST", Path: "/v1/chat/completions", Model: "after-off", Status: 200})
	wait, giveUp := context.WithTimeout(t.Context(), 30*time.Second)
	defer giveUp()
	for !strings.Contains(strings.Join(slices.Collect(maps.Values(shown)), ""), "after-off") {
		select {
		case u := <-updates:
			apply(u)
		case <-wait.Done():
			t.Fatal("the request that came after the setting went off was not shown")
		}
	}
	for id, html := range shown {
		if strings.Contains(html, "198.51.100.") {
			t.Errorf("row %s still shows an address once they are off: %s", id, readable(html))
		}
	}
}

// With no request to bring the news, a change of the setting reaches the rows
// that are shown.
func TestAnOpenFeedDropsClientAddressesWithNoRequestToBringTheNews(t *testing.T) {
	d := serveDashboard(t)
	aFeed(d)
	set := func(on bool) {
		if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			t.Fatal(err)
		}
	}
	set(true)
	ctx, stop := context.WithCancel(d.asOwner(t.Context()))
	defer stop()
	_, updates, err := d.dashboard().feedLive(ctx, "/ui/feed")
	if err != nil {
		t.Fatal(err)
	}
	set(false)
	wait, giveUp := context.WithTimeout(t.Context(), 30*time.Second)
	defer giveUp()
	for {
		var u []update
		select {
		case u = <-updates:
		case <-wait.Done():
			t.Fatal("no row was drawn again once the setting went off")
		}
		var again []string
		for _, one := range u {
			for _, r := range one.Rows {
				again = append(again, r.HTML)
			}
		}
		if len(again) == 0 {
			continue
		}
		if all := strings.Join(again, ""); strings.Contains(all, "198.51.100.") || !strings.Contains(all, "address hidden") {
			t.Errorf("the rows drawn again after the setting went off: %s", readable(all))
		}
		return
	}
}

// The feed says once why its places are unknown when kman has no GeoIP database
// (#216), and says nothing of it when it has one, or when there is nothing to show.
func TestTheFeedExplainsUnknownPlacesWhenKmanHasNoGeoIPDatabase(t *testing.T) {
	var have admin.GeoIP
	d := serveInstall(t, func(o *admin.Options) { o.GeoIP = func() admin.GeoIP { return have } })
	d.upstream("openai")
	id := d.key("web", "openai", safePolicy).Key.ID
	feed := func() string { return paneOf(d.operator().get("/ui/feed").body) }
	if p := feed(); strings.Contains(p, "GeoIP") {
		t.Errorf("an empty feed speaks of GeoIP: %s", p)
	}
	d.events(store.EventRow{Time: time.Now().Add(-time.Minute), Kind: "request", KeyID: id, ClientIP: "203.0.113.7", Client: "openai-python/1", Status: 200})
	p := feed()
	for _, w := range []string{"Place unknown", "kman has no GeoIP database", "kman geoip update"} {
		if !strings.Contains(p, w) {
			t.Errorf("the feed lacks %q: %s", w, p)
		}
	}
	have = admin.GeoIP{Country: true, ASN: true}
	if p := feed(); strings.Contains(p, "GeoIP") || !strings.Contains(p, "Place unknown") {
		t.Errorf("with both databases: %s", p)
	}
}
