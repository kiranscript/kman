import { formatNetwork, network, parseAddress, plain } from "../token/address.ts";
import type { Tx } from "./tx.ts";

// How many places of one kind a key keeps. The rest are counted in one row, so that a key used from everywhere, as a
// leaked one is, can't fill the table.
export const maxPlacesPerKind = 1000;
export const otherPlaces = ""; // the value of that row

// The network an address is counted in: its /24 for IPv4 and its /64 for IPv6. Empty for what is no address.
export function networkOf(ip: string): string {
  const address = parseAddress(ip);
  if (!address) return "";
  const bytes = plain(address);
  return formatNetwork(network(bytes, bytes.length === 4 ? 24 : 64));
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
