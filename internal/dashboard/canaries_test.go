package dashboard

// Canaries, under Keys: the list, creating one, and a canary's own page.

import (
	"strconv"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/store"
)

func TestTheKeyListLeadsToCanariesAndKnownSources(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	o := d.operator()
	// With no key yet, as with any selected.
	for _, install := range []string{"empty", "with keys"} {
		for _, path := range []string{"/ui/keys", "/ui/keys/new"} {
			_, list, _ := strings.Cut(o.get(path).body, `aria-labelledby="list-title-keys"`)
			list, _, _ = strings.Cut(list, `<main`)
			for _, link := range []string{`href="/ui/keys/canaries"`, `href="/ui/keys/known-sources"`} {
				if !strings.Contains(list, link) {
					t.Errorf("%s: the list of %s has no %s", install, path, link)
				}
			}
		}
		d.key("web-"+strings.Fields(install)[0], "openai", safePolicy)
	}
}

func TestTheKeysPaneCountsCanariesAndKnownSources(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	checkReads(t, paneOf(o.get("/ui/keys").body), "No canary yet", "No known source yet")
	d.canary("one", "a wiki page")
	fired := d.canary("two", "a CI secret").Canary.ID
	d.useCanary(fired, store.Evidence{Country: "NL"})
	d.known("country", "DE", "Office", "")
	checkReads(t, paneOf(o.get("/ui/keys").body), "2 canaries", "1 fired", "1 known source")
}

func TestTheCanaryListSaysWhereEachIsPlantedHowItStandsAndWhenItLastFired(t *testing.T) {
	d := serveDashboard(t)
	d.canary("alpha", "the deploy repo's .env")
	fired := d.canary("zulu", "the staging runner's secrets").Canary.ID
	d.useCanary(fired, store.Evidence{Country: "NL", Client: "curl/8"})
	over := d.canary("old", "an old wiki page").Canary.ID
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), containRequest(over)); err != nil {
		t.Fatal(err)
	}
	page := d.operator().get("/ui/keys/canaries")
	if page.status != 200 {
		t.Fatalf("%d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Canaries", "New canary",
		// Fired first, then armed, then revoked.
		"zulu Fired Planted at the staging runner's secrets Last fired just now · 1 use · last from NL · curl/8",
		"alpha Armed Planted at the deploy repo's .env Never used",
		"old Revoked Planted at an old wiki page",
		"kman canary list")
	for _, link := range []string{`href="/ui/keys/canaries/new"`, `href="/ui/keys/` + fired + `"`} {
		if !strings.Contains(pane, link) {
			t.Errorf("no %s", link)
		}
	}
	said := readable(pane)
	if a, b := strings.Index(said, "zulu"), strings.Index(said, "alpha"); a > b {
		t.Errorf("the fired canary is not first: %s", said)
	}
}

func TestAnInstallWithoutCanariesSaysWhereToPlantOne(t *testing.T) {
	d := serveDashboard(t)
	pane := paneOf(d.operator().get("/ui/keys/canaries").body)
	checkReads(t, pane, "No canary yet", "a repository", "a wiki page", "a CI secret", "Plant a canary",
		`kman canary create --planted`)
}

func TestNeedsAttentionNamesWhereAUsedCanaryWasPlanted(t *testing.T) {
	d, o, _, incident := firedCanary(t)
	d.channel("ops", "")
	row := []string{"incident-" + strconv.FormatInt(incident, 10), "decoy", "Critical", "Canary planted at the deploy repo's .env", "1 detection"}
	checkRows(t, o.get("/ui/").body, []string{"group-incidents"}, row)
	// It still says so once it is resolved.
	d.resolve(incident, "confirmed")
	checkRows(t, o.get("/ui/").body, []string{"all-clear"}, []string{"group-resolved"}, row[:4])
}
