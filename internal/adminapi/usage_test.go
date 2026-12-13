package adminapi_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func TestUsageEndpointServesDailyAndHourlyAggregatesOverHTTP(t *testing.T) {
	s := newServer(t)
	var up admin.Upstream
	s.do(t, s.owner, "POST", "/admin/v1/upstreams", `{"name":"openai","preset":"openai"}`).decode(t, http.StatusCreated, &up)
	s.do(t, s.owner, "POST", "/admin/v1/credentials", `{"upstream":"openai","name":"main","secret":"sk-test-123456"}`)
	var created admin.CreatedKey
	s.do(t, s.owner, "POST", "/admin/v1/keys", `{"name":"app","upstream":"openai"}`).decode(t, http.StatusCreated, &created)

	h11 := time.Date(2026, 11, 4, 11, 0, 0, 0, time.UTC)
	h12 := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	err := s.store.Do(t.Context(), func(tx *store.Tx) error {
		if err := tx.AddSpend([]store.SpendRow{
			{KeyID: created.Key.ID, Day: "2026-11-03", CostMicro: 250, EstimatedMicro: 50, Requests: 3, Unmetered: 1},
			{KeyID: created.Key.ID, Day: "2026-11-04", CostMicro: 100, Requests: 1},
		}); err != nil {
			return err
		}
		return tx.AddEvents([]store.EventRow{
			{Time: h11.Add(time.Minute), Kind: "request", KeyID: created.Key.ID, Status: 200, TokensIn: 10, TokensOut: 20, CostMicro: 250, CostKnown: true},
			{Time: h12.Add(time.Minute), Kind: "blocked", KeyID: created.Key.ID, Status: 403, BlockedCode: "key_disabled"},
		})
	})
	if err != nil {
		t.Fatal(err)
	}

	var daily admin.UsageSeries
	s.do(t, s.owner, "GET", "/admin/v1/usage?granularity=daily&days=2", "").decode(t, http.StatusOK, &daily)
	if daily.Granularity != "daily" || daily.SpendTimezone != "UTC" || daily.TotalCostMicro != 350 || daily.TotalRequests != 4 || len(daily.Points) != 2 {
		t.Fatalf("GET /usage daily = %+v", daily)
	}
	if daily.Points[0].Bucket != "2026-11-03" || daily.Points[0].EstimatedMicro != 50 || daily.Points[1].Bucket != "2026-11-04" {
		t.Errorf("daily points = %+v", daily.Points)
	}

	var hourly admin.UsageSeries
	q := url.Values{"granularity": {"hourly"}, "hours": {"2"}, "key_id": {created.Key.ID}}
	s.do(t, s.owner, "GET", "/admin/v1/usage?"+q.Encode(), "").decode(t, http.StatusOK, &hourly)
	if hourly.Granularity != "hourly" || hourly.KeyID != created.Key.ID || hourly.TotalCostMicro != 250 ||
		hourly.TotalRequests != 1 || hourly.TotalBlocked != 1 || len(hourly.Points) != 2 {
		t.Fatalf("GET /usage hourly = %+v", hourly)
	}
	if hourly.Points[0].Bucket != "2026-11-04T11:00:00Z" || hourly.Points[0].TokensIn != 10 || hourly.Points[1].Blocked != 1 {
		t.Errorf("hourly points = %+v", hourly.Points)
	}

	// Auth and validation errors.
	if r := s.do(t, "", "GET", "/admin/v1/usage", ""); r.status != http.StatusUnauthorized {
		t.Errorf("without token = %d, want 401", r.status)
	}
	for _, query := range []string{"granularity=weekly", "days=many", "days=401", "hours=169"} {
		if r := s.do(t, s.owner, "GET", "/admin/v1/usage?"+query, ""); r.status != http.StatusBadRequest || r.errorCode(t) != "invalid" {
			t.Errorf("%s: %d %s, want 400 invalid", query, r.status, r.body)
		}
	}
	if r := s.do(t, s.owner, "GET", "/admin/v1/usage?key_id=nokey", ""); r.status != http.StatusNotFound {
		t.Errorf("unknown key = %d %s, want 404", r.status, r.body)
	}
}
