package dashboard

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// unpricedRequest is a request refused because kman had no price for the model.
func unpricedRequest(key, model string, ago time.Duration) store.EventRow {
	e := aRefusal(key, "unknown_model_price", ago)
	e.Model = model
	return e
}

// someUnpriced is an install whose capped keys asked for two models with no
// price, and for two that have one by now.
func someUnpriced(d *live) (web, worker string) {
	d.upstream("openai")
	web = d.key("web", "openai", safePolicy).Key.ID
	worker = d.key("worker", "openai", safePolicy).Key.ID
	d.record(unpricedRequest(web, "gpt-9-turbo", 3*time.Hour), unpricedRequest(worker, "gpt-9-turbo", 2*time.Hour),
		unpricedRequest(web, "gpt-5.4", time.Hour), unpricedRequest(web, "ft:mine/model", 30*time.Minute),
		unpricedRequest(web, "o9-mini", time.Minute))
	price, most := int64(1_000_000), int64(1000)
	if _, err := d.svc.SetPriceOverride(d.asOwner(d.t.Context()), admin.PriceOverrideSet{Model: "ft:mine/model", Upstream: "openai", InputMicro: &price, OutputMicro: &price, MaxOutput: &most}); err != nil {
		d.t.Fatal(err)
	}
	return web, worker
}

const setPrice = "kman price set gpt-9-turbo --upstream openai --input '<dollars>' --output '<dollars>' --max-output '<tokens>'"

func TestNeedsAttentionListsModelsWithoutAPrice(t *testing.T) {
	d := serveDashboard(t)
	d.channel("ops", "")
	web, worker := someUnpriced(d)
	risky := d.key("open", "openai", `{}`).Key.ID
	d.fire(web, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))
	d.resolve(1, "confirmed")
	o := d.operator()

	page := o.get("/ui/").body
	checkRows(t, page,
		[]string{"all-clear", "No open incident"},
		[]string{"group-risk", "Keys at risk"},
		[]string{"key-" + risky, "open"},
		[]string{"group-prices", "Models without a price"},
		[]string{"prices", "2 models", "o9-mini, gpt-9-turbo"},
		[]string{"group-resolved", "Recently resolved"},
		[]string{"incident-1", "web"},
	)
	if !strings.Contains(page, `href="/ui/prices"`) {
		t.Error("no way to the models")
	}
	checkReads(t, paneOf(page), "2 models have no price", "Set their prices")

	pane := paneOf(o.get("/ui/prices").body)
	checkReads(t, pane, "Models without a price", "refuses", "spend cap", "The dashboard does not set prices",
		"gpt-9-turbo", "2 requests refused", "openai", "web", "worker", setPrice,
		"kman price set o9-mini --upstream openai", "1 request refused")
	// The keys are set out as a sentence has them.
	if !strings.Contains(pane, "</a>, <a ") || !strings.Contains(pane, "</a>.</p>") {
		t.Errorf("the sentence that names the keys is spaced apart: %s", pane)
	}
	for _, id := range []string{web, worker} {
		if !strings.Contains(pane, `href="/ui/keys/`+id+`"`) {
			t.Errorf("no link to key %s", id)
		}
	}
	if said := readable(pane); strings.Contains(said, "gpt-5.4") || strings.Contains(said, "ft:mine") {
		t.Errorf("a model with a price is listed: %s", said)
	}
	if strings.Contains(pane, "hx-post") {
		t.Error("the dashboard offers to set a price")
	}

	// The command shown, with its three values filled in, gives the model its
	// price, and it leaves the list.
	filled := strings.NewReplacer("--input '<dollars>'", "--input 2.50", "--output '<dollars>'", "--output 10", "'<tokens>'", "4096").Replace(setPrice)
	d.runShown(t, filled, "")
	pane = paneOf(o.get("/ui/prices").body)
	if said := readable(pane); strings.Contains(said, "gpt-9-turbo") || !strings.Contains(said, "o9-mini") {
		t.Errorf("after setting its price: %s", said)
	}
	checkReads(t, paneOf(o.get("/ui/").body), "1 model has no price")
}

func TestAModelNameKmanDoesNotRepeatHasNoCommand(t *testing.T) {
	d := serveDashboard(t)
	d.channel("ops", "")
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	d.record(unpricedRequest(k, "", time.Minute))
	o := d.operator()
	checkRows(t, o.get("/ui/").body,
		[]string{"all-clear", "No open incident"},
		[]string{"group-prices"},
		[]string{"prices", "1 model", "a name kman does not keep"})
	pane := paneOf(o.get("/ui/prices").body)
	checkReads(t, pane, "A name kman does not keep", "1 request refused", "kman events --code unknown_model_price")
	if strings.Contains(readable(pane), "kman price set") {
		t.Error("a command for no model")
	}
}

func TestOldPriceDataIsNoted(t *testing.T) {
	d := serveDashboard(t)
	d.priceAge = 73 * 24 * time.Hour
	d.upstream("openai")
	d.key("web", "openai", safePolicy)
	d.channel("ops", "")
	o := d.operator()
	page := o.get("/ui/").body
	checkRows(t, page,
		[]string{"all-clear", "Nothing needs attention"},
		[]string{"stale-prices", "Price data is 73 days old", "Upgrade kman"})
	checkReads(t, paneOf(page), "Price data is 73 days old", "Upgrade kman", "spend caps still hold")

	d.priceAge = 10 * 24 * time.Hour
	if got := readable(o.get("/ui/").body); strings.Contains(got, "Price data") {
		t.Errorf("fresh data is noted: %s", got)
	}
	nothing := paneOf(o.get("/ui/prices").body)
	checkReads(t, nothing, "Every model your keys have asked for has a price")
}

// scanCounter counts the readings of the stored refusals of unpriced models.
type scanCounter struct {
	dashboardAdmin
	scans *atomic.Int64
}

func (c scanCounter) Events(ctx context.Context, q admin.EventQuery) (admin.EventPage, error) {
	if q.Code == unpricedCode {
		c.scans.Add(1)
	}
	return c.dashboardAdmin.Events(ctx, q)
}

// Finding those refusals reads through the stored events, which a busy install
// holds many of. Needs attention is on every open page, so they are searched
// for once, and after that only the events that are new are looked at.
func TestTheRefusalsOfUnpricedModelsAreSearchedForOnceAndThenOnlyNewEventsAreLookedAt(t *testing.T) {
	var scans atomic.Int64
	d := serveDashboard(t, func(s *Server) { s.auth = scanCounter{s.auth, &scans} })
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	d.record(unpricedRequest(k, "gpt-9-turbo", time.Minute))
	o := d.operator()
	for range 3 {
		checkReads(t, o.get("/ui/").body, "gpt-9-turbo")
		checkReads(t, o.get("/ui/prices").body, "gpt-9-turbo", "web")
	}
	if got := scans.Load(); got != 1 {
		t.Errorf("%d readings of unchanged events, want 1", got)
	}
	// A change that brings no event reads nothing again, and what it changes
	// still shows: the key's new name, and a price that was set.
	name := "renamed"
	if _, err := d.svc.UpdateKey(d.asOwner(t.Context()), admin.KeyUpdate{ID: k, Name: &name}); err != nil {
		t.Fatal(err)
	}
	checkReads(t, o.get("/ui/prices").body, "renamed")
	price, most := int64(1_000_000), int64(1000)
	if _, err := d.svc.SetPriceOverride(d.asOwner(t.Context()), admin.PriceOverrideSet{Model: "gpt-9-turbo", InputMicro: &price, OutputMicro: &price, MaxOutput: &most}); err != nil {
		t.Fatal(err)
	}
	checkReads(t, o.get("/ui/prices").body, "Every model your keys have asked for has a price")
	if got := scans.Load(); got != 1 {
		t.Errorf("%d readings after changes with no event, want 1", got)
	}
	d.record(unpricedRequest(k, "o9-mini", time.Second), aRequest(k, 0))
	checkReads(t, o.get("/ui/prices").body, "o9-mini")
	if got := scans.Load(); got != 1 {
		t.Errorf("%d searches of all the events after a new event, want 1", got)
	}
	// The refusals found before are kept, and one that is priced by now is not
	// shown.
	checkReads(t, o.get("/ui/prices").body, "o9-mini")
}

// A burst of events between two readings is looked through page by page; one
// too large for that is searched for among all the events, and either way no
// refusal is missed.
func TestRefusalsAmongManyNewEventsAreNotMissed(t *testing.T) {
	for _, c := range []struct {
		name    string
		events  int
		scanned int64 // searches among all the events, the first included
	}{{"a burst of a few pages", 3 * newEventsAtOnce, 1}, {"a flood", newEventsAtOnce*newEventPages + 10, 2}} {
		t.Run(c.name, func(t *testing.T) {
			var scans atomic.Int64
			d := serveDashboard(t, func(s *Server) { s.auth = scanCounter{s.auth, &scans} })
			d.upstream("openai")
			k := d.key("web", "openai", safePolicy).Key.ID
			d.record(unpricedRequest(k, "gpt-9-turbo", time.Hour))
			o := d.operator()
			checkReads(t, o.get("/ui/prices").body, "gpt-9-turbo")
			// The oldest of the new events is the refusal.
			burst := []store.EventRow{unpricedRequest(k, "o9-mini", time.Minute)}
			for range c.events - 1 {
				burst = append(burst, aRequest(k, 0))
			}
			d.record(burst...)
			checkReads(t, o.get("/ui/prices").body, "gpt-9-turbo", "o9-mini")
			if got := scans.Load(); got != c.scanned {
				t.Errorf("%d searches among all the events, want %d", got, c.scanned)
			}
		})
	}
}
