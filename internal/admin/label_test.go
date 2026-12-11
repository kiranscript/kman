package admin_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

func TestAKeyIsCalledByItsNameElseWhereItWasPlantedElseItsID(t *testing.T) {
	long := "the shared drive, under finance/2026/quarterly reports/old/keys.txt, second line"
	for _, c := range []struct{ name, planted, want string }{
		{"decoy", "the wiki", "decoy"},
		{"", "the deploy repo's .env", "the deploy repo's .env"},
		{"", "", "Bb26HeOy"},
		{"web", "", "web"},
		// A label is a heading and a table's column: the whole text is shown
		// where the place itself is.
		{"", long, "the shared drive, under finance/2026/quarterly reports/old/k…"},
		{"", strings.Repeat("é", 60), strings.Repeat("é", 60)},
	} {
		if got := admin.KeyLabel(c.name, c.planted, "Bb26HeOy"); got != c.want {
			t.Errorf("KeyLabel(%q, %q) = %q, want %q", c.name, c.planted, got, c.want)
		}
	}
}

func TestALiveRequestOfACanarySaysWhereItWasPlanted(t *testing.T) {
	in := newInstall(t)
	c := in.createCanary(t, admin.CreateCanaryRequest{Planted: "the wiki"}).Canary
	bus := in.withBus(t, events.Options{})
	stream := openStream(t, in, admin.EventStreamQuery{})
	bus.Emit(newEvent(c.ID, events.KindBlocked, "invalid_key"))
	if e := <-stream.Events(); e.KeyLabel() != "the wiki" {
		t.Errorf("a live event is called %q: %+v", e.KeyLabel(), e)
	}
}

// Whatever names a canary's incident or request can say where it was planted.
func TestACanarysIncidentsAndRequestsSayWhereItWasPlanted(t *testing.T) {
	in := newInstall(t)
	c := in.createCanary(t, admin.CreateCanaryRequest{Planted: "the wiki"}).Canary
	in.detect(t, c.ID, "canary", store.SeverityCritical, store.Evidence{})
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: t0, Kind: "blocked", KeyID: c.ID, Status: 401, BlockedCode: "invalid_key"}})
	}); err != nil {
		t.Fatal(err)
	}
	if got := c.Label(); got != "the wiki" {
		t.Errorf("the canary is called %q", got)
	}
	list, err := in.svc.ListIncidents(as("owner"), admin.IncidentQuery{})
	if err != nil || len(list.Incidents) != 1 {
		t.Fatalf("ListIncidents = %+v, %v", list, err)
	}
	if i := list.Incidents[0]; i.Planted != "the wiki" || i.KeyLabel() != "the wiki" {
		t.Errorf("listed: planted %q, label %q", i.Planted, i.KeyLabel())
	}
	one, err := in.svc.GetIncident(as("owner"), admin.IncidentRef{ID: 1})
	if err != nil || one.KeyLabel() != "the wiki" {
		t.Errorf("GetIncident: label %q, %v", one.KeyLabel(), err)
	}
	page, err := in.svc.Events(as("owner"), admin.EventQuery{})
	if err != nil || len(page.Events) != 1 {
		t.Fatalf("Events = %+v, %v", page, err)
	}
	if e := page.Events[0]; e.Planted != "the wiki" || e.KeyLabel() != "the wiki" {
		t.Errorf("event: planted %q, label %q", e.Planted, e.KeyLabel())
	}
}
