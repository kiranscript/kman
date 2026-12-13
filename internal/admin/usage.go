package admin

import (
	"context"
	"fmt"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// Usage granularities.
const (
	UsageDaily  = "daily"
	UsageHourly = "hourly"

	defaultUsageDays  = 30
	maxUsageDays      = 400
	defaultUsageHours = 24
	maxUsageHours     = 168
)

// UsageQuery selects aggregated spend and request buckets.
type UsageQuery struct {
	Granularity string `json:"-" query:"granularity" doc:"Bucket granularity: daily (default) or hourly."`
	Days        int    `json:"-" query:"days" doc:"How many calendar days to return when granularity is daily, 1 to 400. Default 30."`
	Hours       int    `json:"-" query:"hours" doc:"How many UTC hours to return when granularity is hourly, 1 to 168. Default 24."`
	KeyID       string `json:"-" query:"key_id" doc:"Filter to a single virtual key id. Absent: every key in the install."`
}

// UsageSeries is an aggregated time-series of spend and request counts.
type UsageSeries struct {
	Granularity    string       `json:"granularity" doc:"Bucket granularity: daily or hourly."`
	KeyID          string       `json:"key_id,omitempty" doc:"The virtual key id when filtered to one key."`
	SpendTimezone  string       `json:"spend_timezone" doc:"The install's spend_timezone setting (IANA name). Daily buckets follow this time zone; hourly buckets are UTC."`
	TotalCostMicro int64        `json:"total_cost_micro" doc:"Total cost across the returned points, in microdollars."`
	TotalRequests  int64        `json:"total_requests" doc:"Total forwarded requests and realtime sessions across the returned points."`
	TotalBlocked   int64        `json:"total_blocked" doc:"Total refused requests across the returned points (hourly granularity)."`
	Points         []UsagePoint `json:"points" doc:"Chronologically ordered buckets, gap-filled with zeros where no traffic occurred."`
}

// UsagePoint is one bucket in a UsageSeries.
type UsagePoint struct {
	Bucket            string `json:"bucket" doc:"The bucket label: YYYY-MM-DD in spend_timezone when daily, or RFC 3339 UTC hour start when hourly."`
	CostMicro         int64  `json:"cost_micro" doc:"Cost in microdollars for this bucket."`
	EstimatedMicro    int64  `json:"estimated_micro,omitempty" doc:"The part of cost_micro charged as an estimate (daily granularity)."`
	Requests          int64  `json:"requests" doc:"Forwarded requests and realtime sessions in this bucket."`
	Blocked           int64  `json:"blocked,omitempty" doc:"Requests refused by kman in this bucket (hourly granularity)."`
	Errors4xx         int64  `json:"errors_4xx,omitempty" doc:"Forwarded requests that answered 4xx (hourly granularity)."`
	Errors5xx         int64  `json:"errors_5xx,omitempty" doc:"Forwarded requests that answered 5xx (hourly granularity)."`
	TokensIn          int64  `json:"tokens_in,omitempty" doc:"Input tokens recorded in this bucket (hourly granularity)."`
	TokensOut         int64  `json:"tokens_out,omitempty" doc:"Output tokens recorded in this bucket (hourly granularity)."`
	UnmeteredRequests int64  `json:"unmetered_requests" doc:"Forwarded requests whose cost was unknown."`
}

// Usage returns aggregated hourly or daily spend and request counts, install-wide
// or for one virtual key, backed by usage_hourly and spend_daily without
// scanning events.
func (s *Service) Usage(ctx context.Context, req UsageQuery) (UsageSeries, error) {
	if _, err := caller(ctx); err != nil {
		return UsageSeries{}, err
	}
	granularity := req.Granularity
	if granularity == "" {
		granularity = UsageDaily
	}
	switch granularity {
	case UsageDaily, UsageHourly:
	default:
		return UsageSeries{}, errorf(CodeInvalid, "granularity %q is not one of daily or hourly", req.Granularity)
	}
	if req.Days < 0 || req.Days > maxUsageDays {
		return UsageSeries{}, errorf(CodeInvalid, "days must be from 1 to %d", maxUsageDays)
	}
	if req.Hours < 0 || req.Hours > maxUsageHours {
		return UsageSeries{}, errorf(CodeInvalid, "hours must be from 1 to %d", maxUsageHours)
	}
	days := req.Days
	if days == 0 {
		days = defaultUsageDays
	}
	hours := req.Hours
	if hours == 0 {
		hours = defaultUsageHours
	}

	out := UsageSeries{
		Granularity: granularity,
		KeyID:       req.KeyID,
		Points:      []UsagePoint{},
	}
	now := s.now()
	err := s.read(ctx, func(tx *store.Tx) error {
		if req.KeyID != "" {
			if _, err := tx.Key(req.KeyID); err != nil {
				return fromStore(err, "key "+req.KeyID)
			}
		}
		settings, err := s.loadSettings(tx)
		if err != nil {
			return err
		}
		loc, err := time.LoadLocation(settings.SpendTimezone)
		if err != nil {
			return fmt.Errorf("admin: spend_timezone %q: %w", settings.SpendTimezone, err)
		}
		out.SpendTimezone = settings.SpendTimezone

		if granularity == UsageDaily {
			return fillDailyUsage(tx, now, loc, days, req.KeyID, &out)
		}
		return fillHourlyUsage(tx, now, hours, req.KeyID, &out)
	})
	if err != nil {
		return UsageSeries{}, err
	}
	return out, nil
}

func fillDailyUsage(tx *store.Tx, now time.Time, loc *time.Location, days int, keyID string, out *UsageSeries) error {
	todayLabel, _ := store.SpendLabels(now, loc)
	todayCal, err := time.Parse(time.DateOnly, todayLabel)
	if err != nil {
		return fmt.Errorf("admin: daily label %q: %w", todayLabel, err)
	}
	buckets := make([]string, days)
	for i := range days {
		buckets[i] = todayCal.AddDate(0, 0, -(days - 1 - i)).Format(time.DateOnly)
	}
	rows, err := tx.SpendDailyRange(buckets[0], buckets[len(buckets)-1], keyID)
	if err != nil {
		return err
	}
	byDay := make(map[string]store.SpendDailyBucket, len(rows))
	for _, r := range rows {
		byDay[r.Day] = r
	}
	out.Points = make([]UsagePoint, days)
	for i, day := range buckets {
		r := byDay[day]
		p := UsagePoint{
			Bucket:            day,
			CostMicro:         r.CostMicro,
			EstimatedMicro:    r.EstimatedMicro,
			Requests:          r.Requests,
			UnmeteredRequests: r.Unmetered,
		}
		out.Points[i] = p
		out.TotalCostMicro += p.CostMicro
		out.TotalRequests += p.Requests
	}
	return nil
}

func fillHourlyUsage(tx *store.Tx, now time.Time, hours int, keyID string, out *UsageSeries) error {
	endHour := now.UTC().Truncate(time.Hour)
	startHour := endHour.Add(-time.Duration(hours-1) * time.Hour)
	rows, err := tx.UsageHourlyRange(startHour, endHour, keyID)
	if err != nil {
		return err
	}
	byHour := make(map[int64]store.UsageHourlyBucket, len(rows))
	for _, r := range rows {
		byHour[r.Hour.UnixMilli()] = r
	}
	out.Points = make([]UsagePoint, hours)
	for i := range hours {
		h := startHour.Add(time.Duration(i) * time.Hour)
		r := byHour[h.UnixMilli()]
		p := UsagePoint{
			Bucket:            h.Format(time.RFC3339),
			CostMicro:         r.CostMicro,
			Requests:          r.Requests,
			Blocked:           r.Blocked,
			Errors4xx:         r.Errors4xx,
			Errors5xx:         r.Errors5xx,
			TokensIn:          r.TokensIn,
			TokensOut:         r.TokensOut,
			UnmeteredRequests: r.Unmetered,
		}
		out.Points[i] = p
		out.TotalCostMicro += p.CostMicro
		out.TotalRequests += p.Requests
		out.TotalBlocked += p.Blocked
	}
	return nil
}
