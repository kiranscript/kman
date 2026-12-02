package dashboard

import (
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// firedCanary is an install with a canary that was used, and the incident that
// opened.
func firedCanary(t *testing.T) (d *live, o *signedIn, id string, incident int64) {
	t.Helper()
	d = serveDashboard(t)
	made, err := d.svc.CreateCanary(d.asOwner(t.Context()), admin.CreateCanaryRequest{Name: "decoy", Planted: "the deploy repo's .env",
		Tags: []string{"team:web"}, Ignore: []string{"192.0.2.0/24"}})
	if err != nil {
		t.Fatal(err)
	}
	id = made.Canary.ID
	incident = d.useCanary(id, store.Evidence{Country: "NL", Client: "curl/8"}).ID
	return d, d.operator(), id, incident
}

func (d *live) canaryState(id string) string {
	d.t.Helper()
	c, err := d.svc.GetCanary(d.asOwner(d.t.Context()), admin.CanaryRef{ID: id})
	if err != nil {
		d.t.Fatal(err)
	}
	return c.State
}

func (d *live) incidentState(id int64) string {
	d.t.Helper()
	i, err := d.svc.GetIncident(d.asOwner(d.t.Context()), admin.IncidentRef{ID: id})
	if err != nil {
		d.t.Fatal(err)
	}
	return i.State
}

func offersOn(pane, id string) []string {
	var out []string
	for _, action := range []string{"enable", "disable", "rotate", "reset", "revoke"} {
		if strings.Contains(pane, `href="/ui/keys/`+id+"/"+action+`"`) {
			out = append(out, action)
		}
	}
	return out
}

func TestACanarysPageSaysHowItStandsAndWhatItRecorded(t *testing.T) {
	d := serveDashboard(t)
	armed := d.canary("quiet", "a wiki page").Canary.ID
	pane := paneOf(d.operator().get("/ui/keys/" + armed).body)
	checkReads(t, pane, "quiet", "Armed", "Armed: its next use raises a critical alert", "Planted at a wiki page", "Uses counted 0", "Ignore list Empty",
		"Tags None", "kman canary show "+armed)
	if got := offersOn(pane, armed); !slices.Equal(got, []string{"revoke"}) {
		t.Errorf("an armed canary offers %v", got)
	}

	_, o, id, incident := firedCanary(t)
	pane = paneOf(o.get("/ui/keys/" + id).body)
	checkReads(t, pane, "Fired", "Somebody read the place it is planted", "Open incident "+strconv.FormatInt(incident, 10),
		"Arming it again does not resolve the incident", "Planted at the deploy repo's .env", "Uses counted 1", "First use since armed", "Last used",
		"Last from NL · curl/8", "Ignore list 192.0.2.0/24", "Tags team:web")
	if got := offersOn(pane, id); !slices.Equal(got, []string{"reset", "revoke"}) {
		t.Errorf("a fired canary offers %v", got)
	}
}

func TestArmingACanaryAgainLeavesItsIncidentOpen(t *testing.T) {
	d, o, id, incident := firedCanary(t)
	before := d.actions()
	path := "/ui/keys/" + id + "/reset"
	c := confirmationOn(o.get(path).body)
	checkReads(t, c, "Arm decoy again?", "Its next use raises a critical alert", "once nobody else can read the place",
		"Incident "+strconv.FormatInt(incident, 10)+" stays open: resolve it on its page", "What it recorded of its use stays",
		"kman canary reset "+id)
	changed(t, act(t, o, path), "/ui/keys/"+id, "Canary armed again", "Armed")
	if got := d.canaryState(id); got != "armed" {
		t.Errorf("state %s", got)
	}
	if got := d.incidentState(incident); got != admin.IncidentOpen {
		t.Errorf("incident %s", got)
	}
	if got := newActions(d, before); !slices.Equal(got, []string{"owner canary.reset"}) {
		t.Errorf("audit %v", got)
	}
	pane := paneOf(o.get("/ui/keys/" + id).body)
	if got := offersOn(pane, id); !slices.Equal(got, []string{"revoke"}) {
		t.Errorf("armed again, it offers %v", got)
	}
	if confirmationOn(o.get(path).body) != "" {
		t.Error("an armed canary can be armed again")
	}
}

func TestResolvingACanarysIncidentDoesNotArmItAndSaysSo(t *testing.T) {
	d, o, id, incident := firedCanary(t)
	d.resolve(incident, "confirmed")
	pane := paneOf(o.get("/ui/keys/" + id).body)
	checkReads(t, pane, "Fired", "Resolving an incident does not arm it again")
	if got := d.canaryState(id); got != "fired" {
		t.Errorf("state %s", got)
	}
	// The incident's page leads to arming it again, and shows the command.
	page := paneOf(o.get(incidentPath(incident)).body)
	if !strings.Contains(page, `href="/ui/keys/`+id+`/reset"`) {
		t.Errorf("the incident does not offer to arm the canary again: %s", readable(page))
	}
	checkReads(t, page, "stays fired until you arm it again", "kman canary reset "+id)
}

func TestRevokingACanaryEndsItForGood(t *testing.T) {
	d, o, id, incident := firedCanary(t)
	before := d.actions()
	path := "/ui/keys/" + id + "/revoke"
	c := confirmationOn(o.get(path).body)
	checkReads(t, c, "Revoke the canary decoy?", "raises nothing", "Resolves incident", "A revoked canary can never be armed again",
		"kman key revoke "+id+" --incident "+strconv.FormatInt(incident, 10))
	if strings.Contains(readable(c), "Apps that use it") {
		t.Errorf("a canary is worded as a key: %s", readable(c))
	}
	got := act(t, o, path, "confirm_name", "wrong")
	if got.status != 400 || d.canaryState(id) != "fired" {
		t.Fatalf("the wrong name: %d, %s", got.status, d.canaryState(id))
	}
	changed(t, act(t, o, path, "confirm_name", "decoy"), "/ui/keys/"+id, "Canary revoked", "Revoked")
	if got := d.canaryState(id); got != "revoked" {
		t.Errorf("state %s", got)
	}
	if got := newActions(d, before); !slices.Contains(got, "owner key.revoke") {
		t.Errorf("audit %v", got)
	}
	pane := paneOf(o.get("/ui/keys/" + id).body)
	checkReads(t, pane, "Revoked: it raises nothing")
	if got := offersOn(pane, id); got != nil {
		t.Errorf("a revoked canary offers %v", got)
	}
	// Arming it from a page left open says why not.
	refused := o.post("/ui/keys/"+id+"/reset", url.Values{})
	if refused.status != 409 {
		t.Errorf("arming a revoked canary: %d", refused.status)
	}
	checkReads(t, refused.body, "That was not done", "cannot be armed again")
}
