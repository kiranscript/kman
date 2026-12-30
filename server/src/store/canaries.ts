// What a canary key has beyond its virtual_keys row (#87): no credential, so it forwards nothing and any use is a leak.
import { contains, formatAddress, parseAddress, parseNetwork, plain } from "../token/address.ts";
import { StoreError } from "./errors.ts";
import { keyById } from "./keys.ts";
import type { Tx } from "./tx.ts";

export type CanaryUse = {
  address: string; // empty when none, as over a Unix socket
  country: string;
  asn: number; // 0 when unknown
  asOrg: string;
  client: string;
};

export type Canary = {
  keyId: string;
  planted: string; // where the operator put it, in their words
  ignoreJSON: string; // JSON array of addresses and CIDR prefixes whose use does not fire it
  armedAt: number; // when it was made or last reset
  firedAt: number; // first use since it was armed; 0 while armed
  lastFiredAt: number; // last use; kept by a reset
  fires: number; // uses counted since creation
  last: CanaryUse;
};

const columns = `key_id AS keyId, planted, ignore_json AS ignoreJSON, armed_at AS armedAt, COALESCE(fired_at, 0) AS firedAt,
  COALESCE(last_fired_at, 0) AS lastFiredAt, fires, COALESCE(last_ip, '') AS lastIP, COALESCE(last_country, '') AS lastCountry,
  COALESCE(last_asn, 0) AS lastASN, COALESCE(last_as_org, '') AS lastASOrg, COALESCE(last_client, '') AS lastClient`;

type CanaryRow = Omit<Canary, "last"> & { lastIP: string; lastCountry: string; lastASN: number; lastASOrg: string; lastClient: string };

const toCanary = ({ lastIP, lastCountry, lastASN, lastASOrg, lastClient, ...rest }: CanaryRow): Canary => ({
  ...rest,
  last: { address: lastIP, country: lastCountry, asn: lastASN, asOrg: lastASOrg, client: lastClient },
});

function canonicalAddress(address: string): string | null {
  if (address === "") return null;
  const parsed = parseAddress(address);
  if (!parsed || parsed.zone !== "") return null;
  return formatAddress(plain(parsed));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// Whether addr is on the canary's ignore list. No address is never ignored, and an unreadable list ignores nothing so a
// canary fails loud. An IPv4 address mapped into IPv6 matches its IPv4 form.
export function isIgnored({ ignoreJSON }: Pick<Canary, "ignoreJSON">, address: string): boolean {
  if (address === "") return false;
  const parsed = parseAddress(address);
  if (!parsed || parsed.zone !== "") return false;
  const target = plain(parsed);
  let list: unknown;
  try {
    list = JSON.parse(ignoreJSON);
  } catch {
    return false;
  }
  if (!Array.isArray(list)) return false;
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const prefix = entry.includes("/") ? parseNetwork(entry) : undefined;
    if (prefix) {
      if (contains(prefix, target)) return true;
      continue;
    }
    const single = parseAddress(entry);
    if (single && single.zone === "" && sameBytes(plain(single), target)) return true;
  }
  return false;
}

// Adds the canary row for a key whose kind is canary. Any other key is conflict, and a missing key is not_found.
export function createCanary(tx: Tx, c: Pick<Canary, "keyId" | "planted" | "ignoreJSON" | "armedAt">): Canary {
  const key = keyById(tx, c.keyId);
  if (key.kind !== "canary") throw new StoreError("conflict", `create canary ${c.keyId}: the key is not a canary`);
  const ignoreJSON = c.ignoreJSON || "[]";
  const row = tx.one<CanaryRow>(
    `create canary ${c.keyId}`,
    `INSERT INTO canaries (key_id, planted, ignore_json, armed_at) VALUES (?, ?, ?, ?) RETURNING ${columns}`,
    c.keyId, c.planted, ignoreJSON, c.armedAt,
  );
  return toCanary(row);
}

// The canary row of a key, or not_found for a standard key or a missing one.
export function canaryById(tx: Tx, keyId: string): Canary {
  return toCanary(tx.one<CanaryRow>(`canary ${keyId}`, `SELECT ${columns} FROM canaries WHERE key_id = ?`, keyId));
}

// Every canary, oldest key first.
export function listCanaries(tx: Tx): Canary[] {
  return tx
    .all<CanaryRow>(
      "list canaries",
      `SELECT ${columns} FROM canaries JOIN virtual_keys USING (key_id) ORDER BY virtual_keys.created_at, key_id`,
    )
    .map(toCanary);
}

// Sets where a canary was planted and its ignore list.
export function updateCanary(tx: Tx, keyId: string, planted: string, ignoreJSON: string): Canary {
  return toCanary(
    tx.one<CanaryRow>(
      `update canary ${keyId}`,
      `UPDATE canaries SET planted = ?, ignore_json = ? WHERE key_id = ? RETURNING ${columns}`,
      planted, ignoreJSON, keyId,
    ),
  );
}

// Counts one use of a canary at time at and records what it looked like. first is true when the canary was armed.
export function recordCanaryUse(tx: Tx, keyId: string, at: number, use: CanaryUse): { first: boolean; canary: Canary } {
  const before = canaryById(tx, keyId);
  const first = before.firedAt === 0;
  const row = tx.one<CanaryRow>(
    `record use of canary ${keyId}`,
    `UPDATE canaries SET fired_at = COALESCE(fired_at, ?1), last_fired_at = ?1, fires = fires + 1,
      last_ip = ?2, last_country = NULLIF(?3, ''), last_asn = NULLIF(?4, 0), last_as_org = NULLIF(?5, ''), last_client = NULLIF(?6, '')
      WHERE key_id = ?7 RETURNING ${columns}`,
    at, canonicalAddress(use.address), use.country, use.asn, use.asOrg, use.client, keyId,
  );
  return { first, canary: toCanary(row) };
}

// Arms a fired canary again at time at while keeping its history. changed is false when it is already armed.
export function resetCanary(tx: Tx, keyId: string, at: number): { changed: boolean; canary: Canary } {
  const before = canaryById(tx, keyId);
  if (before.firedAt === 0) return { changed: false, canary: before };
  const row = tx.one<CanaryRow>(
    `reset canary ${keyId}`,
    `UPDATE canaries SET fired_at = NULL, armed_at = ? WHERE key_id = ? RETURNING ${columns}`,
    at, keyId,
  );
  return { changed: true, canary: toCanary(row) };
}
