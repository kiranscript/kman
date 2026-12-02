package dashboard

// The 100 ms bar of #153: every page and fragment against a seeded week of
// busy traffic, in the real store (700,000 events, 200,000 of them one key's).
// KMAN_PERF=1 go test -v -run PageRenderTimes ./internal/dashboard runs it and
// prints the numbers and asserts nothing; without KMAN_PERF it is skipped.
// TestBusyKeyPageIsUnderTheBudget gates the page of the busiest key (#175).

import (
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// aBusyWeek seeds keys and a week of requests: busy has `busy` requests and
// the other keys share `others`.
func aBusyWeek(t *testing.T, d *live, busy, others int) (busyKey string, pages []string) {
	t.Helper()
	pages = unreadablePages(d)
	var keys []string
	for i := range 19 {
		keys = append(keys, d.key("app-"+strconv.Itoa(i), "openai", safePolicy).Key.ID)
	}
	busyKey = pages[4][len("/ui/keys/"):]
	rng := rand.New(rand.NewPCG(1, 2))
	clients := make([]string, 12)
	for i := range clients {
		clients[i] = "client-" + strconv.Itoa(i) + "/" + strconv.Itoa(1+i%5)
	}
	countries := []string{"US", "DE", "FR", "SG", "NL", "GB", "JP", "BR", "IN", "CA"}
	now := time.Now()
	row := func(key string) store.EventRow {
		ip := fmt.Sprintf("198.51.%d.%d", rng.IntN(100), rng.IntN(250)+1)
		c := rng.IntN(len(countries))
		e := store.EventRow{Time: now.Add(-time.Duration(rng.Int64N(int64(7 * 24 * time.Hour)))), Kind: "request", KeyID: key, ClientIP: ip,
			Country: countries[c], ASN: int64(64500 + c*3 + rng.IntN(3)), ASOrg: "Net " + strconv.Itoa(c*3),
			Client: clients[rng.IntN(len(clients))], Operation: "POST /v1/chat/completions", Model: "gpt-5.4", Status: 200, UpstreamID: "", LatencyMS: 300,
			TokensIn: 500, TokensOut: 200, CostMicro: 1200, CostKnown: true}
		if rng.IntN(50) == 0 {
			e.Kind, e.Status, e.BlockedCode = "blocked", 403, "address_not_allowed"
		}
		return e
	}
	seed := func(key string, n int) {
		for n > 0 {
			batch := min(n, 5000)
			rows := make([]store.EventRow, batch)
			for i := range rows {
				rows[i] = row(key)
			}
			slices.SortFunc(rows, func(a, b store.EventRow) int { return a.Time.Compare(b.Time) })
			if err := d.db.Do(t.Context(), func(tx *store.Tx) error { return tx.AddEvents(rows) }); err != nil {
				t.Fatal(err)
			}
			n -= batch
		}
	}
	seed(busyKey, busy)
	for _, k := range keys {
		seed(k, others/len(keys))
	}
	// Requests refused for want of a price, and a long audit log.
	refused := make([]store.EventRow, 300)
	for i := range refused {
		refused[i] = row(keys[i%len(keys)])
		refused[i].Kind, refused[i].Status, refused[i].BlockedCode, refused[i].Model = "blocked", 403, unpricedCode, "model-"+strconv.Itoa(i%25)
	}
	if err := d.db.Do(t.Context(), func(tx *store.Tx) error {
		if err := tx.AddEvents(refused); err != nil {
			return err
		}
		for i := range 20_000 {
			if _, err := tx.AppendAudit(store.AuditEntry{TS: now.Add(-time.Duration(i) * time.Minute), Actor: "owner", Action: "key.update", TargetKind: "key", TargetID: keys[i%len(keys)],
				BeforeJSON: `{"note":"a"}`, AfterJSON: `{"note":"b"}`}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// Incidents of a dozen keys.
	for _, k := range keys[:12] {
		d.fire(k, "new_country", store.SeverityHigh, time.Duration(rng.IntN(600))*time.Minute, newCountry("SG"))
	}
	return busyKey, pages
}

func TestPageRenderTimesOnABusyWeek(t *testing.T) {
	if os.Getenv("KMAN_PERF") == "" {
		t.Skip("KMAN_PERF=1 measures it")
	}
	busy, others := 200_000, 500_000
	d := serveDashboard(t)
	start := time.Now()
	busyKey, pages := aBusyWeek(t, d, busy, others)
	t.Logf("seeded %d events in %v", busy+others, time.Since(start).Round(time.Second))
	o := d.operator()
	type reading struct {
		page, fragment string
		ms, first      float64
	}
	var all []reading
	for _, path := range pages {
		for _, fragment := range []string{"", paneTarget, workspaceTarget} {
			var runs []float64
			var first float64
			for i := range 6 {
				if path == "/ui/" || path == "/ui/prices" {
					d.record(aRequest(busyKey, 0)) // a new event, as live traffic brings
				}
				at := time.Now()
				a := get(o, path, fragment)
				ms := float64(time.Since(at).Microseconds()) / 1000
				if a.status != 200 {
					t.Fatalf("%s: %d", path, a.status)
				}
				if i == 0 {
					first = ms
				} else {
					runs = append(runs, ms)
				}
			}
			slices.Sort(runs)
			all = append(all, reading{path, fragment, runs[len(runs)/2], first})
		}
	}
	// What a live page is sent when the install changes.
	ui := d.dashboard()
	ctx := d.asOwner(t.Context())
	for _, u := range []struct {
		name string
		read func() ([]update, error)
	}{
		{"live: Needs attention", func() ([]update, error) { return ui.attentionUpdates(ctx, "/ui/") }},
		{"live: Keys", func() ([]update, error) { return ui.keysUpdates(ctx, "/ui/keys") }},
		{"live: the busy key's page", func() ([]update, error) { return ui.keysUpdates(ctx, pages[4]) }},
		{"live: Upstreams", func() ([]update, error) { return ui.upstreamsUpdates(ctx, "/ui/upstreams") }},
	} {
		var runs []float64
		for range 5 {
			d.record(aRequest(busyKey, 0))
			at := time.Now()
			if _, err := u.read(); err != nil {
				t.Fatal(err)
			}
			runs = append(runs, float64(time.Since(at).Microseconds())/1000)
		}
		slices.Sort(runs)
		all = append(all, reading{u.name, "", runs[len(runs)/2], runs[0]})
	}
	for _, r := range all {
		mark := ""
		if r.ms > 100 || r.first > 100 {
			mark = "  OVER"
		}
		t.Logf("%-40s %-10s %7.1f ms (first %7.1f)%s", r.page, r.fragment, r.ms, r.first, mark)
	}
}

// A key with 200,000 requests in a week has its page, pane, workspace and live
// update in under 100 ms (#175): who called it comes from the hours of a week,
// not from grouping every request. Like the measurement above it needs KMAN_PERF=1.
func TestBusyKeyPageIsUnderTheBudget(t *testing.T) {
	if os.Getenv("KMAN_PERF") == "" {
		t.Skip("KMAN_PERF=1 measures it")
	}
	d := serveDashboard(t)
	busyKey, pages := aBusyWeek(t, d, 200_000, 100_000)
	o := d.operator()
	median := func(read func()) float64 {
		var runs []float64
		for range 7 {
			d.record(aRequest(busyKey, 0)) // a new event, as live traffic brings
			at := time.Now()
			read()
			runs = append(runs, float64(time.Since(at).Microseconds())/1000)
		}
		slices.Sort(runs)
		return runs[len(runs)/2]
	}
	for _, fragment := range []string{"", paneTarget, workspaceTarget} {
		ms := median(func() {
			if a := get(o, pages[4], fragment); a.status != 200 {
				t.Fatalf("%s: %d", pages[4], a.status)
			}
		})
		t.Logf("the busy key's page %-10s %6.1f ms", fragment, ms)
		if ms > 100 {
			t.Errorf("the busy key's page %q took %.1f ms, over the 100 ms bar", fragment, ms)
		}
	}
	ui, ctx := d.dashboard(), d.asOwner(t.Context())
	ms := median(func() {
		if _, err := ui.keysUpdates(ctx, pages[4]); err != nil {
			t.Fatal(err)
		}
	})
	t.Logf("the busy key's live update %6.1f ms", ms)
	if ms > 100 {
		t.Errorf("the busy key's live update took %.1f ms, over the 100 ms bar", ms)
	}
}
