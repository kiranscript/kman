// What the control thread gives the admin module and its transports: ADR 0006 keeps them from reaching for it themselves.
import { getAssetKeys, getRawAsset } from "node:sea";
import { defaultSettings, type Settings } from "../admin/settings.ts";
import { Admin, type Options } from "../admin/service.ts";
import { createSetupToken, needsSetup } from "../admin/browser-auth.ts";
import { proxyNetworks } from "../admin/proxies.ts";
import { adminAPI, adminAPIAt } from "../adminapi/handler.ts";
import { prefix } from "../adminapi/openapi.ts";
import type { Config } from "../cmd/config.ts";
import { originURL, type Origin } from "../dashboard/origin.ts";
import { Dashboard } from "../dashboard/uiapi.ts";
import { clientAddress } from "../gateway/client-address.ts";
import { normalize, parsePolicy, type Normalized } from "../policy/policy.ts";
import { builtin } from "../pricing/builtin.ts";
import { presets } from "../profiles/presets.ts";
import { Registry, type Change } from "../registry/registry.ts";
import { formatAddress } from "../token/address.ts";
import type { Logger } from "../token/log.ts";
import type { Handler } from "./listeners.ts";
import { notYet } from "./not-yet.ts";

export const makeAdmin = (config: Config, rest: Pick<Options, "store" | "vault" | "now" | "publish" | "proxyURL" | "dashboardServed">): Admin =>
  new Admin({ ...rest, presets: presets(), settingDefaults: settingDefaults(config), normalizePolicy, priceSections, check });

// Does what the gateway thread will do with the change, in the same way, so that one which it can't take is never stored.
const check = (change: Change): void => new Registry().apply(structuredClone(change));

// Serves the admin listener. What is not the API's is left for later tickets, such as /metrics.
export function adminHandler(admin: Admin, log: Logger): Handler {
  const [api, other] = [adminAPI(admin, log), notYet("the admin listener")];
  return (req, res) => (req.url?.startsWith(`${prefix}/`) ? api : other)(req, res);
}

// Serves the dashboard at its origin, and leaves what is not its own to other.
export function dashboardHandler(admin: Admin, log: Logger, origin: Origin, other: Handler, trustedProxies: () => readonly string[]): { handler: Handler; stopStreams: () => void } {
  const dashboard = new Dashboard({
    origin,
    admin,
    log,
    clientIP: (req) => {
      const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], proxyNetworks(trustedProxies()));
      return address ? formatAddress(address.bytes) : "";
    },
    file: pageFile,
  });
  const api = "/ui/api/v1";
  dashboard.mount(api, adminAPIAt(api, admin, log, dashboard.authorize));
  return { handler: dashboard.wrap(other), stopStreams: () => dashboard.stopStreams() };
}

// A file of the React build, which build.mjs put into the executable.
const pageFiles = new Set(getAssetKeys().filter((key) => key.startsWith("ui/")));
const pageFile = (name: string) => (pageFiles.has(`ui/${name}`) ? new Uint8Array(getRawAsset(`ui/${name}`)) : undefined);

// Tells the operator where the dashboard is: the link that sets the password, until there is one.
export async function announce(admin: Admin, log: Logger, origin: Origin): Promise<void> {
  const url = `${originURL(origin)}/ui`;
  if (!needsSetup(admin)) return log.info("dashboard ready", { url: `${url}/` });
  const { token } = await createSetupToken(admin, { actor: "system:setup", clientIP: "" }, "setup");
  log.info("dashboard setup required", { url: `${url}/setup/${token}` });
}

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
