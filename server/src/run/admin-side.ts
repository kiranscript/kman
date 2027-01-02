// What the control thread gives the admin module and its transports: ADR 0006 keeps them from reaching for it themselves.
import { getAssetKeys, getRawAsset } from "node:sea";
import type { KeySpend, ReadSpend } from "../admin/keys.ts";
import type { PriceModel, PriceTable } from "../admin/prices.ts";
import type { Infer } from "../admin/schema.ts";
import { defaultSettings, type Settings } from "../admin/settings.ts";
import { Admin, type Options } from "../admin/service.ts";
import { createSetupToken, needsSetup } from "../admin/browser-auth.ts";
import { proxyNetworks } from "../admin/proxies.ts";
import { adminAPI, adminAPIAt } from "../adminapi/handler.ts";
import { prefix } from "../adminapi/openapi.ts";
import { routes as adminRoutes } from "../adminapi/routes.ts";
import type { Config } from "../cmd/config.ts";
import { originURL, type Origin } from "../dashboard/origin.ts";
import { systemHandler } from "../dashboard/system.ts";
import { Dashboard } from "../dashboard/uiapi.ts";
import { clientAddress } from "../gateway/client-address.ts";
import { wouldRefuse } from "../gateway/judge.ts";
import { Meter, type Spent } from "../meter/meter.ts";
import { compile } from "../policy/evaluate.ts";
import { normalize, parsePolicy, type Normalized } from "../policy/policy.ts";
import { builtin } from "../pricing/builtin.ts";
import { staleAfter, type Listed, type Prices } from "../pricing/table.ts";
import { presets } from "../profiles/presets.ts";
import { liveUpstream, Registry, type Change } from "../registry/registry.ts";
import { formatAddress } from "../token/address.ts";
import type { Logger } from "../token/log.ts";
import type { Handler } from "./listeners.ts";
import type { ServedDashboard } from "./messages.ts";
import { isRead, metricsToAdmins, pathOf } from "./metrics.ts";
import { notYet } from "./not-yet.ts";

export const makeAdmin = (
  config: Config,
  rest: Pick<
    Options,
    | "store"
    | "vault"
    | "now"
    | "publish"
    | "proxyURL"
    | "dashboardURL"
    | "dashboardServed"
    | "demo"
    | "events"
    | "alerts"
    | "geoip"
    | "geoipStatus"
    | "updateGeoIP"
    | "update"
    | "backup"
    | "prepareBackup"
    | "drainBackups"
    | "applyRestore"
    | "buildInfo"
    | "keySource"
    | "keySourceType"
    | "masterKeyFile"
  >,
  readSpend: (keyIds: string[]) => Promise<KeysSpent>,
  hasCountries: () => boolean,
  inForce: Prices,
): Admin =>
  new Admin({
    ...rest, presets: presets(), settingDefaults: settingDefaults(config), normalizePolicy: normalizePolicy(hasCountries), prices, spend: spendOf(readSpend), check,
    tryPolicy: tryPolicy(inForce, rest.now),
  });

// Judges what a key sent as the gateway thread would under another policy, on a meter of its own.
const tryPolicy =
  (prices: Prices, now: () => number): NonNullable<Options["tryPolicy"]> =>
  (upstream, version, policy) => {
    const ruled = { key: { id: "", compiled: compile(version, policy) }, upstream: liveUpstream(upstream) };
    const meter = new Meter({ prices, monotonic: () => 0 });
    return (method, path, model) => wouldRefuse(ruled, meter, now(), method, path, model);
  };

// Does what the gateway thread will do with the change, in the same way, so that one which it can't take is never stored.
const check = (change: Change): void => new Registry().apply(structuredClone(change));

// Serves the admin listener: the API and the metrics.
export function adminHandler(admin: Admin, log: Logger, metrics: () => string): Handler {
  const [api, counted, other] = [adminAPI(admin, log), metricsToAdmins(admin, log, metrics), notYet("the admin listener")];
  return (req, res) => (req.url?.startsWith(`${prefix}/`) ? api : pathOf(req) === "/metrics" && isRead(req) ? counted : other)(req, res);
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
  // Browser live feeds use /ui/api/stream (which enforces session revocation, expiry, stream caps and write deadlines).
  dashboard.mount(api, adminAPIAt(api, admin, log, dashboard.authorize, adminRoutes.filter((route) => route.kind !== "stream")));
  dashboard.mount("/ui/api/system", systemHandler(dashboard, admin, log, origin));
  return { handler: dashboard.wrap(other), stopStreams: () => dashboard.stopStreams() };
}

// A file of the React build, which build.mjs put into the executable.
const pageFiles = new Set(getAssetKeys().filter((key) => key.startsWith("ui/")));
const pageFile = (name: string) => (pageFiles.has(`ui/${name}`) ? new Uint8Array(getRawAsset(`ui/${name}`)) : undefined);

// Tells the operator where the dashboard is: the link that sets the password, until there is one.
export async function announce(admin: Admin, log: Logger, origin: Origin): Promise<ServedDashboard> {
  const url = originURL(origin);
  if (!needsSetup(admin)) {
    log.info("dashboard ready", { url: `${url}/ui/` });
    return { url, setupURL: "" };
  }
  const { token } = await createSetupToken(admin, { actor: "system:setup", clientIP: "" }, "setup");
  const setupURL = `${url}/ui/setup/${token}`;
  log.info("dashboard setup required", { url: setupURL });
  return { url, setupURL };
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
// later.
const normalizePolicy = (hasCountries: () => boolean) => (policy: string): Normalized => {
  const normalized = normalize(policy);
  if (parsePolicy(normalized.policy).allowedCountries.length > 0 && !hasCountries()) throw new Error(`the policy: ${noCountryDatabase}`);
  return normalized;
};

// What keys have spent, as the meter has it.
export type KeysSpent = { day: Spent; month: Spent }[];

const spendOf =
  (read: (keyIds: string[]) => Promise<KeysSpent>): ReadSpend =>
  async (keys) => {
    const spent = await read(keys.map(({ id }) => id));
    return keys.map(({ policy }, i): Infer<typeof KeySpend> => {
      const { dailyCapMicro, monthlyCapMicro } = capsOf(policy);
      return { today: shownSpend(spent[i].day, dailyCapMicro), month: shownSpend(spent[i].month, monthlyCapMicro), warn_percents: [] };
    });
  };

// A policy that kman can't read has no caps to show.
function capsOf(policy: string): { dailyCapMicro: bigint; monthlyCapMicro: bigint } {
  try {
    return parsePolicy(policy);
  } catch {
    return { dailyCapMicro: 0n, monthlyCapMicro: 0n };
  }
}

const shownSpend = ({ label, costMicro, estimatedMicro, reservedMicro, requests, unmetered }: Spent, cap: bigint) => ({
  period: label, cost_micro: costMicro, estimated_micro: estimatedMicro, reserved_micro: reservedMicro, requests, unmetered_requests: unmetered, cap_micro: cap, projected_micro: 0n,
});

let table: PriceTable | undefined;

// The built-in price table as admin serves it.
const prices = (): PriceTable => (table ??= { generatedAt: builtin().generatedAt.getTime(), staleAfterMs: staleAfter, models: builtin().all().map(priceModel) });

function priceModel({ preset, model, entry }: Listed): Infer<typeof PriceModel> {
  const optional = (price: Listed["entry"]["cached"]) => (price === undefined ? undefined : BigInt(price));
  return {
    preset, model, mode: entry.mode, input_micro: BigInt(entry.input), output_micro: BigInt(entry.output),
    cached_micro: optional(entry.cached), cache_write_micro: optional(entry.cacheWrite), audio_input_micro: optional(entry.audioInput), audio_output_micro: optional(entry.audioOutput),
    max_output: BigInt(entry.maxOutput), reviewed: entry.reviewed, context_window: BigInt(entry.contextWindow),
    long_context: entry.long.map(({ above, input, output }) => ({ above_tokens: BigInt(above), input_micro: BigInt(input), output_micro: BigInt(output) })),
    service_tiers: [...entry.tiers.keys()].sort(), per_minute_micro: BigInt(entry.perMinute), per_text_input_micro: BigInt(entry.perTextInput),
    tool_fees: Array.from(entry.toolFees, ([tool, fee]) => ({ tool, micro: BigInt(fee) })).sort((a, b) => (a.tool < b.tool ? -1 : 1)),
  };
}
