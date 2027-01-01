// Which GeoIP databases kman starts with: those kman.yaml names, or those it downloaded.
import fs from "node:fs";
import path from "node:path";
import { GeoIP, readDatabases } from "../policy/geoip.ts";
import { errorCode } from "../token/text.ts";
import type { Config } from "./config.ts";

// The files of the databases that are in use, empty for none.
export type GeoIPPaths = { country: string; asn: string };

type Settings = Pick<Config, "data_dir" | "geoip">;

// Where a download goes.
export const geoipTargets = ({ data_dir, geoip }: Settings): GeoIPPaths => ({
  country: geoip.country_db || path.join(data_dir, "geoip", "dbip-country-lite.mmdb"),
  asn: geoip.asn_db || path.join(data_dir, "geoip", "dbip-asn-lite.mmdb"),
});

// What a download leaves beside a database once it is in use. Without it, a file there is not one that kman opens.
export const geoipMarkers = ({ data_dir }: Settings): GeoIPPaths => ({
  country: path.join(data_dir, "geoip", ".online-country"),
  asn: path.join(data_dir, "geoip", ".online-asn"),
});

// Opens the databases, if there are any. One that can't be opened is an error: kman never starts as though it could check
// a country lock when it can't.
export function openGeoIP(config: Settings): { geoip: GeoIP | undefined; paths: GeoIPPaths } {
  const [targets, markers] = [geoipTargets(config), geoipMarkers(config)];
  const downloaded = (which: keyof GeoIPPaths) => (fs.existsSync(markers[which]) && fs.existsSync(targets[which]) ? targets[which] : "");
  const paths = { country: config.geoip.country_db || downloaded("country"), asn: config.geoip.asn_db || downloaded("asn") };
  if (paths.country === "" && paths.asn === "") return { geoip: undefined, paths };
  try {
    return { geoip: new GeoIP(readDatabases(paths.country, paths.asn)), paths };
  } catch (err) {
    const advice = errorCode((err as Error).cause) === "ENOENT" ? ": download the GeoIP databases in Settings -> GeoIP (/ui/settings/geoip), or supply your own .mmdb files" : "";
    throw new Error(`geoip: ${(err as Error).message}${advice}`, { cause: err });
  }
}
