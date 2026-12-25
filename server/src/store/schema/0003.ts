// Released in v0.4.0-rc.1: it never changes.
//
// caller_buckets says, for each key, hour or day, client, country and ASN, how many requests and refusals the events
// show. It is derived from events, which stay the source, so that a key's page need not group them. span is the length
// of the bucket in milliseconds, and start a multiple of it since the epoch.
import type { Migration } from "../migrate.ts";

const schema = `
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
`;

// The buckets of span ?1 that the events show. A null client, country or ASN is an empty string or 0, as grouping
// would keep a null apart.
const fill = `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen)
	SELECT key_id, ?1, ts / ?1 * ?1, COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0),
		SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts)
	FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6`;

const hour = 60 * 60 * 1000;

export const migrate0003: Migration = (tx) => {
  tx.exec(schema);
  for (const span of [hour, 24 * hour]) tx.run("fill the caller buckets", fill, span);
};
