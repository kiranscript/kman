// Where a key was used from, by whom, and from which addresses.
import { dayMs, keyAddresses, keyCallers } from "../store/events.ts";
import { keyById, type VirtualKey } from "../store/keys.ts";
import { knownSourcesFor, names, type KnownSource } from "../store/knownsources.ts";
import { otherPlaces, placesOf, type PlaceKind } from "../store/places.ts";
import type { Tx } from "../store/tx.ts";
import { quote } from "../token/text.ts";
import { conflict, invalid, stored } from "./errors.ts";
import { GeoIP, loadedGeoIP } from "./geoip.ts";
import type { KeyRef } from "./keys.ts";
import { amount, array, boolean, int, int64, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";

export const SourceMatch = object("SourceMatch", {
  id: int64.doc("The known source's id."),
  kind: string.doc("cidr, country, asn or client."),
  value: string,
  label: string.doc("What the operator calls it."),
});
type SourceMatch = Infer<typeof SourceMatch>;

export const PlaceQuery = object("PlaceQuery", { kind: string.doc("Only places of this kind: country, asn, network or client.") });

export const Place = object("Place", {
  kind: string.doc("country, asn, network or client."),
  value: string.doc(
    "An ISO 3166-1 alpha-2 country code, an AS number, an IPv4 /24 or IPv6 /64 network, or a client: the User-Agent reduced to a product and major version, such as openai-python/3, or none. Empty for the other row.",
  ),
  other: boolean.omitempty.doc("This row counts every place of its kind past the first 1,000 the key was seen from."),
  label: string.omitempty.doc("A name for the value, when kman has one: an AS's organisation, from the ASN database."),
  first_seen: time,
  last_seen: time,
  requests: int64.doc("Requests kman forwarded from here, and realtime sessions."),
  refused: int64.doc("Requests kman refused from here."),
  without_secret: int64.omitempty.doc(
    "How many of the refused requests named the key without a working secret. Anyone who knows the key id can send those, so they show nothing about where the key is used from.",
  ),
  known: array(SourceMatch).omitempty.doc(
    "The known sources that apply to the key and name this place: a country, ASN or client source of this value, or a CIDR source that holds all of this network. None applies to a canary.",
  ),
});

export const KeyPlaces = object("KeyPlaces", {
  key_id: string,
  places: array(Place).doc("Most recently seen first."),
  networks_withheld: boolean.omitempty.doc("Network places were left out because expose_client_addresses is off."),
  geoip: GeoIP.doc("Which GeoIP databases kman has. Without one, a key has no country or AS places."),
});

export const KeyCaller = object("KeyCaller", {
  client: string.omitempty.doc("The User-Agent reduced to a product and major version, or none."),
  country: string.omitempty,
  asn: string.omitempty.doc("The autonomous system number."),
  as_org: string.omitempty.doc("The autonomous system's organisation."),
  address: string.omitempty.doc("The client address, only when expose_client_addresses is on."),
  requests: int64.doc("Requests kman forwarded, and realtime sessions."),
  refused: int64.doc("Requests kman refused."),
  first_seen: time.doc("The first of these requests in the 7 days."),
  last_seen: time,
  known: array(SourceMatch).omitempty.doc(
    "The known sources that apply to the key and name this caller's country, AS, client or address. Each names only that: a known country says nothing of who is calling from it. None applies to a canary.",
  ),
});

export const KeyCallers = object("KeyCallers", {
  key_id: string,
  since: time.doc("The start of the 7 days. Events older than the retention setting are gone, so a shorter retention shows less."),
  callers: array(KeyCaller).doc(
    "The most recently seen first, at most 50. A caller is the events that show the same client, country and AS, and the same client address when expose_client_addresses is on.",
  ),
  total: int.doc("How many callers there are. More than the length of callers when the list was cut."),
  addresses_withheld: boolean.omitempty.doc("Client addresses were left out, and no CIDR known source was matched, because expose_client_addresses is off."),
  geoip: GeoIP.doc("Which GeoIP databases kman has. A caller has no country or AS when it has none, or when no database holds the address."),
});

export const KeyClient = object("KeyClient", {
  address: string.doc("The client address: the connection's, or X-Forwarded-For only through trusted_proxies."),
  requests: int64.doc("Forwarded requests and realtime sessions."),
  blocked: int64.doc("Requests kman refused: a locked address, a refused key, a policy."),
  first_seen: time,
  last_seen: time,
  country: string.omitempty.doc("ISO 3166-1 code, from the country database, when there is one that knows the address."),
  asn: int64.omitempty.doc("The autonomous system number, from the ASN database, when there is one that knows the address."),
  cost_micro: amount.doc("The known cost of its requests, in microdollars."),
  unmetered_requests: int64.omitempty.doc("Forwarded requests whose cost is not known, which cost_micro does not include."),
});

export const KeyClients = object("KeyClients", {
  key_id: string,
  clients: array(KeyClient).doc("The addresses the key was used from, the most recently seen first, at most 50. A request that came in on a Unix socket has no address and is not counted."),
  total: int.doc("How many distinct addresses the key was used from. More than the length of clients when the list was cut."),
});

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
