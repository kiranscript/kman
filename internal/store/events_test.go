package store_test

import (
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

func TestEventsAreStoredWithEveryFieldAndReadBackBySince(t *testing.T) {
	s := open(t)
	ts := time.Date(2026, 11, 11, 10, 30, 15, 123_000_000, time.UTC)
	want := store.EventRow{
		Time: ts, Kind: "request", KeyID: "abcd1234", ClientIP: "203.0.113.7", Country: "DE", ASN: 3320, Client: "openai-python/3",
		UpstreamID: "up_1", Model: "gpt-5.4", Operation: "POST /v1/chat/completions",
		Status: 200, LatencyMS: 812, ReqBytes: 1200, RespBytes: 5400,
		TokensIn: 10, TokensOut: 20, TokensCached: 3, TokensCacheWrite: 4, TokensAudioIn: 5, TokensAudioOut: 6,
		CostMicro: 1234, CostKnown: true, CostEstimated: true,
	}
	blocked := store.EventRow{Time: ts.Add(time.Second), Kind: "blocked", ClientIP: "198.51.100.1", Client: "curl/8", Status: 401, BlockedCode: "invalid_key"}
	do(t, s, func(tx *store.Tx) error { return tx.AddEvents([]store.EventRow{want, blocked}) })

	var got []store.EventRow
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, err = tx.EventsSince(ts)
		return err
	})
	if len(got) != 2 || got[0] != want || got[1] != blocked {
		t.Fatalf("EventsSince =\n%+v\nwant\n%+v\n%+v", got, want, blocked)
	}
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, err = tx.EventsSince(ts.Add(time.Second))
		return err
	})
	if len(got) != 1 || got[0].Kind != "blocked" {
		t.Fatalf("EventsSince(later) = %+v, want only the blocked event", got)
	}
}

func TestAnUnknownCostIsStoredAsNoCostNotZero(t *testing.T) {
	s := open(t)
	ts := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	do(t, s, func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			{Time: ts, Kind: "request", KeyID: "abcd1234", Status: 200, CostKnown: false},
			{Time: ts, Kind: "request", KeyID: "abcd1234", Status: 200, CostKnown: true, CostMicro: 0},
		})
	})
	var got []store.EventRow
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, err = tx.EventsSince(ts)
		return err
	})
	if len(got) != 2 || got[0].CostKnown || !got[1].CostKnown {
		t.Fatalf("got %+v, want the first cost unknown and the second a known zero", got)
	}
}

func TestUsageHourlyIsIncrementedWithEachBatch(t *testing.T) {
	s := open(t)
	h10 := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	h11 := h10.Add(time.Hour)
	batch1 := []store.EventRow{
		{Time: h10.Add(5 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, TokensIn: 10, TokensOut: 20, CostMicro: 100, CostKnown: true},
		{Time: h10.Add(6 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 429, CostKnown: true},
		{Time: h10.Add(7 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 502},
		{Time: h10.Add(8 * time.Minute), Kind: "blocked", KeyID: "kkkk1111", Status: 403, BlockedCode: "key_disabled"},
		{Time: h10.Add(9 * time.Minute), Kind: "blocked", Status: 401, BlockedCode: "invalid_key"}, // no key: no usage row
		{Time: h11.Add(time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, TokensIn: 1, CostMicro: 7, CostKnown: true},
		{Time: h10.Add(time.Minute), Kind: "request", KeyID: "kkkk2222", Status: 200, CostMicro: 5, CostKnown: true},
	}
	batch2 := []store.EventRow{
		{Time: h10.Add(30 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, TokensIn: 5, TokensOut: 5, CostMicro: 50, CostKnown: true},
	}
	do(t, s, func(tx *store.Tx) error { return tx.AddEvents(batch1) })
	do(t, s, func(tx *store.Tx) error { return tx.AddEvents(batch2) })

	var got []store.UsageRow
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, err = tx.UsageSince(h10)
		return err
	})
	want := []store.UsageRow{
		{KeyID: "kkkk1111", Hour: h10, Requests: 4, Blocked: 1, Errors4xx: 1, Errors5xx: 1, TokensIn: 15, TokensOut: 25, CostMicro: 150, Unmetered: 1},
		{KeyID: "kkkk1111", Hour: h11, Requests: 1, TokensIn: 1, CostMicro: 7},
		{KeyID: "kkkk2222", Hour: h10, Requests: 1, CostMicro: 5},
	}
	if len(got) != len(want) {
		t.Fatalf("UsageSince = %+v\nwant %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("row %d = %+v\nwant   %+v", i, got[i], want[i])
		}
	}
}

func TestABatchIsOneTransaction(t *testing.T) {
	s := open(t)
	ts := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	// A kind the schema refuses fails the whole batch, events and usage alike.
	err := s.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			{Time: ts, Kind: "request", KeyID: "kkkk1111", Status: 200},
			{Time: ts, Kind: "nonsense", KeyID: "kkkk1111"},
		})
	})
	if err == nil {
		t.Fatal("AddEvents accepted an event of an unknown kind")
	}
	var ev []store.EventRow
	var use []store.UsageRow
	do(t, s, func(tx *store.Tx) (err error) {
		if ev, err = tx.EventsSince(ts); err != nil {
			return err
		}
		use, err = tx.UsageSince(ts)
		return err
	})
	if len(ev) != 0 || len(use) != 0 {
		t.Fatalf("a failed batch left %d events and %d usage rows", len(ev), len(use))
	}
}

func TestLastUsedIsTheLatestHourWithAForwardedRequest(t *testing.T) {
	s := open(t)
	d := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	do(t, s, func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			{Time: d.Add(3*time.Hour + 20*time.Minute), Kind: "request", KeyID: "aaaaaaaa", Status: 200},
			{Time: d.Add(5*time.Hour + 5*time.Minute), Kind: "session", KeyID: "aaaaaaaa", Status: 200},
			{Time: d.Add(9 * time.Hour), Kind: "blocked", KeyID: "aaaaaaaa", Status: 403, BlockedCode: "address_not_allowed"}, // an attempt, not a use
			{Time: d.Add(48 * time.Hour), Kind: "request", KeyID: "bbbbbbbb", Status: 502},
			{Time: d.Add(72 * time.Hour), Kind: "blocked", KeyID: "cccccccc", Status: 403, BlockedCode: "invalid_key"},
			{Time: d.Add(80 * time.Hour), Kind: "request", Status: 200}, // no key
		})
	})
	var got map[string]time.Time
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, err = tx.LastUsed()
		return err
	})
	want := map[string]time.Time{"aaaaaaaa": d.Add(5 * time.Hour), "bbbbbbbb": d.Add(48 * time.Hour)}
	if len(got) != len(want) || !got["aaaaaaaa"].Equal(want["aaaaaaaa"]) || !got["bbbbbbbb"].Equal(want["bbbbbbbb"]) {
		t.Errorf("LastUsed = %v, want %v (the start of the latest hour with a forwarded request; blocked attempts do not count)", got, want)
	}
}

func TestAKeyIsGroupedByTheAddressesItWasUsedFrom(t *testing.T) {
	s := open(t)
	t0 := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	ev := func(at time.Duration, key, kind, ip string, cost int64, known bool) store.EventRow {
		return store.EventRow{Time: t0.Add(at), Kind: kind, KeyID: key, ClientIP: ip, Country: "DE", ASN: 3320, Status: 200, CostMicro: cost, CostKnown: known}
	}
	do(t, s, func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			ev(0, "k1", "request", "203.0.113.7", 1000, true),
			ev(time.Minute, "k1", "request", "203.0.113.7", 0, false), // forwarded, cost unknown
			ev(2*time.Minute, "k1", "blocked", "203.0.113.7", 0, false),
			ev(3*time.Minute, "k1", "request", "198.51.100.9", 500, true),
			ev(4*time.Minute, "k1", "request", "", 700, true),          // the Unix socket: no address
			ev(5*time.Minute, "k2", "request", "192.0.2.1", 900, true), // another key
		})
	})
	var got []store.ClientRow
	var total int
	do(t, s, func(tx *store.Tx) error {
		var err error
		got, total, err = tx.KeyClients("k1", 10)
		return err
	})
	if total != 2 || len(got) != 2 {
		t.Fatalf("KeyClients = %d rows of %d, want 2 of 2: %+v", len(got), total, got)
	}
	// The most recently seen address first.
	if got[0].IP != "198.51.100.9" || got[1].IP != "203.0.113.7" {
		t.Fatalf("order = %s, %s", got[0].IP, got[1].IP)
	}
	a := got[1]
	if a.Requests != 2 || a.Blocked != 1 || a.CostMicro != 1000 || a.Unmetered != 1 || a.Country != "DE" || a.ASN != 3320 ||
		!a.FirstSeen.Equal(t0) || !a.LastSeen.Equal(t0.Add(2*time.Minute)) {
		t.Fatalf("203.0.113.7 = %+v", a)
	}

	do(t, s, func(tx *store.Tx) error {
		var err error
		got, total, err = tx.KeyClients("k1", 1)
		return err
	})
	if len(got) != 1 || total != 2 {
		t.Fatalf("with a limit of 1: %d rows of %d, want 1 of 2", len(got), total)
	}
}

// listFixture is a store holding two keys and five events, the oldest first:
// two of my-app's forwarded and one refused, a refusal with no key, and a
// realtime session of the other key.
func listFixture(t *testing.T) (*store.Store, time.Time) {
	t.Helper()
	s := open(t)
	t0 := time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC)
	do(t, s, func(tx *store.Tx) error {
		if _, err := tx.CreateKey(store.VirtualKey{ID: "kkkk1111", Name: "my-app", PolicyVersion: 1, CreatedAt: t0}, []byte("h1")); err != nil {
			return err
		}
		if _, err := tx.CreateKey(store.VirtualKey{ID: "kkkk2222", Name: "other", PolicyVersion: 1, CreatedAt: t0}, []byte("h2")); err != nil {
			return err
		}
		return tx.AddEvents([]store.EventRow{
			{Time: t0, Kind: "request", KeyID: "kkkk1111", ClientIP: "203.0.113.7", Country: "DE", ASN: 3320, ASOrg: "Deutsche Telekom AG", Client: "openai-python/3", Model: "gpt-5.4", Operation: "POST /v1/chat/completions", Status: 200},
			{Time: t0.Add(time.Minute), Kind: "blocked", KeyID: "kkkk1111", ClientIP: "198.51.100.9", Country: "US", Client: "curl/8", Operation: "POST /v1/chat/completions", Status: 403, BlockedCode: "address_not_allowed"},
			{Time: t0.Add(2 * time.Minute), Kind: "blocked", ClientIP: "192.0.2.4", Client: "none", Status: 401, BlockedCode: "invalid_key", Operation: "GET /v1/models"},
			{Time: t0.Add(3 * time.Minute), Kind: "session", KeyID: "kkkk2222", Status: 101, Operation: "GET /v1/realtime"},
			{Time: t0.Add(4 * time.Minute), Kind: "request", KeyID: "kkkk1111", ClientIP: "203.0.113.8", Country: "DE", ASN: 3320, Status: 502, BlockedCode: "upstream_unavailable"},
		})
	})
	return s, t0
}

func listEvents(t *testing.T, s *store.Store, f store.EventFilter, limit int) []store.StoredEvent {
	t.Helper()
	var out []store.StoredEvent
	do(t, s, func(tx *store.Tx) (err error) { out, err = tx.ListEvents(f, limit); return })
	return out
}

func codes(es []store.StoredEvent) []string {
	var out []string
	for _, e := range es {
		out = append(out, e.Kind+"/"+e.BlockedCode)
	}
	return out
}

func TestListEventsReturnsTheNewestFirstWithTheKeyNameAndAnASNLabel(t *testing.T) {
	s, t0 := listFixture(t)
	got := listEvents(t, s, store.EventFilter{}, 10)
	if want := []string{"request/upstream_unavailable", "session/", "blocked/invalid_key", "blocked/address_not_allowed", "request/"}; !slices.Equal(codes(got), want) {
		t.Fatalf("events = %v, want %v", codes(got), want)
	}
	last := got[4]
	if last.ID == 0 || !last.Time.Equal(t0) || last.KeyID != "kkkk1111" || last.KeyName != "my-app" || last.ASN != 3320 || last.ASOrg != "Deutsche Telekom AG" ||
		last.ClientIP != "203.0.113.7" || last.Client != "openai-python/3" || last.Country != "DE" || last.Model != "gpt-5.4" || last.Operation != "POST /v1/chat/completions" || last.Status != 200 {
		t.Errorf("the oldest event = %+v", last)
	}
	// The ASN's label belongs to the key's place, so a later event from the same
	// AS has it too.
	if got[0].ASOrg != "Deutsche Telekom AG" {
		t.Errorf("a later event from AS3320 has the label %q, want the place's", got[0].ASOrg)
	}
	// An event that presented no key is listed, with no key.
	// ... and the client it was made by, which is recorded with no key too.
	if probe := got[2]; probe.KeyID != "" || probe.KeyName != "" || probe.BlockedCode != "invalid_key" || probe.Client != "none" {
		t.Errorf("the event with no key = %+v", probe)
	}
}

func TestListEventsFiltersByKeyKindRefusalCodeAndTime(t *testing.T) {
	s, t0 := listFixture(t)
	for _, c := range []struct {
		name string
		f    store.EventFilter
		want []string
	}{
		{"a key", store.EventFilter{KeyID: "kkkk1111"}, []string{"request/upstream_unavailable", "blocked/address_not_allowed", "request/"}},
		{"refused", store.EventFilter{Kinds: []string{"blocked"}}, []string{"blocked/invalid_key", "blocked/address_not_allowed"}},
		{"forwarded", store.EventFilter{Kinds: []string{"request", "session"}}, []string{"request/upstream_unavailable", "session/", "request/"}},
		{"a code", store.EventFilter{BlockedCode: "invalid_key"}, []string{"blocked/invalid_key"}},
		{"a code on a forwarded event", store.EventFilter{BlockedCode: "upstream_unavailable"}, []string{"request/upstream_unavailable"}},
		{"since", store.EventFilter{Since: t0.Add(2 * time.Minute)}, []string{"request/upstream_unavailable", "session/", "blocked/invalid_key"}},
		{"until", store.EventFilter{Until: t0.Add(2 * time.Minute)}, []string{"blocked/address_not_allowed", "request/"}},
		{"all of them", store.EventFilter{KeyID: "kkkk1111", Kinds: []string{"blocked"}, BlockedCode: "address_not_allowed", Since: t0, Until: t0.Add(time.Hour)}, []string{"blocked/address_not_allowed"}},
		{"nothing", store.EventFilter{KeyID: "nokey"}, nil},
	} {
		if got := codes(listEvents(t, s, c.f, 10)); !slices.Equal(got, c.want) {
			t.Errorf("%s: events = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestListEventsPagesBackwardsFromACursor(t *testing.T) {
	s, _ := listFixture(t)
	first := listEvents(t, s, store.EventFilter{}, 2)
	if len(first) != 2 {
		t.Fatalf("first page = %v", codes(first))
	}
	second := listEvents(t, s, store.EventFilter{BeforeID: first[1].ID}, 2)
	third := listEvents(t, s, store.EventFilter{BeforeID: second[1].ID}, 2)
	var all []store.StoredEvent
	all = append(append(append(all, first...), second...), third...)
	if want := []string{"request/upstream_unavailable", "session/", "blocked/invalid_key", "blocked/address_not_allowed", "request/"}; !slices.Equal(codes(all), want) {
		t.Errorf("pages joined = %v, want %v", codes(all), want)
	}
	if len(third) != 1 {
		t.Errorf("last page has %d events, want the 1 left", len(third))
	}
}

func TestAnEventStoredWithNoClientReadsBackEmpty(t *testing.T) {
	s := open(t)
	t0 := time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC)
	do(t, s, func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: t0, Kind: "request", KeyID: "kkkk1111", Status: 200}})
	})
	got := listEvents(t, s, store.EventFilter{}, 10)
	if len(got) != 1 || got[0].Client != "" {
		t.Errorf("an event stored with no client reads back as %+v, want an empty client (an event from before clients were recorded)", got)
	}
}

func TestUsageHourlyRangeAggregatesAcrossKeysAndFiltersByKeyAndBounds(t *testing.T) {
	s := open(t)
	h09 := time.Date(2026, 11, 11, 9, 0, 0, 0, time.UTC)
	h10 := h09.Add(time.Hour)
	h11 := h10.Add(time.Hour)
	h12 := h11.Add(time.Hour)
	do(t, s, func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			{Time: h09.Add(time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, CostMicro: 99, CostKnown: true},
			{Time: h10.Add(time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, TokensIn: 10, TokensOut: 20, CostMicro: 100, CostKnown: true},
			{Time: h10.Add(2 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 429, CostKnown: true},
			{Time: h10.Add(3 * time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 502}, // unmetered
			{Time: h10.Add(4 * time.Minute), Kind: "blocked", KeyID: "kkkk1111", Status: 403, BlockedCode: "key_disabled"},
			{Time: h10.Add(5 * time.Minute), Kind: "request", KeyID: "kkkk2222", Status: 200, TokensIn: 5, TokensOut: 8, CostMicro: 40, CostKnown: true},
			{Time: h11.Add(time.Minute), Kind: "blocked", KeyID: "kkkk2222", Status: 403, BlockedCode: "address_not_allowed"},
			{Time: h12.Add(time.Minute), Kind: "request", KeyID: "kkkk1111", Status: 200, CostMicro: 500, CostKnown: true},
		})
	})
	// Prune all events to prove UsageHourlyRange reads usage_hourly, not events.
	do(t, s, func(tx *store.Tx) error {
		_, err := tx.PruneEvents(h12.Add(time.Hour))
		return err
	})

	var all []store.UsageHourlyBucket
	do(t, s, func(tx *store.Tx) error {
		var err error
		all, err = tx.UsageHourlyRange(h10.Add(15*time.Minute), h11.Add(45*time.Minute), "")
		return err
	})
	wantAll := []store.UsageHourlyBucket{
		{Hour: h10, Requests: 4, Blocked: 1, Errors4xx: 1, Errors5xx: 1, TokensIn: 15, TokensOut: 28, CostMicro: 140, Unmetered: 1},
		{Hour: h11, Blocked: 1},
	}
	if len(all) != len(wantAll) {
		t.Fatalf("UsageHourlyRange(all) = %+v, want %+v", all, wantAll)
	}
	for i := range wantAll {
		if all[i].Hour != wantAll[i].Hour || all[i].Requests != wantAll[i].Requests || all[i].Blocked != wantAll[i].Blocked ||
			all[i].Errors4xx != wantAll[i].Errors4xx || all[i].Errors5xx != wantAll[i].Errors5xx ||
			all[i].TokensIn != wantAll[i].TokensIn || all[i].TokensOut != wantAll[i].TokensOut ||
			all[i].CostMicro != wantAll[i].CostMicro || all[i].Unmetered != wantAll[i].Unmetered {
			t.Errorf("all[%d] = %+v, want %+v", i, all[i], wantAll[i])
		}
	}

	var one []store.UsageHourlyBucket
	do(t, s, func(tx *store.Tx) error {
		var err error
		one, err = tx.UsageHourlyRange(h10, h11, "kkkk1111")
		return err
	})
	wantOne := []store.UsageHourlyBucket{
		{Hour: h10, Requests: 3, Blocked: 1, Errors4xx: 1, Errors5xx: 1, TokensIn: 10, TokensOut: 20, CostMicro: 100, Unmetered: 1},
	}
	if len(one) != 1 || one[0] != wantOne[0] {
		t.Fatalf("UsageHourlyRange(kkkk1111) = %+v, want %+v", one, wantOne)
	}
}
