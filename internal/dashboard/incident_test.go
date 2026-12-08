package dashboard

import (
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

var stepStart = regexp.MustCompile(`<li class="step step-([a-z]+)"`)
var stepTitle = regexp.MustCompile(`(?s)<h2>(.*?)</h2>`)

// checklistOf is the response checklist of a page, as "title: state".
func checklistOf(page string) []string {
	var out []string
	for _, part := range stepStart.FindAllStringSubmatchIndex(page, -1) {
		title := stepTitle.FindStringSubmatch(page[part[1]:])
		out = append(out, readable(title[1])+": "+page[part[2]:part[3]])
	}
	return out
}

// stepNamed is what one step of the checklist holds.
func stepNamed(t *testing.T, page, title string) string {
	t.Helper()
	starts := stepStart.FindAllStringIndex(page, -1)
	for i, start := range starts {
		end := strings.Index(page, "</ol>")
		if i+1 < len(starts) {
			end = starts[i+1][0]
		}
		if part := page[start[0]:end]; strings.Contains(part, "<h2>"+title+"</h2>") {
			return part
		}
	}
	t.Fatalf("no step %q in %v", title, checklistOf(page))
	return ""
}

func checkSteps(t *testing.T, page string, want ...string) {
	t.Helper()
	if got := checklistOf(page); !slices.Equal(got, want) {
		t.Errorf("checklist = %q, want %q", got, want)
	}
}

func checkReads(t *testing.T, fragment string, want ...string) {
	t.Helper()
	said := readable(fragment)
	for _, w := range want {
		if !strings.Contains(said, w) {
			t.Errorf("lacks %q: %s", w, said)
		}
	}
}

// leaked is an install with one key turned up in a new country.
func leaked(t *testing.T) (*live, *signedIn, admin.CreatedKey, string) {
	t.Helper()
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	d.key("worker", "openai", safePolicy)
	incident := d.fire(k.Key.ID, "new_country", store.SeverityHigh, 22*time.Minute, newCountry("FR"))
	return d, d.operator(), k, incidentPath(incident.ID)
}

func TestAnIncidentPaneSaysWhatHappenedInWordsAndRawValues(t *testing.T) {
	d, o, k, path := leaked(t)
	d.fire(k.Key.ID, "new_country", store.SeverityHigh, 5*time.Minute, newCountry("FR"))
	refused := store.Evidence{Country: "FR", ASN: 64500, ASOrg: "Example Net", Client: "python-requests/2", Observed: "new client python-requests/2",
		Baseline: "openai-python/1 (400 requests)", Detail: "the request was refused (address_not_allowed)"}
	d.fire(k.Key.ID, "new_client", store.SeverityMedium, time.Minute, refused)

	page := o.get(path)
	if page.status != 200 {
		t.Fatalf("%s: %d", path, page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane,
		"web", "High", "Open", "Incident 1", "New country, new client", "3 detections", "opened 22 min ago",
		d.url+path, // the stable link
		"This key was used from a country it had never been used from: FR.",
		"The request came from FR, AS64500 Example Net, from a program calling itself curl/8.",
		"kman forwarded it.",
		"2 times, last 5 min ago",
		"Observed new country FR", "Usual US (412 requests)", "Country FR", "Network operator AS64500 Example Net", "Client curl/8",
		"This key was used by a program it had never been used by: python-requests/2.",
		"The request was refused (address_not_allowed).",
		"kman settings set expose_client_addresses true",
	)
	if strings.Contains(page.body, "198.51.100") {
		t.Error("a client address is shown while expose_client_addresses is off")
	}
	if !strings.Contains(pane, `href="/ui/keys/`+k.Key.ID+`"`) {
		t.Error("no link to the key")
	}
	if !strings.Contains(page.body, "<title>Incident 1: web · kman</title>") {
		t.Error("the document does not name the incident")
	}

	on := true
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
		t.Fatal(err)
	}
	pane = paneOf(o.get(path).body)
	checkReads(t, pane, "Address 198.51.100.9", "Network 198.51.100.0/24")
	if strings.Contains(pane, "expose_client_addresses") {
		t.Error("nothing is withheld, so nothing is to be turned on")
	}
}

func TestTheChecklistTicksItselfFromState(t *testing.T) {
	d, o, k, path := leaked(t)
	checkSteps(t, o.get(path).body,
		"Seen it: current", "Was this you?: ahead", "Contain it: ahead", "Replace the secret: ahead",
		"Did the real credential leak?: ahead", "Close it: ahead")
	ctx := d.asOwner(t.Context())
	if _, err := d.svc.AckIncident(ctx, adminRef(1)); err != nil {
		t.Fatal(err)
	}
	checkSteps(t, o.get(path).body,
		"Seen it: done", "Was this you?: current", "Contain it: ahead", "Replace the secret: ahead",
		"Did the real credential leak?: ahead", "Close it: ahead")
	if _, err := d.svc.DisableKey(ctx, admin.ContainKeyRequest{ID: k.Key.ID, IncidentID: 1}); err != nil {
		t.Fatal(err)
	}
	page := o.get(path).body
	checkSteps(t, page,
		"Seen it: done", "Was this you?: passed", "Contain it: done", "Replace the secret: current",
		"Did the real credential leak?: ahead", "Close it: ahead")
	checkReads(t, stepNamed(t, page, "Seen it"), "Acknowledged by owner")
	checkReads(t, stepNamed(t, page, "Contain it"), "The key is disabled", "Enable the key")
	if _, err := d.svc.RotateKey(ctx, admin.RotateKeyRequest{ID: k.Key.ID, IncidentID: 1}); err != nil {
		t.Fatal(err)
	}
	// Rotating resolves the incident, and whether the real credential leaked is
	// still to be answered: the checklist stays.
	page = o.get(path).body
	checkSteps(t, page,
		"Seen it: done", "Was this you?: done", "Contain it: done", "Replace the secret: done",
		"Did the real credential leak?: current", "Close it: done")
	checkReads(t, stepNamed(t, page, "Replace the secret"), "Rotated by owner")
	checkReads(t, stepNamed(t, page, "Was this you?"), "No: resolved as confirmed")
	checkReads(t, stepNamed(t, page, "Close it"), "Resolved by owner as confirmed")
	if !strings.Contains(stepNamed(t, page, "Did the real credential leak?"), `href="`+path+`/compromise"`) {
		t.Error("a resolved incident no longer offers the compromise")
	}
	// Without --incident, as a resolved incident takes none.
	if _, err := d.svc.CompromiseCredential(ctx, admin.CompromiseCredentialRequest{Ref: "openai-prod", Secret: "sk-a-new-one-0123456789"}); err != nil {
		t.Fatal(err)
	}
	page = o.get(path).body
	checkSteps(t, page,
		"Seen it: done", "Was this you?: done", "Contain it: done", "Replace the secret: done",
		"Did the real credential leak?: done", "Close it: done")
	checkReads(t, stepNamed(t, page, "Did the real credential leak?"), "openai-prod was replaced")
	checkReads(t, paneOf(page), "Resolved: confirmed", "Timeline", "system:detect Incident opened", "owner Disabled the key", "owner Rotated the secret")
}

func TestAFalsePositiveAsksForNothingMore(t *testing.T) {
	d, o, _, path := leaked(t)
	d.resolve(1, "false_positive")
	page := o.get(path).body
	checkSteps(t, page,
		"Seen it: skipped", "Was this you?: done", "Contain it: skipped", "Replace the secret: skipped",
		"Did the real credential leak?: skipped", "Close it: done")
	checkReads(t, stepNamed(t, page, "Was this you?"), "resolved as a false positive")
	for _, action := range []string{"/disable", "/rotate", "/revoke", "/compromise", "/resolve", "/acknowledge", "/this-was-me"} {
		if strings.Contains(page, `href="`+path+action) {
			t.Errorf("a false positive still offers %s", action)
		}
	}
}

func TestACanaryIncidentHasTheShorterChecklistAndNamesWhereItWasPlanted(t *testing.T) {
	d := serveDashboard(t)
	c := d.canary("decoy", "the deploy repo's .env")
	d.useCanary(c.Canary.ID, store.Evidence{Country: "FR", Client: "curl/8", Detail: "Planted: the deploy repo's .env"})
	o := d.operator()
	page := o.get("/ui/incidents/1").body
	checkSteps(t, page, "Seen it: current", "Find what else leaked: ahead", "Close it: ahead")
	checkReads(t, stepNamed(t, page, "Find what else leaked"), "Whoever used this canary read the deploy repo's .env", "Nothing legitimate uses a canary")
	checkReads(t, paneOf(page), "Someone used this canary.", "Canary used", "Critical")
	for _, action := range []string{"/this-was-me", "/disable", "/rotate", "/revoke", "/compromise"} {
		if strings.Contains(page, `href="/ui/incidents/1`+action) {
			t.Errorf("a canary's incident offers %s", action)
		}
	}
	d.resolve(1, "confirmed")
	page = o.get("/ui/incidents/1").body
	checkSteps(t, page, "Seen it: skipped", "Find what else leaked: done", "Close it: done")
	checkReads(t, stepNamed(t, page, "Close it"), "stays fired until you arm it again", "kman canary reset "+c.Canary.ID)
}

func TestAnIncidentThatIsNotThereSaysSo(t *testing.T) {
	_, o, _, path := leaked(t)
	for _, missing := range []string{"/ui/incidents/99", "/ui/incidents/abc", "/ui/incidents/01", "/ui/incidents/-1", "/ui/incidents/", path + "/nonsense", path + "/rotate/9y", path + "/"} {
		got := o.get(missing)
		if got.status != 404 || got.header.Get("Kman-Fragment") != "error" {
			t.Errorf("%s: %d", missing, got.status)
		}
		checkReads(t, paneOf(got.body), "No such incident", "Go to Needs attention")
	}
	for _, missing := range []string{"/ui/incidents/99/disable", "/ui/incidents/abc/disable", path + "/nonsense"} {
		if got := o.post(missing, url.Values{}); got.status != 404 {
			t.Errorf("POST %s: %d", missing, got.status)
		}
	}
}

func TestAnIncidentsPageReloadsWhole(t *testing.T) {
	_, o, _, path := leaked(t)
	for _, at := range []string{path, path + "/disable"} {
		whole := o.get(at)
		if whole.status != 200 || !strings.Contains(whole.body, `<main id="pane"`) || !strings.Contains(whole.body, `aria-label="Sections"`) || strings.Count(whole.body, "<h1") != 1 {
			t.Errorf("%s: %d, not a whole page", at, whole.status)
		}
		if got := strings.Count(whole.body, `aria-current="page"`); got != 2 {
			t.Errorf("%s: %d current items, want the rail's and the row", at, got)
		}
		pane := o.do("GET", at, nil, "HX-Request", "true", "HX-Target", "pane").body
		if !strings.HasPrefix(pane, "<title>") || strings.Contains(pane, "<main") || !strings.Contains(pane, "<h1") {
			t.Errorf("%s: pane fragment %q", at, pane)
		}
	}
}

// A resolved incident's steps no longer speak of the incident staying open.
func TestAResolvedIncidentSaysWhatCanStillBeDone(t *testing.T) {
	d, o, _, path := leaked(t)
	d.resolve(1, "confirmed")
	page := o.get(path).body
	checkReads(t, stepNamed(t, page, "Contain it"), "The key can still be used")
	checkReads(t, stepNamed(t, page, "Replace the secret"), "The key can still be used")
	for _, step := range []string{"Contain it", "Replace the secret"} {
		if said := readable(stepNamed(t, page, step)); strings.Contains(said, "stays open") || strings.Contains(said, "resolves the incident") {
			t.Errorf("%s: %s", step, said)
		}
	}
}

// With no GeoIP database and addresses withheld, as on a fresh install, the
// program is all that is known of where a request came from.
func TestAnIncidentPaneNamesTheProgramWhenItIsAllThatIsKnownOfTheOrigin(t *testing.T) {
	for client, want := range map[string]string{
		"python-requests/2": "The request came from a program calling itself python-requests/2.",
		"none":              "The request came from a program that did not name itself.",
	} {
		d := serveDashboard(t)
		d.upstream("openai")
		k := d.key("web", "openai", safePolicy)
		d.fire(k.Key.ID, "new_client", store.SeverityMedium, time.Minute, store.Evidence{Client: client, Observed: "new client " + client})
		pane := paneOf(d.operator().get("/ui/incidents/1").body)
		checkReads(t, pane, want)
		if strings.Contains(readable(pane), "from from") {
			t.Errorf("client %q: %s", client, readable(pane))
		}
	}
}
