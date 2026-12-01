package dashboard

import (
	"html"
	"regexp"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

var entryRow = regexp.MustCompile(`(?s)<tr class="entry[^"]*"[^>]*>.*?</tr>\s*(?:<!--end-->)?`)

// entriesOf are the rows of a page's table, in order, as they read.
func entriesOf(page string) []string {
	var out []string
	for _, row := range entryRows(page) {
		out = append(out, readable(row))
	}
	return out
}

// entryRows are the markup of each row of a page's table.
func entryRows(page string) []string {
	_, body, found := strings.Cut(page, "data-stream-rows>")
	if !found {
		return nil
	}
	body, _, _ = strings.Cut(body, "</tbody></table>")
	parts := strings.Split(body, `<tr class="entry`)
	return parts[1:]
}

// entryReading is the first row that reads all of want.
func entryReading(t *testing.T, page string, want ...string) string {
	t.Helper()
rows:
	for _, row := range entryRows(page) {
		said := readable("<tr " + row)
		for _, w := range want {
			if !strings.Contains(said, w) {
				continue rows
			}
		}
		return row
	}
	t.Fatalf("no row reads %q:\n%s", want, strings.Join(entriesOf(page), "\n"))
	return ""
}

// shownCommand is the first command a piece of a page shows.
func shownCommand(fragment string) string {
	m := shownCommandCode.FindStringSubmatch(fragment)
	if m == nil {
		return ""
	}
	return html.UnescapeString(m[1])
}

// audited is an install with changes of each kind the log links to, made by two
// actors.
func audited(t *testing.T) (d *live, o *signedIn, key, canary string) {
	t.Helper()
	d = serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	c := d.canary("decoy", "a wiki page")
	d.fire(k.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "ci-bot", ClientIP: "192.0.2.77"})
	note := "the chat app"
	if _, err := d.svc.UpdateKey(ctx, admin.KeyUpdate{ID: k.Key.ID, Note: &note}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.svc.DisableKey(ctx, admin.ContainKeyRequest{ID: k.Key.ID, IncidentID: 1}); err != nil {
		t.Fatal(err)
	}
	return d, d.operator(), k.Key.ID, c.Canary.ID
}

func TestTheAuditLogShowsWhoDidWhatNewestFirstWithLinksToWhatChanged(t *testing.T) {
	_, o, key, canary := audited(t)
	page := o.get("/ui/audit")
	if page.status != 200 {
		t.Fatal(page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Audit log", "Every change made to this kman, newest first")
	if got := shownCommand(pane); got != "kman audit --follow" {
		t.Errorf("command %q", got)
	}
	got := entriesOf(pane)
	if len(got) == 0 || !strings.Contains(got[0], "owner") || !strings.Contains(got[0], "Signed in to the dashboard") {
		t.Fatalf("the newest entry is not first: %q", got)
	}

	disabled := entryReading(t, pane, "Disabled a key")
	checkReads(t, "<tr "+disabled, "ci-bot", "key.disable", "from 192.0.2.77", "web", "incident 1")
	for _, link := range []string{`href="/ui/keys/` + key + `"`, `href="/ui/incidents/1"`} {
		if !strings.Contains(disabled, link) {
			t.Errorf("the disabling lacks %s: %s", link, disabled)
		}
	}
	// What changed is there to open, field by field.
	updated := entryReading(t, pane, "Changed a key")
	checkReads(t, "<tr "+updated, "What changed", "note", "the chat app")
	if strings.Contains(readable("<tr "+updated), "created_at") {
		t.Error("a field that did not change is listed")
	}
	for _, c := range []struct{ words, link, name string }{
		{"Created a canary", "/ui/keys/" + canary, "decoy"},
		{"Created a key", "/ui/keys/" + key, "web"},
		{"Added an upstream", "/ui/upstreams/openai", "openai"},
		{"Added a credential", "/ui/upstreams/openai", "openai-prod"},
		{"Opened an incident", "/ui/incidents/1", "incident 1"},
	} {
		row := entryReading(t, pane, c.words)
		if !strings.Contains(row, `href="`+c.link+`"`) {
			t.Errorf("%s: no link to %s in %s", c.words, c.link, row)
		}
		checkReads(t, "<tr "+row, c.name)
	}
	// What has no page of its own is named and not linked.
	token := entryReading(t, pane, "Created an admin token")
	checkReads(t, "<tr "+token, "admin token", "owner")
	if strings.Contains(token, "<a ") {
		t.Errorf("an admin token is linked: %s", token)
	}
}

func TestADeletedUpstreamIsNamedAndNotLinked(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	if _, err := d.svc.RemoveUpstream(d.asOwner(t.Context()), admin.UpstreamRef{Ref: "openai"}); err != nil {
		t.Fatal(err)
	}
	pane := paneOf(d.operator().get("/ui/audit").body)
	for _, words := range []string{"Removed an upstream", "Removed a credential", "Added an upstream"} {
		row := entryReading(t, pane, words)
		checkReads(t, "<tr "+row, "openai")
		if strings.Contains(row, `href="/ui/upstreams`) {
			t.Errorf("%s links to what is gone: %s", words, row)
		}
	}
}

func TestTheAuditLogIsNarrowedByActorAndActionAtAddressesOfTheirOwn(t *testing.T) {
	_, o, _, _ := audited(t)
	pane := paneOf(o.get("/ui/audit").body)
	// The filters offer who and what the log holds.
	for _, option := range []string{`value="ci-bot"`, `value="system:detect"`, `value="key.disable"`} {
		if !strings.Contains(pane, option) {
			t.Errorf("no option %s", option)
		}
	}
	// Choosing one and pressing Show asks for it, and the page moves to an
	// address that can be reloaded.
	chosen := o.do("GET", "/ui/audit?actor=ci-bot&action=key.disable", nil, "HX-Request", "true", "HX-Target", "pane")
	const at = "/ui/audit/actor/ci-bot/action/key.disable"
	if chosen.status != 200 || chosen.header.Get("HX-Push-Url") != at {
		t.Fatalf("choosing: %d, pushed %q", chosen.status, chosen.header.Get("HX-Push-Url"))
	}
	if plain := o.get("/ui/audit?actor=system%3Adetect&action="); plain.status != 303 || plain.header.Get("Location") != "/ui/audit/system/detect" {
		t.Errorf("without script: %d to %q", plain.status, plain.header.Get("Location"))
	}
	if none := o.get("/ui/audit?actor=&action="); none.header.Get("Location") != "/ui/audit" {
		t.Errorf("clearing: to %q", none.header.Get("Location"))
	}

	reloaded := paneOf(o.get(at).body)
	if got := entriesOf(reloaded); len(got) != 1 || !strings.Contains(got[0], "Disabled a key") {
		t.Fatalf("narrowed: %q", got)
	}
	if got := shownCommand(reloaded); got != "kman audit --follow --actor ci-bot --action key.disable" {
		t.Errorf("command %q", got)
	}
	for _, selected := range []string{`value="ci-bot" selected`, `value="key.disable" selected`, `href="/ui/audit"`} {
		if !strings.Contains(reloaded, selected) {
			t.Errorf("the filters lack %s", selected)
		}
	}
	system := paneOf(o.get("/ui/audit/system/detect").body)
	if got := entriesOf(system); len(got) != 1 || !strings.Contains(got[0], "system:detect") {
		t.Errorf("system:detect: %q", got)
	}
	if got := shownCommand(system); got != "kman audit --follow --actor system:detect" {
		t.Errorf("command %q", got)
	}
	nothing := paneOf(o.get("/ui/audit/actor/nobody").body)
	checkReads(t, nothing, "No entry matches")
	for _, path := range []string{"/ui/audit/actor", "/ui/audit/nonsense/x", "/ui/audit/before/x", "/ui/audit/actor/a/actor/b"} {
		if got := o.get(path); got.status != 404 {
			t.Errorf("%s: %d, want 404", path, got.status)
		}
	}
}

func TestTheAuditLogPagesToOlderEntries(t *testing.T) {
	d := serveDashboard(t)
	ctx := d.asOwner(t.Context())
	for i := range 130 {
		if _, err := d.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "t" + count(int64(i))}); err != nil {
			t.Fatal(err)
		}
	}
	o := d.operator() // entry 132: the token "owner" and these are 1 to 131
	first := paneOf(o.get("/ui/audit").body)
	if got := entriesOf(first); len(got) != 100 {
		t.Fatalf("%d rows", len(got))
	}
	if !strings.Contains(first, `href="/ui/audit/before/33"`) {
		t.Fatalf("no way to older entries: %s", readable(first))
	}
	older := paneOf(o.get("/ui/audit/before/33").body)
	if got := entriesOf(older); len(got) != 32 || !strings.Contains(got[31], "owner") {
		t.Fatalf("older: %d rows", len(got))
	}
	checkReads(t, older, "Entries older than entry 33", "Back to the newest")
	if got := shownCommand(older); got != "kman audit --limit 100 --before 33" {
		t.Errorf("command %q", got)
	}
	if strings.Contains(older, "/before/1\"") || strings.Contains(older, "data-stream=") {
		t.Error("the oldest page offers more, or follows new entries")
	}
	// Narrowing holds while paging.
	narrow := paneOf(o.get("/ui/audit/actor/owner").body)
	if !strings.Contains(narrow, `href="/ui/audit/actor/owner/before/`) {
		t.Error("paging loses the filter")
	}
}
