package store

import (
	"database/sql"
	"strings"
	"time"
)

// EventRow is one event, from the events table (SPEC §9). It holds no request or
// response content. A text field that is empty and a number that is zero are
// stored as no value, except the cost: CostKnown says whether CostMicro, which
// can be a known zero, means anything.
type EventRow struct {
	Time time.Time
	Kind string // request, blocked or session
	// KeyID is empty when the request presented no key kman could identify.
	KeyID string
	// Unproven says the request named the key without a working secret, which
	// anyone who knows the key's id can do. The events table does not keep it: such
	// an event is a blocked one with the code invalid_key, which is what the key's
	// callers and client addresses leave out. It also keeps the request's places apart from those the key was used from, so that they are
	// never taken for them (PlaceRow.Unproven).
	Unproven bool
	// SecretRotatedAt is set for a request that used a rotated-out secret: when
	// it was replaced. It is not stored; the retired_secret rule reads it.
	SecretRotatedAt time.Time

	ClientIP string
	Country  string
	ASN      int64
	// Client is the User-Agent reduced to a product and major version, or none
	// when the request sent none (events.ClientOf). Empty for an event stored
	// before kman recorded it. It is recorded for a request with no key too.
	Client string
	// ASOrg is the organisation the ASN belongs to. It is not kept in the events
	// table: it labels the key's place for the ASN, so it reads back empty from
	// EventsSince and is the place's label from ListEvents.
	ASOrg string

	UpstreamID, Model, Operation string

	Status      int
	BlockedCode string
	LatencyMS   int64
	ReqBytes    int64
	RespBytes   int64

	TokensIn, TokensOut, TokensCached, TokensCacheWrite, TokensAudioIn, TokensAudioOut int64

	CostMicro     int64
	CostKnown     bool
	CostEstimated bool
}

// UsageRow is one key's usage for one hour, from the usage_hourly table. When
// rows are added, the amounts are increments. Money is microdollars.
type UsageRow struct {
	KeyID string
	Hour  time.Time // the start of the hour, UTC

	Requests  int64 // forwarded requests and realtime sessions
	Blocked   int64 // requests kman refused
	Errors4xx int64 // forwarded requests the upstream answered with a 4xx
	Errors5xx int64 // ... or a 5xx, which includes kman's own 502 for an upstream it could not reach
	TokensIn  int64
	TokensOut int64
	CostMicro int64
	Unmetered int64 // forwarded requests whose cost is unknown
}

const hourMS = int64(time.Hour / time.Millisecond)
const dayMS = 24 * hourMS

// AddEvents stores the events, adds what they used to usage_hourly, and adds
// where they came from to their keys' places, in this transaction, so a batch is
// kept whole or not at all. An event with no key is stored but counts toward no
// key's usage or places.
func (tx *Tx) AddEvents(rows []EventRow) error {
	_, err := tx.AddEventsFresh(rows)
	return err
}

// AddEventsFresh is AddEvents, and says which places the batch gave their keys
// for the first time, so the transaction that stored them can act on them (the
// location rules, #89). It also starts the learning period of each key the
// batch shows a first forwarded request for.
func (tx *Tx) AddEventsFresh(rows []EventRow) ([]NewPlace, error) {
	insert, err := tx.tx.PrepareContext(tx.ctx, `INSERT INTO events (ts, key_id, kind, client_ip, country, asn, upstream_id, model, operation,
		status, blocked_code, latency_ms, req_bytes, resp_bytes, tokens_in, tokens_out, tokens_cached, tokens_cache_write,
		tokens_audio_in, tokens_audio_out, cost_micro, cost_estimated, client)
		VALUES (?1, NULLIF(?2, ''), ?3, NULLIF(?4, ''), NULLIF(?5, ''), NULLIF(?6, 0), NULLIF(?7, ''), NULLIF(?8, ''), NULLIF(?9, ''),
		NULLIF(?10, 0), NULLIF(?11, ''), ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, NULLIF(?23, ''))`)
	if err != nil {
		return nil, typed(err, "add events")
	}
	defer insert.Close()
	usage := map[usageKey]*UsageRow{}
	var order []usageKey
	places := newPlaceTally()
	callers := map[callerKey]*callerBucket{}
	learning := map[string]time.Time{} // the earliest forwarded request of each key in the batch
	var learners []string
	for i, r := range rows {
		places.add(i, r)
		var cost any // NULL when the cost is unknown
		if r.CostKnown {
			cost = r.CostMicro
		}
		if _, err := insert.ExecContext(tx.ctx, toMilli(r.Time), r.KeyID, r.Kind, r.ClientIP, r.Country, r.ASN, r.UpstreamID, r.Model, r.Operation,
			r.Status, r.BlockedCode, r.LatencyMS, r.ReqBytes, r.RespBytes, r.TokensIn, r.TokensOut, r.TokensCached, r.TokensCacheWrite,
			r.TokensAudioIn, r.TokensAudioOut, cost, boolInt(r.CostEstimated), r.Client); err != nil {
			return nil, typed(err, "add events")
		}
		if r.KeyID == "" {
			continue
		}
		k := usageKey{r.KeyID, toMilli(r.Time) / hourMS * hourMS}
		for _, span := range callerSpans {
			if r.Unproven {
				break // nobody who used the key
			}
			ck := callerKey{key: r.KeyID, span: span, start: toMilli(r.Time) / span * span, client: r.Client, country: r.Country, asn: r.ASN}
			c := callers[ck]
			if c == nil {
				c = &callerBucket{first: toMilli(r.Time), last: toMilli(r.Time)}
				callers[ck] = c
			}
			c.first, c.last = min(c.first, toMilli(r.Time)), max(c.last, toMilli(r.Time))
			if r.Kind == "blocked" {
				c.blocked++
			} else {
				c.requests++
			}
		}
		u := usage[k]
		if u == nil {
			u = &UsageRow{}
			usage[k] = u
			order = append(order, k)
		}
		if r.Kind == "blocked" {
			u.Blocked++
			continue
		}
		if at, ok := learning[r.KeyID]; !ok {
			learning[r.KeyID] = r.Time
			learners = append(learners, r.KeyID)
		} else if r.Time.Before(at) {
			learning[r.KeyID] = r.Time
		}
		u.Requests++
		switch {
		case r.Status >= 400 && r.Status < 500:
			u.Errors4xx++
		case r.Status >= 500:
			u.Errors5xx++
		}
		u.TokensIn += r.TokensIn
		u.TokensOut += r.TokensOut
		if r.CostKnown {
			u.CostMicro += r.CostMicro
		} else {
			u.Unmetered++
		}
	}
	for _, k := range order {
		u := usage[k]
		if _, err := tx.tx.ExecContext(tx.ctx, `INSERT INTO usage_hourly (key_id, hour, requests, blocked, errors_4xx, errors_5xx, tokens_in, tokens_out, cost_micro, unmetered)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
			ON CONFLICT (key_id, hour) DO UPDATE SET
				requests = requests + excluded.requests,
				blocked = blocked + excluded.blocked,
				errors_4xx = errors_4xx + excluded.errors_4xx,
				errors_5xx = errors_5xx + excluded.errors_5xx,
				tokens_in = tokens_in + excluded.tokens_in,
				tokens_out = tokens_out + excluded.tokens_out,
				cost_micro = cost_micro + excluded.cost_micro,
				unmetered = unmetered + excluded.unmetered`,
			k.key, k.hour, u.Requests, u.Blocked, u.Errors4xx, u.Errors5xx, u.TokensIn, u.TokensOut, u.CostMicro, u.Unmetered); err != nil {
			return nil, typed(err, "add usage of key "+k.key)
		}
	}
	addCallers, err := tx.tx.PrepareContext(tx.ctx, `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
		ON CONFLICT (key_id, span, start, client, country, asn) DO UPDATE SET
			requests = requests + excluded.requests,
			blocked = blocked + excluded.blocked,
			first_seen = MIN(first_seen, excluded.first_seen),
			last_seen = MAX(last_seen, excluded.last_seen)`)
	if err != nil {
		return nil, typed(err, "add callers")
	}
	defer addCallers.Close()
	for ck, c := range callers {
		if _, err := addCallers.ExecContext(tx.ctx, ck.key, ck.span, ck.start, ck.client, ck.country, ck.asn, c.requests, c.blocked, c.first, c.last); err != nil {
			return nil, typed(err, "add callers of key "+ck.key)
		}
	}
	for _, key := range learners {
		if _, err := tx.tx.ExecContext(tx.ctx, `INSERT INTO key_learning (key_id, started_at) VALUES (?1, ?2)
			ON CONFLICT (key_id) DO UPDATE SET started_at = MIN(started_at, excluded.started_at)`, key, toMilli(learning[key])); err != nil {
			return nil, typed(err, "start the learning period of key "+key)
		}
	}
	return places.write(tx.ctx, tx.tx)
}

type usageKey struct {
	key  string
	hour int64
}

// callerKey and callerBucket are what a batch adds to a row of caller_buckets.
type callerKey struct {
	key             string
	span, start     int64
	client, country string
	asn             int64
}

type callerBucket struct{ requests, blocked, first, last int64 }

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// EventsSince returns the events at or after since, oldest first.
func (tx *Tx) EventsSince(since time.Time) ([]EventRow, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT ts, COALESCE(key_id, ''), kind, COALESCE(client_ip, ''), COALESCE(country, ''),
		COALESCE(asn, 0), COALESCE(upstream_id, ''), COALESCE(model, ''), COALESCE(operation, ''), COALESCE(status, 0),
		COALESCE(blocked_code, ''), COALESCE(latency_ms, 0), COALESCE(req_bytes, 0), COALESCE(resp_bytes, 0),
		COALESCE(tokens_in, 0), COALESCE(tokens_out, 0), COALESCE(tokens_cached, 0), COALESCE(tokens_cache_write, 0),
		COALESCE(tokens_audio_in, 0), COALESCE(tokens_audio_out, 0), cost_micro, cost_estimated, COALESCE(client, '')
		FROM events WHERE ts >= ? ORDER BY ts, id`, toMilli(since))
	if err != nil {
		return nil, typed(err, "read events")
	}
	defer rows.Close()
	var out []EventRow
	for rows.Next() {
		var r EventRow
		var ts int64
		var cost sql.NullInt64
		var estimated int
		if err := rows.Scan(&ts, &r.KeyID, &r.Kind, &r.ClientIP, &r.Country, &r.ASN, &r.UpstreamID, &r.Model, &r.Operation, &r.Status,
			&r.BlockedCode, &r.LatencyMS, &r.ReqBytes, &r.RespBytes, &r.TokensIn, &r.TokensOut, &r.TokensCached, &r.TokensCacheWrite,
			&r.TokensAudioIn, &r.TokensAudioOut, &cost, &estimated, &r.Client); err != nil {
			return nil, typed(err, "read events")
		}
		r.Time = fromMilli(ts)
		r.CostMicro, r.CostKnown, r.CostEstimated = cost.Int64, cost.Valid, estimated == 1
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read events")
	}
	return out, nil
}

// UsageSince returns every hour at or after the hour containing since, by key
// and hour.
func (tx *Tx) UsageSince(since time.Time) ([]UsageRow, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, hour, requests, blocked, errors_4xx, errors_5xx, tokens_in, tokens_out, cost_micro, unmetered
		FROM usage_hourly WHERE hour >= ? ORDER BY key_id, hour`, toMilli(since)/hourMS*hourMS)
	if err != nil {
		return nil, typed(err, "read usage")
	}
	defer rows.Close()
	var out []UsageRow
	for rows.Next() {
		var r UsageRow
		var hour int64
		if err := rows.Scan(&r.KeyID, &hour, &r.Requests, &r.Blocked, &r.Errors4xx, &r.Errors5xx, &r.TokensIn, &r.TokensOut, &r.CostMicro, &r.Unmetered); err != nil {
			return nil, typed(err, "read usage")
		}
		r.Hour = fromMilli(hour)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read usage")
	}
	return out, nil
}

// UsageHourlyBucket is aggregated usage_hourly counters across keys (or for one
// key) for a single UTC hour.
type UsageHourlyBucket struct {
	Hour      time.Time
	Requests  int64
	Blocked   int64
	Errors4xx int64
	Errors5xx int64
	TokensIn  int64
	TokensOut int64
	CostMicro int64
	Unmetered int64
}

// UsageHourlyRange returns aggregated usage_hourly rows for the UTC hours
// containing [from, to], ordered by hour ascending. When keyID is non-empty,
// only rows for that key are included.
func (tx *Tx) UsageHourlyRange(from, to time.Time, keyID string) ([]UsageHourlyBucket, error) {
	fromMS := toMilli(from.UTC().Truncate(time.Hour))
	toMS := toMilli(to.UTC().Truncate(time.Hour))
	var (
		rows *sql.Rows
		err  error
	)
	if keyID != "" {
		rows, err = tx.tx.QueryContext(tx.ctx, `SELECT hour, SUM(requests), SUM(blocked), SUM(errors_4xx), SUM(errors_5xx), SUM(tokens_in), SUM(tokens_out), SUM(cost_micro), SUM(unmetered)
			FROM usage_hourly WHERE key_id = ?1 AND hour >= ?2 AND hour <= ?3 GROUP BY hour ORDER BY hour`,
			keyID, fromMS, toMS)
	} else {
		rows, err = tx.tx.QueryContext(tx.ctx, `SELECT hour, SUM(requests), SUM(blocked), SUM(errors_4xx), SUM(errors_5xx), SUM(tokens_in), SUM(tokens_out), SUM(cost_micro), SUM(unmetered)
			FROM usage_hourly WHERE hour >= ?1 AND hour <= ?2 GROUP BY hour ORDER BY hour`,
			fromMS, toMS)
	}
	if err != nil {
		return nil, typed(err, "read usage")
	}
	defer rows.Close()
	var out []UsageHourlyBucket
	for rows.Next() {
		var b UsageHourlyBucket
		var hour int64
		if err := rows.Scan(&hour, &b.Requests, &b.Blocked, &b.Errors4xx, &b.Errors5xx, &b.TokensIn, &b.TokensOut, &b.CostMicro, &b.Unmetered); err != nil {
			return nil, typed(err, "read usage")
		}
		b.Hour = fromMilli(hour)
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read usage")
	}
	return out, nil
}

// FirstUsageHour is the start of the earliest hour usage_hourly holds a row for,
// of any key, and the zero time when it holds none. It is how far back kman has
// been counting.
func (tx *Tx) FirstUsageHour() (time.Time, error) {
	var hour sql.NullInt64
	if err := tx.tx.QueryRowContext(tx.ctx, `SELECT MIN(hour) FROM usage_hourly`).Scan(&hour); err != nil {
		return time.Time{}, typed(err, "read usage")
	}
	if !hour.Valid {
		return time.Time{}, nil
	}
	return fromMilli(hour.Int64), nil
}

// LastUsed is, for each key that has forwarded a request, the start of the
// latest hour in which it did. A key that was only refused is a key that was
// not used, so it is absent, as is a key with no events. It reads usage_hourly,
// so it is as fine as an hour.
func (tx *Tx) LastUsed() (map[string]time.Time, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, MAX(hour) FROM usage_hourly WHERE requests > 0 GROUP BY key_id`)
	if err != nil {
		return nil, typed(err, "read usage")
	}
	defer rows.Close()
	out := map[string]time.Time{}
	for rows.Next() {
		var id string
		var hour int64
		if err := rows.Scan(&id, &hour); err != nil {
			return nil, typed(err, "read usage")
		}
		out[id] = fromMilli(hour)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read usage")
	}
	return out, nil
}

// ClientRow is one client address that used a key, from the events table: what
// that address did in the events kept, grouped. It holds no request content.
type ClientRow struct {
	IP string
	// Requests counts the forwarded requests and realtime sessions; Blocked the
	// requests kman refused.
	Requests, Blocked   int64
	FirstSeen, LastSeen time.Time
	// Country and ASN are what the databases said when the address was last
	// seen; empty and zero when there is no database, or it does not know.
	Country string
	ASN     int64
	// CostMicro adds the costs that are known, and Unmetered counts the
	// forwarded requests whose cost is not, so a total is never read as complete
	// when it is not.
	CostMicro int64
	Unmetered int64
}

// KeyClients is the addresses a key was used from, in the events kept, the most
// recently seen first, at most limit of them. total is how many addresses there
// are. A request that came in on the Unix socket has no address and is not
// counted.
func (tx *Tx) KeyClients(keyID string, limit int) (rows []ClientRow, total int, err error) {
	if err := tx.tx.QueryRowContext(tx.ctx, `SELECT COUNT(DISTINCT client_ip) FROM events WHERE key_id = ?1 AND NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key') AND client_ip IS NOT NULL`, keyID).Scan(&total); err != nil {
		return nil, 0, typed(err, "read clients")
	}
	res, err := tx.tx.QueryContext(tx.ctx, `SELECT client_ip,
			COALESCE(SUM(kind IN ('request', 'session')), 0), COALESCE(SUM(kind = 'blocked'), 0),
			MIN(ts), MAX(ts), COALESCE(MAX(country), ''), COALESCE(MAX(asn), 0),
			COALESCE(SUM(cost_micro), 0), COALESCE(SUM(kind IN ('request', 'session') AND cost_micro IS NULL), 0)
		FROM events WHERE key_id = ?1 AND NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key') AND client_ip IS NOT NULL
		GROUP BY client_ip ORDER BY MAX(ts) DESC, client_ip LIMIT ?2`, keyID, limit)
	if err != nil {
		return nil, 0, typed(err, "read clients")
	}
	defer res.Close()
	for res.Next() {
		var r ClientRow
		var first, last int64
		if err := res.Scan(&r.IP, &r.Requests, &r.Blocked, &first, &last, &r.Country, &r.ASN, &r.CostMicro, &r.Unmetered); err != nil {
			return nil, 0, typed(err, "read clients")
		}
		r.FirstSeen, r.LastSeen = fromMilli(first), fromMilli(last)
		rows = append(rows, r)
	}
	if err := res.Err(); err != nil {
		return nil, 0, typed(err, "read clients")
	}
	return rows, total, nil
}

// CallerRow is one caller of a key, from the events table: the events that show
// the same client, country and ASN, and the same address when they are grouped
// by it. A field is empty, and ASN zero, when the events showed none.
type CallerRow struct {
	Client, Country, IP string
	ASN                 int64
	// Requests counts the forwarded requests and realtime sessions; Blocked the
	// requests kman refused.
	Requests, Blocked   int64
	FirstSeen, LastSeen time.Time
}

// KeyCallers is who called a key at or after since, the most recently seen
// first, at most limit of them. total is how many there are. With byAddress,
// callers also differ by client address; without it no address is read.
//
// Without byAddress it reads the whole days of the window from caller_buckets,
// then the hours of the day the window starts in, and only the events of the
// hour it starts in, so a busy key costs about a week and a day of buckets and
// not its requests (#175). With byAddress it groups the events, which are all
// that holds addresses.
func (tx *Tx) KeyCallers(keyID string, since time.Time, byAddress bool, limit int) (rows []CallerRow, total int, err error) {
	if byAddress {
		return tx.callersFromEvents(keyID, since, true, limit)
	}
	from := toMilli(since)
	hour := (from + hourMS - 1) / hourMS * hourMS // the first hour that begins in the window
	day := (from + dayMS - 1) / dayMS * dayMS     // the first day that does
	res, err := tx.tx.QueryContext(tx.ctx, `SELECT client, country, asn, SUM(requests), SUM(blocked), MIN(first_seen), MAX(last_seen), COUNT(*) OVER ()
		FROM (
			SELECT client, country, asn, requests, blocked, first_seen, last_seen FROM caller_buckets WHERE key_id = ?1 AND span = ?6 AND start >= ?4
			UNION ALL
			SELECT client, country, asn, requests, blocked, first_seen, last_seen FROM caller_buckets WHERE key_id = ?1 AND span = ?5 AND start >= ?3 AND start < ?4
			UNION ALL
			SELECT COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0), SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts)
				FROM events WHERE key_id = ?1 AND NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key') AND ts >= ?2 AND ts < ?3 GROUP BY 1, 2, 3
		)
		GROUP BY 1, 2, 3 ORDER BY MAX(last_seen) DESC, 1, 2, 3 LIMIT ?7`, keyID, from, hour, day, hourMS, dayMS, limit)
	if err != nil {
		return nil, 0, typed(err, "read callers")
	}
	return scanCallers(res, false)
}

// callersFromEvents is KeyCallers grouped from the events themselves: the
// result the aggregate must equal, and the only one that can show addresses.
func (tx *Tx) callersFromEvents(keyID string, since time.Time, byAddress bool, limit int) (rows []CallerRow, total int, err error) {
	res, err := tx.tx.QueryContext(tx.ctx, `SELECT COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0),
			CASE WHEN ?3 THEN COALESCE(client_ip, '') ELSE '' END,
			SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts), COUNT(*) OVER ()
		FROM events WHERE key_id = ?1 AND NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key') AND ts >= ?2
		GROUP BY 1, 2, 3, 4 ORDER BY MAX(ts) DESC, 1, 2, 3, 4 LIMIT ?4`, keyID, toMilli(since), byAddress, limit)
	if err != nil {
		return nil, 0, typed(err, "read callers")
	}
	return scanCallers(res, true)
}

// scanCallers reads callers, with an address column when withIP, and closes res.
func scanCallers(res *sql.Rows, withIP bool) (rows []CallerRow, total int, err error) {
	defer res.Close()
	for res.Next() {
		var r CallerRow
		var first, last int64
		dest := []any{&r.Client, &r.Country, &r.ASN}
		if withIP {
			dest = append(dest, &r.IP)
		}
		if err := res.Scan(append(dest, &r.Requests, &r.Blocked, &first, &last, &total)...); err != nil {
			return nil, 0, typed(err, "read callers")
		}
		r.FirstSeen, r.LastSeen = fromMilli(first), fromMilli(last)
		rows = append(rows, r)
	}
	if err := res.Err(); err != nil {
		return nil, 0, typed(err, "read callers")
	}
	return rows, total, nil
}

// EventFilter picks events for ListEvents. A field left at its zero value
// filters nothing.
type EventFilter struct {
	KeyID string
	// Kinds limits the events to these kinds: request, blocked or session.
	Kinds []string
	// BlockedCode limits the events to those that carry this refusal code.
	BlockedCode string
	// Since is inclusive and Until is exclusive.
	Since, Until time.Time
	// BeforeID limits the events to those stored before the event with this id:
	// the cursor for the next, older page.
	BeforeID int64
}

// StoredEvent is an event as the events table holds it, with the id it is
// paged by and what is read from other tables to name it. It holds no request
// or response content.
type StoredEvent struct {
	ID int64
	EventRow
	// KeyName is the name of KeyID's key, empty for an event with no key or a
	// key with no name. EventRow.ASOrg is the label of the key's place for the
	// event's ASN, when it has one.
	KeyName string
}

// ListEvents returns at most limit events matching f, the newest first, which
// is the order they were stored in. A caller that wants to know whether there
// are more asks for one past its page.
func (tx *Tx) ListEvents(f EventFilter, limit int) ([]StoredEvent, error) {
	query, args := listEventsQuery(f, limit)
	rows, err := tx.tx.QueryContext(tx.ctx, query, args...)
	if err != nil {
		return nil, typed(err, "read events")
	}
	defer rows.Close()
	var out []StoredEvent
	for rows.Next() {
		var e StoredEvent
		var ts int64
		if err := rows.Scan(&e.ID, &ts, &e.KeyID, &e.KeyName, &e.Kind, &e.ClientIP, &e.Country, &e.ASN, &e.ASOrg,
			&e.UpstreamID, &e.Model, &e.Operation, &e.Status, &e.BlockedCode, &e.Client); err != nil {
			return nil, typed(err, "read events")
		}
		e.Time = fromMilli(ts)
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read events")
	}
	return out, nil
}

// listEventsQuery is ListEvents' query and its arguments. It reads the events in
// id order, by events_by_key when filtered by key, and stops at the limit, so
// the newest page is read without sorting every event that matches.
func listEventsQuery(f EventFilter, limit int) (string, []any) {
	var where []string
	var args []any
	add := func(cond string, arg ...any) {
		where = append(where, cond)
		args = append(args, arg...)
	}
	if f.KeyID != "" {
		add("e.key_id = ?", f.KeyID)
	}
	if len(f.Kinds) > 0 {
		marks := strings.TrimSuffix(strings.Repeat("?, ", len(f.Kinds)), ", ")
		kinds := make([]any, len(f.Kinds))
		for i, k := range f.Kinds {
			kinds[i] = k
		}
		add("e.kind IN ("+marks+")", kinds...)
	}
	if f.BlockedCode != "" {
		add("e.blocked_code = ?", f.BlockedCode)
	}
	// The unary plus keeps SQLite off the indexes on ts for the time bounds: it
	// walks the ids newest first and checks the time as it goes, where
	// events_ts or events_key_ts would read the whole window and sort it.
	if !f.Since.IsZero() {
		add("+e.ts >= ?", toMilli(f.Since))
	}
	if !f.Until.IsZero() {
		add("+e.ts < ?", toMilli(f.Until))
	}
	if f.BeforeID > 0 {
		add("e.id < ?", f.BeforeID)
	}
	query := `SELECT e.id, e.ts, COALESCE(e.key_id, ''), COALESCE(k.name, ''), e.kind, COALESCE(e.client_ip, ''), COALESCE(e.country, ''),
			COALESCE(e.asn, 0), COALESCE(p.label, u.label, ''), COALESCE(e.upstream_id, ''), COALESCE(e.model, ''), COALESCE(e.operation, ''),
			COALESCE(e.status, 0), COALESCE(e.blocked_code, ''), COALESCE(e.client, '')
		FROM events e
		LEFT JOIN virtual_keys k ON k.key_id = e.key_id
		LEFT JOIN baseline_places p ON p.key_id = e.key_id AND p.kind = 'asn' AND p.value = CAST(e.asn AS TEXT)
		LEFT JOIN baseline_places u ON u.key_id = e.key_id AND u.kind = 'asn' AND u.value = char(1) || CAST(e.asn AS TEXT)`
	if len(where) > 0 {
		query += " WHERE " + strings.Join(where, " AND ")
	}
	return query + " ORDER BY e.id DESC LIMIT ?", append(args, limit)
}

// A RequestShape is what a number of a key's requests had in common: the method
// and path, and the model asked for.
type RequestShape struct {
	Operation, Model string
	Requests         int64
}

// ForwardedShapes are what the key's requests forwarded since then asked for,
// from the newest most of them. partial says there were more.
func (tx *Tx) ForwardedShapes(keyID string, since time.Time, most int) (shapes []RequestShape, partial bool, err error) {
	res, err := tx.tx.QueryContext(tx.ctx, `SELECT COALESCE(operation, ''), COALESCE(model, ''), COUNT(*)
		FROM (SELECT operation, model FROM events WHERE key_id = ?1 AND ts >= ?2 AND kind = 'request' ORDER BY ts DESC LIMIT ?3)
		GROUP BY 1, 2`, keyID, toMilli(since), most+1)
	if err != nil {
		return nil, false, typed(err, "read what a key asked for")
	}
	defer res.Close()
	var read int64
	for res.Next() {
		var s RequestShape
		if err := res.Scan(&s.Operation, &s.Model, &s.Requests); err != nil {
			return nil, false, typed(err, "read what a key asked for")
		}
		read += s.Requests
		shapes = append(shapes, s)
	}
	if err := res.Err(); err != nil {
		return nil, false, typed(err, "read what a key asked for")
	}
	return shapes, read > int64(most), nil
}
