package store

import (
	"database/sql"
	"fmt"
	"math"
	"time"
)

// SpendRow is one key's spend for one day, from the spend_daily table. Day is
// the date in the spend timezone, such as 2026-11-11. When rows are added, the
// amounts are increments. Money is microdollars.
type SpendRow struct {
	KeyID string
	Day   string

	CostMicro      int64
	EstimatedMicro int64 // the part of CostMicro charged as an estimate
	Requests       int64
	Unmetered      int64 // requests forwarded whose cost is unknown
}

// AddSpend adds each row's amounts to the counters of its key and day,
// creating them. Spend is only ever added to, so two writers can't overwrite
// each other. A row for a key the store doesn't hold is left out rather than
// failing the rest.
func (tx *Tx) AddSpend(rows []SpendRow) error {
	for _, r := range rows {
		_, err := tx.tx.ExecContext(tx.ctx, `INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM virtual_keys WHERE key_id = ?1)
			ON CONFLICT (key_id, day) DO UPDATE SET
				cost_micro = cost_micro + excluded.cost_micro,
				estimated_micro = estimated_micro + excluded.estimated_micro,
				requests = requests + excluded.requests,
				unmetered_requests = unmetered_requests + excluded.unmetered_requests`,
			r.KeyID, r.Day, r.CostMicro, r.EstimatedMicro, r.Requests, r.Unmetered)
		if err != nil {
			return typed(err, "add spend of key "+r.KeyID)
		}
	}
	return nil
}

// SpendLabels are the labels spend_daily and budget_alerts keep a moment under,
// in the spend timezone loc: its day ("2026-11-04") and its month ("2026-11").
// The meter that writes spend and the alerts that read it both take their
// labels from here, so they never disagree about where a day ends.
func SpendLabels(t time.Time, loc *time.Location) (day, month string) {
	day = t.In(loc).Format(time.DateOnly)
	return day, day[:len("2006-01")]
}

// A Projection is what a month's spend is on course to reach (SPEC §9): the
// spend so far, plus the daily average of the 7 days before today for each day
// left. Today is not in the average, since a day that is not over would make it
// low. The alerts that warn of it and the reads that show it share it.
type Projection struct {
	// RecentDays are the labels of the 7 days before today, oldest first.
	RecentDays []string
	// DaysLeft is how many days the month has after today.
	DaysLeft int
}

// ProjectionFrom is the projection made on the day labelled today, as
// SpendLabels labels it.
func ProjectionFrom(today string) (Projection, error) {
	// A label is a date of the calendar, so counting days from it needs no zone.
	day, err := time.Parse(time.DateOnly, today)
	if err != nil {
		return Projection{}, fmt.Errorf("store: %q labels no day: %w", today, err)
	}
	var p Projection
	for i := 7; i >= 1; i-- {
		p.RecentDays = append(p.RecentDays, day.AddDate(0, 0, -i).Format(time.DateOnly))
	}
	p.DaysLeft = time.Date(day.Year(), day.Month()+1, 0, 0, 0, 0, 0, time.UTC).Day() - day.Day()
	return p, nil
}

// Month is the projected total of a month that has spent soFar, from the spend
// of each day in byDay, and the daily average it used. It does not wrap around
// on an absurd spend.
func (p Projection) Month(soFar int64, byDay map[string]int64) (projected, average int64) {
	var recent int64
	for _, d := range p.RecentDays {
		recent = addCapped(recent, byDay[d])
	}
	average = recent / int64(len(p.RecentDays))
	rest := int64(0)
	if average != 0 && p.DaysLeft != 0 {
		rest = math.MaxInt64
		if average <= math.MaxInt64/int64(p.DaysLeft) {
			rest = average * int64(p.DaysLeft)
		}
	}
	return addCapped(soFar, rest), average
}

func addCapped(a, b int64) int64 {
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// SpendSince returns every row whose day is not before day, by key and day.
func (tx *Tx) SpendSince(day string) ([]SpendRow, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, day, cost_micro, estimated_micro, requests, unmetered_requests
		FROM spend_daily WHERE day >= ? ORDER BY key_id, day`, day)
	if err != nil {
		return nil, typed(err, "read spend")
	}
	defer rows.Close()
	var out []SpendRow
	for rows.Next() {
		var r SpendRow
		if err := rows.Scan(&r.KeyID, &r.Day, &r.CostMicro, &r.EstimatedMicro, &r.Requests, &r.Unmetered); err != nil {
			return nil, typed(err, "read spend")
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read spend")
	}
	return out, nil
}

// SpendDailyBucket is aggregated spend across keys (or for one key) on a
// calendar day in the spend timezone, read from spend_daily.
type SpendDailyBucket struct {
	Day            string
	CostMicro      int64
	EstimatedMicro int64
	Requests       int64
	Unmetered      int64
}

// SpendDailyRange returns aggregated spend_daily rows with fromDay <= day <= toDay,
// ordered by day ascending. When keyID is non-empty, only rows for that key are
// included.
func (tx *Tx) SpendDailyRange(fromDay, toDay, keyID string) ([]SpendDailyBucket, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if keyID != "" {
		rows, err = tx.tx.QueryContext(tx.ctx, `SELECT day, SUM(cost_micro), SUM(estimated_micro), SUM(requests), SUM(unmetered_requests)
			FROM spend_daily WHERE key_id = ?1 AND day >= ?2 AND day <= ?3 GROUP BY day ORDER BY day`,
			keyID, fromDay, toDay)
	} else {
		rows, err = tx.tx.QueryContext(tx.ctx, `SELECT day, SUM(cost_micro), SUM(estimated_micro), SUM(requests), SUM(unmetered_requests)
			FROM spend_daily WHERE day >= ?1 AND day <= ?2 GROUP BY day ORDER BY day`,
			fromDay, toDay)
	}
	if err != nil {
		return nil, typed(err, "read daily spend")
	}
	defer rows.Close()
	var out []SpendDailyBucket
	for rows.Next() {
		var b SpendDailyBucket
		if err := rows.Scan(&b.Day, &b.CostMicro, &b.EstimatedMicro, &b.Requests, &b.Unmetered); err != nil {
			return nil, typed(err, "read daily spend")
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read daily spend")
	}
	return out, nil
}
