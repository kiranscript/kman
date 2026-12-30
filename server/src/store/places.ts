import type { Event } from "../events/event.ts";
import { formatNetwork, network, parseAddress, plain } from "../token/address.ts";
import type { Tx } from "./tx.ts";

// How many places of one kind a key keeps. The rest are counted in one row, so that a key used from everywhere, as a
// leaked one is, can't fill the table.
export const maxPlacesPerKind = 1000;
export const otherPlaces = ""; // the value of that row

// Begins the stored value of a place seen only in requests that named the key without a working secret. They are rows of
// their own, so that such a request never makes a place one the key has been used from, nor fills the places it keeps. No
// country, ASN, network or client holds the byte. placesOf puts the two together; whatever else reads places leaves these
// out.
const unproven = "\x01";

// What a key is used from: an ISO 3166-1 code, an ASN in decimal, networkOf an address, and the client that an event has.
export type PlaceKind = "country" | "asn" | "network" | "client";

// The network an address is counted in: its /24 for IPv4 and its /64 for IPv6. Empty for what is no address.
export function networkOf(ip: string): string {
  const address = parseAddress(ip);
  if (!address) return "";
  const bytes = plain(address);
  return formatNetwork(network(bytes, bytes.length === 4 ? 24 : 64));
}

// A place that a batch of events gave a key for the first time. It is new exactly once, so whoever stored the batch can act
// on it in the same transaction.
export type NewPlace = {
  keyId: string;
  kind: PlaceKind;
  value: string;
  label: string; // whose an ASN is, when the event says
  at: number; // when the earliest of the events that show it happened
  event: number; // that event's index in the batch
};

// The places of a batch of events, in the order they were first seen, so that past the limit the earliest are kept.
export class PlaceTally {
  readonly #places = new Map<string, NewPlace & { last: number; count: number; blocked: number }>();

  // An event with no key is no key's. One from a Unix socket has no network.
  add(event: Event, index: number): void {
    if (event.keyId === "") return;
    if (event.country !== "") this.#count(event, index, "country", event.country);
    if (event.asn !== 0) this.#count(event, index, "asn", String(event.asn), event.asOrg);
    const net = networkOf(event.clientIP);
    if (net !== "") this.#count(event, index, "network", net);
    if (event.client !== "") this.#count(event, index, "client", event.client);
  }

  #count(event: Event, index: number, kind: PlaceKind, seen: string, label = ""): void {
    const { keyId, time } = event;
    const value = event.unproven ? unproven + seen : seen;
    const id = `${keyId} ${kind} ${value}`;
    let place = this.#places.get(id);
    if (!place) this.#places.set(id, (place = { keyId, kind, value, label, at: time, event: index, last: time, count: 0, blocked: 0 }));
    if (label !== "") place.label = label;
    if (time < place.at) [place.at, place.event] = [time, index]; // events come as requests end, and not in time order
    place.last = Math.max(place.last, time);
    place[event.kind === "blocked" ? "blocked" : "count"]++;
  }

  // Adds the places to what is stored, and returns those that their keys did not have. A row that counts the rest is no
  // place, and neither is one that a request without a working secret shows.
  write(tx: Tx): NewPlace[] {
    const kept = new Map<string, number>(); // how many places of a kind a key has, once it is known
    const fresh: NewPlace[] = [];
    for (const { last, count, blocked, ...place } of this.#places.values()) {
      const { keyId, kind, value, label, at } = place;
      const what = `add places of key ${keyId}`;
      const known = tx.run(
        what,
        `UPDATE baseline_places SET label = COALESCE(NULLIF(?4, ''), label), first_seen = MIN(first_seen, ?5), last_seen = MAX(last_seen, ?6),
          count = count + ?7, blocked = blocked + ?8 WHERE key_id = ?1 AND kind = ?2 AND value = ?3`,
        keyId, kind, value, label, at, last, count, blocked,
      );
      if (known > 0) continue;
      const proven = !value.startsWith(unproven);
      const other = proven ? otherPlaces : unproven;
      const group = `${keyId} ${kind} ${proven}`;
      const already = kept.get(group) ?? tx.one<{ n: number }>(
        what,
        `SELECT count(*) AS n FROM baseline_places WHERE key_id = ?1 AND kind = ?2 AND value <> ?3 AND (substr(value, 1, 1) = char(1)) = ?4`,
        keyId, kind, other, !proven,
      ).n;
      const full = already >= maxPlacesPerKind;
      kept.set(group, full ? already : already + 1);
      if (!full && proven) fresh.push(place);
      tx.run(
        what,
        `INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked) VALUES (?1, ?2, ?3, NULLIF(?4, ''), ?5, ?6, ?7, ?8)
          ON CONFLICT (key_id, kind, value) DO UPDATE SET first_seen = MIN(first_seen, excluded.first_seen), last_seen = MAX(last_seen, excluded.last_seen),
            count = count + excluded.count, blocked = blocked + excluded.blocked`,
        keyId, kind, full ? other : value, full ? "" : label, at, last, count, blocked,
      );
    }
    return fresh;
  }
}

// One place that a key was used from. Places are kept for good, so first stays true after the events that showed it are
// pruned.
export type Place = {
  kind: PlaceKind;
  value: string; // otherPlaces for the row that counts the rest
  label: string;
  first: number;
  last: number;
  count: number; // requests kman forwarded
  blocked: number; // requests it refused, unproven of them without a working secret
  unproven: number;
};

// A key's places, or those of one kind, the most recently seen first. Those seen only without a working secret come after
// the others, however recent, so that one key id sent from many programs can't push the key's own places out of a list cut
// short.
export function placesOf(tx: Tx, keyId: string, kind: PlaceKind | "" = ""): Place[] {
  return tx.all<Place>(
    "read places",
    `SELECT kind, CASE WHEN substr(value, 1, 1) = char(1) THEN substr(value, 2) ELSE value END AS value,
        COALESCE(MAX(label), '') AS label, MIN(first_seen) AS first, MAX(last_seen) AS last, SUM(count) AS count, SUM(blocked) AS blocked,
        SUM(CASE WHEN substr(value, 1, 1) = char(1) THEN blocked ELSE 0 END) AS unproven
      FROM baseline_places WHERE key_id = ?1 AND (?2 = '' OR kind = ?2)
      GROUP BY kind, 2
      ORDER BY SUM(blocked) = SUM(CASE WHEN substr(value, 1, 1) = char(1) THEN blocked ELSE 0 END) AND SUM(count) = 0, MAX(last_seen) DESC, kind, 2`,
    keyId, kind,
  );
}

// Where a key was last used from, and with what. Empty for what is not known.
export type Sighting = { at: number; country: string; asn: string; asOrg: string; client: string };

// Each key's latest sighting by key id, or only one key's. A key never used has none. Requests without a working secret,
// whose places begin with \x01, are left out: they say nothing about who uses the key.
export function lastSightings(tx: Tx, keyId = ""): Map<string, Sighting> {
  // SQLite takes value and label from the row that holds the MAX.
  const places = tx.all<{ keyId: string; kind: string; value: string; label: string; last: number }>(
    "read places",
    `SELECT key_id AS keyId, kind, value, COALESCE(label, '') AS label, MAX(last_seen) AS last
      FROM baseline_places WHERE (?1 = '' OR key_id = ?1) AND substr(value, 1, 1) <> char(1) GROUP BY key_id, kind`,
    keyId,
  );
  const sightings = new Map<string, Sighting>();
  for (const [id, latest] of Map.groupBy(places, (place) => place.keyId)) {
    const sighting: Sighting = { at: Math.max(...latest.map(({ last }) => last)), country: "", asn: "", asOrg: "", client: "" };
    for (const { kind, value, label, last } of latest) {
      if (last !== sighting.at) continue; // an earlier request showed this
      if (kind === "country") sighting.country = value;
      else if (kind === "asn") [sighting.asn, sighting.asOrg] = [value, label];
      else if (kind === "client") sighting.client = value;
    }
    sightings.set(id, sighting);
  }
  return sightings;
}

// The places of one kind that a key is used from most: those with forwarded requests, busiest first, then most recently
// seen, excluding the overflow row and values in except. When by is non-zero, only places first seen at or before it count.
export function usualPlaces(tx: Tx, keyId: string, kind: PlaceKind, except: readonly string[], by: number, limit: number): { places: Place[]; total: number } {
  const seenBy = by === 0 ? 2n ** 63n - 1n : by;
  const rows = tx.all<Place>(
    "read places",
    `SELECT kind, value, COALESCE(label, '') AS label, first_seen AS first, last_seen AS last, count, blocked, 0 AS unproven
      FROM baseline_places WHERE key_id = ?1 AND kind = ?2 AND value <> '' AND count > 0 AND first_seen <= ?3
      ORDER BY count DESC, last_seen DESC, value`,
    keyId, kind, seenBy,
  );
  const skip = new Set(except);
  const places: Place[] = [];
  let total = 0;
  for (const row of rows) {
    if (skip.has(row.value)) continue;
    total++;
    if (places.length < limit) places.push(row);
  }
  return { places, total };
}

// When the key's learning period began (its first forwarded request or session), or undefined if it has had none.
export function learningStart(tx: Tx, keyId: string): number | undefined {
  return tx.all<{ startedAt: number }>(`read the learning period of key ${keyId}`, `SELECT started_at AS startedAt FROM key_learning WHERE key_id = ?`, keyId)[0]?.startedAt;
}
