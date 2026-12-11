package dashboard

import (
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

var fixLink = regexp.MustCompile(`<a class="risk-fix" href="([^"]+)"[^>]*>([^<]+)</a>`)

// fixesOn are the links the at-risk callout of a key's page offers, as
// "words -> address".
func fixesOn(page string) []string {
	var out []string
	for _, m := range fixLink.FindAllStringSubmatch(page, -1) {
		out = append(out, m[2]+" -> "+m[1])
	}
	return out
}

func TestEachReasonAKeyIsAtRiskLinksToTheFieldThatFixesIt(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	id := d.key("web", "openai", `{}`).Key.ID
	d.expire(id, time.Now().Add(48*time.Hour))
	o := d.operator()

	edit := "/ui/keys/" + id + "/edit/"
	want := []string{"Lock it to where it is used -> " + edit + "cidrs", "Add a spend cap -> " + edit + "daily_cap", "Give it a new expiry -> " + edit + "ttl"}
	if got := fixesOn(o.get("/ui/keys/" + id).body); !slices.Equal(got, want) {
		t.Errorf("the callout offers %q, want %q", got, want)
	}
	// Each opens the form, and marks the field to take the focus.
	for _, field := range []string{"cidrs", "daily_cap", "monthly_cap", "ttl"} {
		page := o.get(edit + field)
		marked := regexp.MustCompile(`<(?:input|textarea|select)\s[^>]*name="` + field + `"[^>]*data-focus-field`)
		if page.status != 200 || !marked.MatchString(page.body) || strings.Count(page.body, "data-focus-field") != 1 {
			t.Errorf("%s: %d, the field is not the one marked for the focus", field, page.status)
		}
	}
	if plain := o.get("/ui/keys/" + id + "/edit").body; strings.Contains(plain, "data-focus-field") {
		t.Error("the plain form takes the focus to a field")
	}
	if got := o.get(edit + "nonsense"); got.status != 404 {
		t.Errorf("a field there is none of: %d", got.status)
	}
}

// from records requests a key made from an address.
func (d *live) from(key, kind, address string, n int, ago time.Duration) {
	d.t.Helper()
	rows := make([]store.EventRow, n)
	for i := range rows {
		rows[i] = store.EventRow{Time: time.Now().Add(-ago), Kind: kind, KeyID: key, ClientIP: address, Operation: "POST /v1/chat/completions", Status: 200}
		if kind == "blocked" {
			rows[i].Status, rows[i].BlockedCode = 403, "address_not_allowed"
		}
	}
	d.events(rows...)
}

var offeredNetwork = regexp.MustCompile(`data-add-network="([^"]+)"`)

func offeredOn(page string) []string {
	var out []string
	for _, m := range offeredNetwork.FindAllStringSubmatch(page, -1) {
		out = append(out, m[1])
	}
	return out
}

func TestAllowedNetworksSuggestsTheNetworksTheKeyWasForwardedFrom(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	id := d.key("web", "openai", `{}`).Key.ID
	d.from(id, "request", "45.33.7.7", 3, 12*24*time.Hour)
	d.from(id, "blocked", "192.0.2.44", 5, time.Hour) // refused only: it may be a thief
	d.from(id, "request", "198.51.100.9", 2, time.Hour)
	o := d.operator()
	path := "/ui/keys/" + id + "/edit"

	// With client addresses off no network is given out, and the form says what
	// turning them on would do.
	page := o.get(path).body
	if got := offeredOn(page); len(got) != 0 || strings.Contains(page, "45.33.7.0") {
		t.Errorf("offered %q with client addresses off", got)
	}
	checkReads(t, paneOf(page), "can suggest the networks this key is used from", "kman settings set expose_client_addresses true")

	on := true
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	page = o.get(path).body
	if got, want := offeredOn(page), []string{"198.51.100.0/24", "45.33.7.0/24"}; !slices.Equal(got, want) {
		t.Errorf("offered %q, want %q", got, want)
	}
	checkReads(t, paneOf(page), "Used from 45.33.7.0/24", "12 days ago", "3 requests")

	// A network an incident saw is not one to add with a click, until the
	// operator says it was them.
	incident := d.fire(id, "new_network", store.SeverityMedium, time.Hour, newCountry("FR")) // from 198.51.100.0/24
	page = o.get(path).body
	if got, want := offeredOn(page), []string{"45.33.7.0/24"}; !slices.Equal(got, want) {
		t.Errorf("offered %q during an incident, want %q", got, want)
	}
	checkReads(t, paneOf(page), "1 network that an incident on this key saw is not offered")
	d.resolve(incident.ID, "false-positive")
	if got := offeredOn(o.get(path).body); len(got) != 2 {
		t.Errorf("offered %q after it was a false positive", got)
	}
	// What the key already allows is not offered again.
	d.update(id, admin.KeyUpdate{Policy: []byte(`{"allowed_cidrs":["45.33.0.0/16"]}`)})
	if got, want := offeredOn(o.get(path).body), []string{"198.51.100.0/24"}; !slices.Equal(got, want) {
		t.Errorf("offered %q beside an allowed 45.33.0.0/16, want %q", got, want)
	}
}
