// The places that an operator has said are legitimate, for every key or for one.
import { contains, parseAddress, parseNetwork, plain } from "../token/address.ts";
import { otherPlaces, type PlaceKind } from "./places.ts";
import type { Tx } from "./tx.ts";

export type KnownSource = {
  id: number;
  scope: string; // the key id it is for, empty for every key
  kind: "cidr" | "country" | "asn" | "client";
  value: string;
  label: string; // what the operator calls it
};

// Those that apply to a key: the ones for every key first.
export function knownSourcesFor(tx: Tx, keyId: string): KnownSource[] {
  return tx.all("list known sources", "SELECT id, scope, kind, value, label FROM known_sources WHERE scope = '' OR scope = ? ORDER BY scope <> '', id", keyId);
}

// Whether a source is about a place. A network, or one address, is named by a source that holds all of it.
export function names(source: KnownSource, kind: PlaceKind, value: string): boolean {
  if (value === otherPlaces) return false;
  if (kind !== "network") return source.kind === kind && source.value === value;
  const held = source.kind === "cidr" ? parseNetwork(source.value) : undefined;
  if (!held) return false;
  const address = parseAddress(value);
  if (address) return address.zone === "" && contains(held, plain(address));
  const network = parseNetwork(value);
  return network !== undefined && held.bits <= network.bits && contains(held, network.bytes);
}
