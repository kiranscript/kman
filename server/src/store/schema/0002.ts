// Released in v0.3.0-rc.1: it never changes.
//
// baseline_places is every place a key has been used from: a country, an ASN, a network (IPv4 /24, IPv6 /64) or a
// client. count is the requests kman forwarded and blocked those it refused. The row with an empty value counts a key's
// places of one kind past the first 1,000. It has no foreign key, like events, and is kept forever.
//
// key_learning is when each key's learning period began: its first forwarded request or realtime session.
//
// canaries holds what a canary key has beyond its virtual_keys row. fired_at is the first use since it was armed, and a
// reset clears it but not the history. An address is personal data, which the admin API gives out only when told to.
//
// incidents are the case kman opens for a key when a rule fires. A key has at most one that is not resolved.
// detection_count counts every detection, while detections holds a row for each only up to a bound.
//
// known_sources are the places an operator has said are legitimate, for every key (an empty scope) or one key.
import type { Migration } from "../migrate.ts";
import { networkOf, maxPlacesPerKind, otherPlaces } from "../places.ts";

const schema = `
ALTER TABLE events ADD COLUMN client TEXT;
CREATE INDEX events_by_key ON events (key_id, id);

CREATE TABLE baseline_places (
	key_id     TEXT    NOT NULL,
	kind       TEXT    NOT NULL CHECK (kind IN ('country', 'asn', 'network', 'client')),
	value      TEXT    NOT NULL,
	label      TEXT,
	first_seen INTEGER NOT NULL,
	last_seen  INTEGER NOT NULL,
	count      INTEGER NOT NULL DEFAULT 0,
	blocked    INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (key_id, kind, value)
) STRICT, WITHOUT ROWID;

CREATE TABLE key_learning (
	key_id     TEXT    PRIMARY KEY,
	started_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE canaries (
	key_id        TEXT    PRIMARY KEY REFERENCES virtual_keys (key_id),
	planted       TEXT    NOT NULL,
	ignore_json   TEXT    NOT NULL DEFAULT '[]',
	armed_at      INTEGER NOT NULL,
	fired_at      INTEGER,
	last_fired_at INTEGER,
	fires         INTEGER NOT NULL DEFAULT 0,
	last_ip       TEXT,
	last_country  TEXT,
	last_asn      INTEGER,
	last_as_org   TEXT,
	last_client   TEXT
) STRICT;

CREATE TABLE incidents (
	id               INTEGER PRIMARY KEY AUTOINCREMENT,
	key_id           TEXT    NOT NULL REFERENCES virtual_keys (key_id),
	state            TEXT    NOT NULL CHECK (state IN ('open', 'acknowledged', 'resolved')),
	severity         TEXT    NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
	alerted_severity TEXT    CHECK (alerted_severity IN ('low', 'medium', 'high', 'critical')),
	rules_json       TEXT    NOT NULL DEFAULT '[]',
	detection_count  INTEGER NOT NULL DEFAULT 0,
	opened_at        INTEGER NOT NULL,
	last_fired_at    INTEGER NOT NULL,
	acknowledged_at  INTEGER,
	acknowledged_by  TEXT,
	resolved_at      INTEGER,
	resolved_by      TEXT,
	resolution       TEXT    CHECK (resolution IN ('confirmed', 'false_positive', 'expired')),
	would_disable_at INTEGER,
	would_block_count INTEGER NOT NULL DEFAULT 0,
	generation       INTEGER NOT NULL,
	CHECK ((state = 'resolved') = (resolution IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX incidents_one_unresolved ON incidents (key_id) WHERE state <> 'resolved';
CREATE INDEX incidents_by_key ON incidents (key_id, id);
CREATE INDEX incidents_quiet ON incidents (last_fired_at) WHERE state = 'open';

CREATE TABLE detections (
	id            INTEGER PRIMARY KEY AUTOINCREMENT,
	incident_id   INTEGER NOT NULL REFERENCES incidents (id),
	key_id        TEXT    NOT NULL REFERENCES virtual_keys (key_id),
	ts            INTEGER NOT NULL,
	rule          TEXT    NOT NULL,
	severity      TEXT    NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
	evidence_json TEXT    NOT NULL DEFAULT '{}'
) STRICT;

CREATE INDEX detections_by_incident ON detections (incident_id, id);

CREATE TABLE known_sources (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	scope      TEXT    NOT NULL DEFAULT '',
	kind       TEXT    NOT NULL CHECK (kind IN ('cidr', 'country', 'asn', 'client')),
	value      TEXT    NOT NULL,
	label      TEXT    NOT NULL,
	created_by TEXT    NOT NULL,
	created_at INTEGER NOT NULL,
	generation INTEGER NOT NULL,
	UNIQUE (scope, kind, value)
) STRICT;
`;

type StoredEvent = { ts: number; key_id: string; kind: string; client_ip: string | null; country: string | null; asn: number | null };
type Place = { first: number; last: number; count: number; blocked: number };

// Fills the places and the learning periods from the events already stored, oldest first, so that a key's earliest
// places are the ones kept. Those events name no client, so a key's clients are learnt from its next requests.
export const migrate0002: Migration = (tx) => {
  tx.exec(schema);
  const learning = new Map<string, number>();
  const keys = new Map<string, Map<string, Map<string, Place>>>(); // by key, kind and value, in the order first seen
  const events = tx.each<StoredEvent>("read the events", `SELECT ts, key_id, kind, client_ip, country, asn FROM events WHERE key_id IS NOT NULL ORDER BY ts, id`);
  for (const { ts, key_id: key, kind, client_ip: ip, country, asn } of events) {
    const blocked = kind === "blocked";
    if (!blocked && !learning.has(key)) learning.set(key, ts);
    const kinds = keys.get(key) ?? new Map(["country", "asn", "network"].map((k) => [k, new Map<string, Place>()]));
    keys.set(key, kinds);
    for (const [k, value] of [["country", country], ["asn", asn ? String(asn) : ""], ["network", networkOf(ip ?? "")]] as const) {
      if (!value) continue;
      const places = kinds.get(k)!;
      const kept = places.has(value) || places.size - (places.has(otherPlaces) ? 1 : 0) < maxPlacesPerKind ? value : otherPlaces;
      const place = places.get(kept) ?? { first: ts, last: ts, count: 0, blocked: 0 };
      places.set(kept, place);
      place.last = ts;
      place[blocked ? "blocked" : "count"]++;
    }
  }
  for (const [key, startedAt] of learning) tx.run("add a learning period", `INSERT INTO key_learning (key_id, started_at) VALUES (?, ?)`, key, startedAt);
  for (const [key, kinds] of keys) {
    for (const [kind, places] of kinds) {
      for (const [value, { first, last, count, blocked }] of places) {
        tx.run("add a place", `INSERT INTO baseline_places (key_id, kind, value, first_seen, last_seen, count, blocked) VALUES (?, ?, ?, ?, ?, ?, ?)`, key, kind, value, first, last, count, blocked);
      }
    }
  }
};
