// Tracks active GeoIP database paths and handles online DB-IP Lite updates for the control thread.
import fs from "node:fs";
import path from "node:path";
import type { GeoIPInfo } from "../admin/service.ts";
import type { Config } from "../cmd/config.ts";
import { defaultGeoIPSource, downloadGeoIP } from "../cmd/geoip-update.ts";
import { geoipMarkers, geoipTargets } from "../cmd/geoip.ts";
import { GeoIP, readDatabases, type DatabaseFiles } from "../policy/geoip.ts";

export type GeoIPTrackerOptions = {
  config: Config;
  countryPath: string;
  asnPath: string;
  stood: boolean;
  now: () => number;
  apply: (files: DatabaseFiles) => Promise<void>;
};

export function makeGeoIPTracker(options: GeoIPTrackerOptions) {
  const { config, stood, now, apply } = options;
  let countryPath = options.countryPath;
  let asnPath = options.asnPath;
  let updatedAt = earliestModTime(countryPath, asnPath);
  return {
    hasCountries: () => countryPath !== "",
    hasASNs: () => asnPath !== "",
    reported: () =>
      countryPath !== "" || asnPath !== ""
        ? { country: countryPath !== "", asn: asnPath !== "" }
        : { country: stood, asn: stood },
    status: (): GeoIPInfo =>
      countryPath === "" && asnPath === "" && stood
        ? { country: true, asn: true, country_path: "", asn_path: "", updated_at: undefined, age_days: 0 }
        : {
            country: countryPath !== "",
            asn: asnPath !== "",
            country_path: countryPath,
            asn_path: asnPath,
            updated_at: updatedAt,
            age_days: 0,
          },
    async update(sourceOverride: string): Promise<GeoIPInfo> {
      const source = sourceOverride || config.geoip.source || defaultGeoIPSource;
      const targets = geoipTargets(config);
      const at = now();
      await downloadGeoIP({ source, countryDest: targets.country, asnDest: targets.asn, now: at, env: process.env });
      const files = readDatabases(targets.country, targets.asn);
      new GeoIP(files); // validate before transferring
      await apply(files);
      const markers = geoipMarkers(config);
      if (config.geoip.country_db === "") {
        fs.mkdirSync(path.dirname(markers.country), { recursive: true });
        fs.writeFileSync(markers.country, "online\n", { mode: 0o600 });
      }
      if (config.geoip.asn_db === "") {
        fs.mkdirSync(path.dirname(markers.asn), { recursive: true });
        fs.writeFileSync(markers.asn, "online\n", { mode: 0o600 });
      }
      countryPath = targets.country;
      asnPath = targets.asn;
      updatedAt = at;
      return {
        country: countryPath !== "",
        asn: asnPath !== "",
        country_path: countryPath,
        asn_path: asnPath,
        updated_at: updatedAt,
        age_days: 0,
      };
    },
  };
}

function earliestModTime(...paths: string[]): number | undefined {
  let oldest: number | undefined;
  for (const file of paths) {
    if (file === "") continue;
    try {
      const mtime = Math.floor(fs.statSync(file).mtimeMs);
      if (oldest === undefined || mtime < oldest) oldest = mtime;
    } catch {
      // ignore missing file
    }
  }
  return oldest;
}
