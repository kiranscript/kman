// The places that an operator has said are legitimate, for every key or for one.
import { contains, parseAddress, parseNetwork, plain } from "../token/address.ts";
import { otherPlaces, type PlaceKind } from "./places.ts";
import type { Tx } from "./tx.ts";

export type KnownSourceKind = "cidr" | "country" | "asn" | "client";

export type KnownSource = {
  id: number;
  scope: string; // the key id it is for, empty for every key
  kind: KnownSourceKind;
  value: string;
  label: string; // what the operator calls it
  createdBy: string;
  createdAt: number;
  generation: number;
};

const columns = `id, scope, kind, value, label, created_by AS createdBy, created_at AS createdAt, generation`;

// Adds ks with this transaction's generation. The same kind and value twice in one scope throws StoreError("conflict").
export function createKnownSource(tx: Tx, ks: Omit<KnownSource, "id" | "generation">): KnownSource {
  return tx.one(
    `known source ${ks.kind} ${ks.value}`,
    `INSERT INTO known_sources (scope, kind, value, label, created_by, created_at, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`,
    ks.scope, ks.kind, ks.value, ks.label, ks.createdBy, ks.createdAt, tx.generation(),
  );
}

// Returns the known source with this id, or throws StoreError("not_found").
export function knownSourceById(tx: Tx, id: number): KnownSource {
  return tx.one(`known source ${id}`, `SELECT ${columns} FROM known_sources WHERE id = ?`, id);
}

// Every known source: the install-wide ones first, then each key's, oldest first.
export function listKnownSources(tx: Tx): KnownSource[] {
  return tx.all("list known sources", `SELECT ${columns} FROM known_sources ORDER BY scope <> '', scope, id`);
}

// Those that apply to a key: the ones for every key first.
export function knownSourcesFor(tx: Tx, keyId: string): KnownSource[] {
  return tx.all("list known sources", `SELECT ${columns} FROM known_sources WHERE scope = '' OR scope = ? ORDER BY scope <> '', id`, keyId);
}

// How many known sources a scope has: "" for the install-wide ones.
export function countKnownSources(tx: Tx, scope: string): number {
  return tx.one<{ n: number }>("count known sources", `SELECT count(*) AS n FROM known_sources WHERE scope = ?`, scope).n;
}

// Removes a known source, or throws StoreError("not_found").
export function deleteKnownSource(tx: Tx, id: number): void {
  tx.one(`delete known source ${id}`, `DELETE FROM known_sources WHERE id = ? RETURNING id`, id);
}

// Whether a source is about a place. A network, or one address, is named by a source that holds all of it.
export function names(source: Pick<KnownSource, "kind" | "value">, kind: PlaceKind, value: string): boolean {
  if (value === otherPlaces) return false;
  if (kind !== "network") return source.kind === kind && source.value === value;
  const held = source.kind === "cidr" ? parseNetwork(source.value) : undefined;
  if (!held) return false;
  const address = parseAddress(value);
  if (address) return address.zone === "" && contains(held, plain(address));
  const network = parseNetwork(value);
  return network !== undefined && held.bits <= network.bits && contains(held, network.bytes);
}
