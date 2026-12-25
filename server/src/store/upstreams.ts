import type { Tx } from "./tx.ts";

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
  generation: number;
};

const columns = `id, name, preset, preset_version AS presetVersion, profile, host, port, tls, server_name AS serverName, path_allowlist_json AS pathAllowlistJSON,
  inject_usage AS injectUsage, auth_json AS authJSON, sdk_env AS sdkEnv, sdk_base_path AS sdkBasePath, price_multiplier_ppm AS priceMultiplierPPM, generation`;

// Every upstream not deleted, by name.
export function listUpstreams(tx: Tx): Upstream[] {
  return tx
    .all<Omit<Upstream, "tls" | "injectUsage"> & { tls: number; injectUsage: number }>("list upstreams", `SELECT ${columns} FROM upstreams WHERE deleted_at IS NULL ORDER BY name`)
    .map((u) => ({ ...u, tls: u.tls === 1, injectUsage: u.injectUsage === 1 }));
}
