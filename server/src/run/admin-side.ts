// What the control thread gives the admin module and its transports: ADR 0006 keeps them from reaching for it themselves.
import { defaultSettings, type Settings } from "../admin/settings.ts";
import { Admin, type Options } from "../admin/service.ts";
import type { Config } from "../cmd/config.ts";
import { normalize, parsePolicy, type Normalized } from "../policy/policy.ts";
import { builtin } from "../pricing/builtin.ts";
import { presets } from "../profiles/presets.ts";

export const makeAdmin = (config: Config, rest: Pick<Options, "store" | "vault" | "now" | "publish" | "proxyURL" | "dashboardServed">): Admin =>
  new Admin({ ...rest, presets: presets(), settingDefaults: settingDefaults(config), normalizePolicy, priceSections });

// The settings that kman.yaml also has hold until an operator changes them.
export const settingDefaults = (config: Config): Settings => ({
  ...defaultSettings,
  retention: config.retention || defaultSettings.retention,
  update_check: config.update_check,
  trusted_proxies: config.trusted_proxies,
  dashboard_trusted_proxies: config.dashboard.trusted_proxies,
});

const noCountryDatabase =
  "allowed_countries needs a GeoIP country database, and this kman has none: " +
  "download GeoIP databases in Settings -> GeoIP (/ui/settings/geoip) (or set geoip.country_db in kman.yaml and restart kman), then set the policy again";

// A country lock that nothing could check is refused where it is set, with what to do, and never stored to fail a request
// later. Until #310 there is no database, so that is each of them.
function normalizePolicy(policy: string): Normalized {
  const normalized = normalize(policy);
  if (parsePolicy(normalized.policy).allowedCountries.length > 0) throw new Error(`the policy: ${noCountryDatabase}`);
  return normalized;
}

const priceSections = (model: string): string[] => builtin().all().filter((row) => row.model === model).map(({ preset }) => preset || "global");
