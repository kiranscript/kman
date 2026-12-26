import { newId } from "./ids.ts";
import type { Tx, Value } from "./tx.ts";

export type Upstream = {
  id: string; // "up_" and 12 random characters
  name: string; // unique among those not deleted
  preset: string; // empty for a custom upstream
  presetVersion: number;
  profile: string;
  host: string;
  port: number;
  tls: boolean;
  serverName: string;
  pathAllowlistJSON: string;
  injectUsage: boolean;
  authJSON: string; // admin owns its form
  sdkEnv: string;
  sdkBasePath: string;
  priceMultiplierPPM: number; // 1,000,000 is ×1
  createdAt: number;
  updatedAt: number;
  generation: number;
};

const columns = `id, name, preset, preset_version AS presetVersion, profile, host, port, tls, server_name AS serverName, path_allowlist_json AS pathAllowlistJSON,
  inject_usage AS injectUsage, auth_json AS authJSON, sdk_env AS sdkEnv, sdk_base_path AS sdkBasePath, price_multiplier_ppm AS priceMultiplierPPM,
  created_at AS createdAt, updated_at AS updatedAt, generation`;

type Row = Omit<Upstream, "tls" | "injectUsage"> & { tls: number; injectUsage: number };

const read = (row: Row): Upstream => ({ ...row, tls: row.tls === 1, injectUsage: row.injectUsage === 1 });

// Every upstream not deleted, by name.
export function listUpstreams(tx: Tx): Upstream[] {
  return tx.all<Row>("list upstreams", `SELECT ${columns} FROM upstreams WHERE deleted_at IS NULL ORDER BY name`).map(read);
}

export function upstreamById(tx: Tx, id: string): Upstream {
  return read(tx.one(`upstream ${id}`, `SELECT ${columns} FROM upstreams WHERE id = ? AND deleted_at IS NULL`, id));
}

export function upstreamByName(tx: Tx, name: string): Upstream {
  return read(tx.one(`upstream ${name}`, `SELECT ${columns} FROM upstreams WHERE name = ? AND deleted_at IS NULL`, name));
}

export function createUpstream(tx: Tx, u: Omit<Upstream, "id" | "updatedAt" | "generation">): Upstream {
  return read(
    tx.one(
      `create upstream ${u.name}`,
      `INSERT INTO upstreams (id, name, preset, preset_version, profile, host, port, tls, server_name, path_allowlist_json, inject_usage, auth_json, sdk_env, sdk_base_path,
        price_multiplier_ppm, created_at, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`,
      newId("up_"), ...settable(u), u.createdAt, u.createdAt, tx.generation(),
    ),
  );
}

export function updateUpstream(tx: Tx, u: Upstream): Upstream {
  return read(
    tx.one(
      `update upstream ${u.id}`,
      `UPDATE upstreams SET name = ?, preset = ?, preset_version = ?, profile = ?, host = ?, port = ?, tls = ?, server_name = ?, path_allowlist_json = ?, inject_usage = ?,
        auth_json = ?, sdk_env = ?, sdk_base_path = ?, price_multiplier_ppm = ?, updated_at = ?, generation = ? WHERE id = ? AND deleted_at IS NULL RETURNING ${columns}`,
      ...settable(u), u.updatedAt, tx.generation(), u.id,
    ),
  );
}

// Those a create and an update write, in the order both name them.
const settable = (u: Omit<Upstream, "id" | "createdAt" | "updatedAt" | "generation">): Value[] => [
  u.name, u.preset, u.presetVersion, u.profile, u.host, u.port, u.tls, u.serverName, u.pathAllowlistJSON, u.injectUsage,
  u.authJSON, u.sdkEnv, u.sdkBasePath, u.priceMultiplierPPM,
];

// The row stays, for the events that name it.
export function deleteUpstream(tx: Tx, id: string, at: number): void {
  const sql = `UPDATE upstreams SET deleted_at = ?1, updated_at = ?1, generation = ?2 WHERE id = ?3 AND deleted_at IS NULL RETURNING id`;
  tx.one(`delete upstream ${id}`, sql, at, tx.generation(), id);
}
