package store

import (
	"context"
	"database/sql"
)

// schema0003 adds caller_buckets (#175): for each key, stretch of time (a span
// of an hour or of a day), and client, country and ASN, how many requests and
// refusals the events show and the first and last of them. It lets a key's page
// say who called it in the last 7 days from a few days and hours, where grouping
// the events took time in proportion to the requests of a busy key. It is
// derived from events, which stay the source: it is kept with them (AddEvents
// adds to it, PruneEvents trims it) and migrate0003 fills it from the events
// already stored. It has no client address, which would make a row of nearly
// every event; a page that groups by address still reads the events.
//
// span is the length of the bucket in milliseconds, one hour or one day, and
// start the start of the bucket, a multiple of span since the epoch (UTC). Every
// event is in one bucket of each span. requests counts forwarded requests and
// realtime sessions, blocked the requests kman refused. An event with no client,
// country or ASN is the empty string or zero, as grouping would put a NULL.
const schema0003 = `
CREATE TABLE caller_buckets (
	key_id     TEXT    NOT NULL,
	span       INTEGER NOT NULL CHECK (span IN (3600000, 86400000)),
	start      INTEGER NOT NULL,
	client     TEXT    NOT NULL,
	country    TEXT    NOT NULL,
	asn        INTEGER NOT NULL,
	requests   INTEGER NOT NULL,
	blocked    INTEGER NOT NULL,
	first_seen INTEGER NOT NULL,
	last_seen  INTEGER NOT NULL,
	PRIMARY KEY (key_id, span, start, client, country, asn)
) STRICT, WITHOUT ROWID;
`

// callerSpans are the lengths of bucket caller_buckets holds.
var callerSpans = [...]int64{hourMS, dayMS}

// migrate0003 creates caller_buckets and fills it from the events stored.
func migrate0003(ctx context.Context, tx *sql.Tx, _ migrationEnv) error {
	if _, err := tx.ExecContext(ctx, schema0003); err != nil {
		return err
	}
	for _, span := range callerSpans {
		if _, err := tx.ExecContext(ctx, callerBucketsFromEvents+` WHERE key_id IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6`, span); err != nil {
			return err
		}
	}
	return nil
}

// callerBucketsFromEvents inserts the buckets of span ?1 that events show; the
// caller adds a WHERE on the events to take and GROUP BY 1, 2, 3, 4, 5, 6.
const callerBucketsFromEvents = `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen)
	SELECT key_id, ?1, ts / ?1 * ?1, COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0),
		SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts)
	FROM events`
