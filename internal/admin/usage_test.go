package admin_test

import (
	"context"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func TestUsageDailyAggregatesSpendDailyInSpendTimezoneWithGapFilling(t *testing.T) {
	in, _ := withCredential(t)
	k1 := in.createKey(t, admin.CreateKeyRequest{Name: "app-1", Upstream: "openai"}).Key
	k2 := in.createKey(t, admin.CreateKeyRequest{Name: "app-2", Upstream: "openai"}).Key

	// Set spend_timezone to Asia/Tokyo (+09:00) and move clock to 2026-11-30 20:00Z,
	// which is 2026-12-01 05:00 in Tokyo.
	tz := "Asia/Tokyo"
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{SpendTimezone: &tz}); err != nil {
		t.Fatal(err)
	}
	in.now = time.Date(2026, 11, 30, 20, 0, 0, 0, time.UTC)

	err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddSpend([]store.SpendRow{
			{KeyID: k1.ID, Day: "2026-11-28", CostMicro: 999, Requests: 9}, // outside 3-day window (11-29..12-01)
			{KeyID: k1.ID, Day: "2026-11-29", CostMicro: 100, EstimatedMicro: 25, Requests: 2, Unmetered: 1},
			{KeyID: k2.ID, Day: "2026-11-29", CostMicro: 50, EstimatedMicro: 10, Requests: 3},
			// 2026-11-30 intentionally omitted to verify gap-filling.
			{KeyID: k1.ID, Day: "2026-12-01", CostMicro: 200, Requests: 4, Unmetered: 2},
		})
	})
	if err != nil {
		t.Fatal(err)
	}

	// Default granularity is daily; install-wide across k1 and k2.
	got, err := in.svc.Usage(as("owner"), admin.UsageQuery{Days: 3})
	if err != nil {
		t.Fatalf("Usage(daily): %v", err)
	}
	if got.Granularity != "daily" || got.KeyID != "" || got.SpendTimezone != "Asia/Tokyo" {
		t.Fatalf("Usage header = %+v", got)
	}
	if got.TotalCostMicro != 350 || got.TotalRequests != 9 || got.TotalBlocked != 0 {
		t.Errorf("totals = cost %d reqs %d blocked %d, want 350 / 9 / 0", got.TotalCostMicro, got.TotalRequests, got.TotalBlocked)
	}
	wantPoints := []admin.UsagePoint{
		{Bucket: "2026-11-29", CostMicro: 150, EstimatedMicro: 35, Requests: 5, UnmeteredRequests: 1},
		{Bucket: "2026-11-30"},
		{Bucket: "2026-12-01", CostMicro: 200, Requests: 4, UnmeteredRequests: 2},
	}
	if len(got.Points) != len(wantPoints) {
		t.Fatalf("points = %+v, want %+v", got.Points, wantPoints)
	}
	for i := range wantPoints {
		if got.Points[i] != wantPoints[i] {
			t.Errorf("point[%d] = %+v, want %+v", i, got.Points[i], wantPoints[i])
		}
	}

	// Filtered to a single key.
	one, err := in.svc.Usage(as("owner"), admin.UsageQuery{Granularity: "daily", Days: 3, KeyID: k2.ID})
	if err != nil {
		t.Fatalf("Usage(daily, key): %v", err)
	}
	if one.KeyID != k2.ID || one.TotalCostMicro != 50 || one.TotalRequests != 3 {
		t.Errorf("key-filtered Usage = %+v", one)
	}
	if len(one.Points) != 3 || one.Points[0].CostMicro != 50 || one.Points[1].Requests != 0 || one.Points[2].Requests != 0 {
		t.Errorf("key-filtered points = %+v", one.Points)
	}

	// Default Days is 30 when omitted.
	def, err := in.svc.Usage(as("owner"), admin.UsageQuery{})
	if err != nil || len(def.Points) != 30 {
		t.Errorf("default Usage len = %d, err = %v; want 30 points", len(def.Points), err)
	}
}

func TestUsageHourlyAggregatesUsageHourlyInUTCWithGapFillingAndWithoutScanningEvents(t *testing.T) {
	in, _ := withCredential(t)
	k1 := in.createKey(t, admin.CreateKeyRequest{Name: "app-1", Upstream: "openai"}).Key
	k2 := in.createKey(t, admin.CreateKeyRequest{Name: "app-2", Upstream: "openai"}).Key

	// Even when spend_timezone is non-UTC, hourly buckets stay in UTC.
	tz := "America/New_York"
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{SpendTimezone: &tz}); err != nil {
		t.Fatal(err)
	}
	in.now = time.Date(2026, 11, 4, 14, 35, 0, 0, time.UTC)
	h11 := time.Date(2026, 11, 4, 11, 0, 0, 0, time.UTC) // outside 3h window (12, 13, 14)
	h12 := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	h14 := time.Date(2026, 11, 4, 14, 0, 0, 0, time.UTC)

	err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{
			{Time: h11.Add(time.Minute), Kind: "request", KeyID: k1.ID, Status: 200, CostMicro: 999, CostKnown: true},
			{Time: h12.Add(5 * time.Minute), Kind: "request", KeyID: k1.ID, Status: 200, TokensIn: 10, TokensOut: 20, CostMicro: 100, CostKnown: true},
			{Time: h12.Add(6 * time.Minute), Kind: "request", KeyID: k1.ID, Status: 429, CostKnown: true},
			{Time: h12.Add(7 * time.Minute), Kind: "request", KeyID: k1.ID, Status: 502},
			{Time: h12.Add(8 * time.Minute), Kind: "blocked", KeyID: k1.ID, Status: 403, BlockedCode: "key_disabled"},
			{Time: h12.Add(9 * time.Minute), Kind: "request", KeyID: k2.ID, Status: 200, TokensIn: 5, TokensOut: 7, CostMicro: 40, CostKnown: true},
			// Hour 13 intentionally has no traffic to test gap-filling.
			{Time: h14.Add(2 * time.Minute), Kind: "blocked", KeyID: k2.ID, Status: 403, BlockedCode: "address_not_allowed"},
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	// Prune all events to prove Usage reads usage_hourly, never events.
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		_, err := tx.PruneEvents(in.now.Add(time.Hour))
		return err
	}); err != nil {
		t.Fatal(err)
	}

	got, err := in.svc.Usage(as("owner"), admin.UsageQuery{Granularity: "hourly", Hours: 3})
	if err != nil {
		t.Fatalf("Usage(hourly): %v", err)
	}
	if got.Granularity != "hourly" || got.SpendTimezone != "America/New_York" ||
		got.TotalCostMicro != 140 || got.TotalRequests != 4 || got.TotalBlocked != 2 {
		t.Fatalf("hourly Usage = %+v", got)
	}
	want := []admin.UsagePoint{
		{Bucket: "2026-11-04T12:00:00Z", CostMicro: 140, Requests: 4, Blocked: 1, Errors4xx: 1, Errors5xx: 1, TokensIn: 15, TokensOut: 27, UnmeteredRequests: 1},
		{Bucket: "2026-11-04T13:00:00Z"},
		{Bucket: "2026-11-04T14:00:00Z", Blocked: 1},
	}
	if len(got.Points) != len(want) {
		t.Fatalf("hourly points = %+v, want %+v", got.Points, want)
	}
	for i := range want {
		if got.Points[i] != want[i] {
			t.Errorf("point[%d] = %+v, want %+v", i, got.Points[i], want[i])
		}
	}

	// Filtered to k1.
	one, err := in.svc.Usage(as("owner"), admin.UsageQuery{Granularity: "hourly", Hours: 3, KeyID: k1.ID})
	if err != nil {
		t.Fatal(err)
	}
	if one.KeyID != k1.ID || one.TotalCostMicro != 100 || one.TotalRequests != 3 || one.TotalBlocked != 1 {
		t.Errorf("key-filtered hourly = %+v", one)
	}

	// Default Hours is 24 when omitted.
	def, err := in.svc.Usage(as("owner"), admin.UsageQuery{Granularity: "hourly"})
	if err != nil || len(def.Points) != 24 {
		t.Errorf("default hourly len = %d, err = %v; want 24 points", len(def.Points), err)
	}
}

func TestUsageValidationAndAuth(t *testing.T) {
	in := newInstall(t)
	if _, err := in.svc.Usage(context.Background(), admin.UsageQuery{}); code(err) != admin.CodeUnauthorized {
		t.Errorf("Usage with no caller = %v, want unauthorized", err)
	}
	for name, q := range map[string]admin.UsageQuery{
		"bad granularity":    {Granularity: "weekly"},
		"negative days":      {Days: -1},
		"days over max":      {Days: 401},
		"negative hours":     {Granularity: "hourly", Hours: -1},
		"hours over max":     {Granularity: "hourly", Hours: 169},
	} {
		if _, err := in.svc.Usage(as("owner"), q); code(err) != admin.CodeInvalid {
			t.Errorf("%s: Usage = %v, want invalid", name, err)
		}
	}
	if _, err := in.svc.Usage(as("owner"), admin.UsageQuery{KeyID: "nokey"}); code(err) != admin.CodeNotFound {
		t.Errorf("unknown key_id: Usage = %v, want not_found", err)
	}
}
