// Where a key was used from, by whom, and from which addresses.
import { dayMs, keyAddresses, keyCallers } from "../store/events.ts";
import { keyById, type VirtualKey } from "../store/keys.ts";
import { knownSourcesFor, names, type KnownSource } from "../store/knownsources.ts";
import { otherPlaces, placesOf, type PlaceKind } from "../store/places.ts";
import type { Tx } from "../store/tx.ts";
import { quote } from "../token/text.ts";
import { conflict, invalid, stored } from "./errors.ts";
import { loadedGeoIP } from "./geoip.ts";
import type { KeyRef } from "./keys.ts";
import type { Infer } from "./schema.ts";
import { KeyCaller, KeyCallers, KeyClient, KeyClients, KeyPlaces, Place, PlaceQuery, SourceMatch } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";

export { KeyCaller, KeyCallers, KeyClient, KeyClients, KeyPlaces, Place, PlaceQuery, SourceMatch };
type SourceMatch = Infer<typeof SourceMatch>;

export const callersWindowMs = 7 * dayMs;
const maxCallers = 50;
const maxClients = 50;

const kinds: readonly string[] = ["", "country", "asn", "network", "client"];
const turnOn = "turn on expose_client_addresses in Dashboard Settings or PATCH /admin/v1/settings";

const exposes = (admin: Admin, tx: Tx) => loadSettings(tx, admin.options.settingDefaults).expose_client_addresses;
const keyAt = (tx: Tx, id: string) => stored(`key ${id}`, () => keyById(tx, id));

// Nothing silences a canary (ADR 0013), so no known source is said to be about its places.
const sourcesOf = (tx: Tx, { id, kind }: VirtualKey) => (kind === "canary" ? [] : knownSourcesFor(tx, id));

const naming = (sources: readonly KnownSource[], kind: PlaceKind, value: string): SourceMatch[] =>
  sources.filter((source) => names(source, kind, value)).map(({ id, kind, value, label }) => ({ id, kind, value, label }));

// A network is a client's /24 or /64, which tells a person or an office, so it is given out only with the addresses. A
// client is no personal data and always is (ADR 0012).
export function listKeyPlaces(admin: Admin, caller: Caller, { id }: KeyRef, { kind }: Infer<typeof PlaceQuery>): Infer<typeof KeyPlaces> {
  if (!kinds.includes(kind)) throw invalid(`kind ${quote(kind)} is not one of country, asn, network or client`);
  return admin.read(caller, (tx) => {
    const expose = exposes(admin, tx);
    if (kind === "network" && !expose) throw conflict(`the admin API does not give out networks until you turn client addresses on: ${turnOn}`);
    const sources = sourcesOf(tx, keyAt(tx, id));
    const all = placesOf(tx, id, kind as PlaceKind | "");
    const given = expose ? all : all.filter((place) => place.kind !== "network");
    return {
      key_id: id,
      places: given.map((place) => ({
        kind: place.kind, value: place.value, other: place.value === otherPlaces, label: place.label, first_seen: place.first, last_seen: place.last,
        requests: place.count, refused: place.blocked, without_secret: place.unproven, known: naming(sources, place.kind, place.value),
      })),
      networks_withheld: given.length < all.length,
      geoip: loadedGeoIP(admin),
    };
  });
}

export function listKeyCallers(admin: Admin, caller: Caller, { id }: KeyRef): Infer<typeof KeyCallers> {
  const since = admin.options.now() - callersWindowMs;
  return admin.read(caller, (tx) => {
    const expose = exposes(admin, tx);
    const sources = sourcesOf(tx, keyAt(tx, id));
    const organisations = new Map(placesOf(tx, id, "asn").map(({ value, label }) => [value, label]));
    const { rows, total } = keyCallers(tx, id, since, expose, maxCallers);
    return {
      key_id: id,
      since,
      callers: rows.map(({ client, country, asn: number, ip, requests, blocked, first, last }) => {
        const asn = number === 0 ? "" : String(number);
        const known = [...naming(sources, "country", country), ...naming(sources, "asn", asn), ...naming(sources, "network", ip), ...naming(sources, "client", client)];
        return { client, country, asn, as_org: organisations.get(asn) ?? "", address: ip, requests, refused: blocked, first_seen: first, last_seen: last, known };
      }),
      total,
      addresses_withheld: !expose,
      geoip: loadedGeoIP(admin),
    };
  });
}

export function listKeyClients(admin: Admin, caller: Caller, { id }: KeyRef): Infer<typeof KeyClients> {
  return admin.read(caller, (tx) => {
    if (!exposes(admin, tx)) throw conflict(`the admin API does not give out client addresses until you turn that on: ${turnOn}`);
    keyAt(tx, id);
    const { rows, total } = keyAddresses(tx, id, maxClients);
    const clients = rows.map(({ ip, requests, blocked, first, last, country, asn, costMicro, unmetered }) => ({
      address: ip, requests, blocked, first_seen: first, last_seen: last, country, asn, cost_micro: costMicro, unmetered_requests: unmetered,
    }));
    return { key_id: id, clients, total };
  });
}
