// The settings an operator changes while kman runs, as opposed to kman.yaml, which is read at startup.
import { listSettings, putSetting } from "../store/settings.ts";
import type { Tx } from "../store/tx.ts";
import { readJSON } from "../token/json.ts";
import { quote } from "../token/text.ts";
import { checked, invalid } from "./errors.ts";
import { parseProxy } from "./proxies.ts";
import { array, boolean, encode, int, int64, object, read, string, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const Settings = object("Settings", {
  max_key_lifetime_seconds: int64.doc("The longest any virtual key may stay valid. No key is created or extended past it. Default 365 days."),
  default_key_ttl_seconds: int64.doc("How long a new virtual key stays valid unless told otherwise. At most the maximum key lifetime. Default 90 days."),
  spend_timezone: string.doc("The IANA time zone in which daily and monthly spend periods start at 00:00. Default UTC. A change takes effect when kman restarts."),
  expose_client_addresses: boolean.doc(
    "Whether the admin API may tell which client addresses used a key (GET /keys/{id}/clients), the networks a key was used from (GET /keys/{id}/places), and the client address of each event (GET /events and its stream). Off by default: an address is personal data, and it stays out of the API until an operator turns it on. Turning it on and off is audited.",
  ),
  learning_period_seconds: int64.doc(
    "How long, from its first forwarded request, a key's location rules (a new country, ASN, network or client) only record where it is used from, before they raise detections. A key's policy may set its own (learning_period). 0 is no learning period. Default 7 days, at most 90. A change applies at once, to keys that have already learned too: lowering it ends learning for the keys that have passed the shorter period, and raising it puts keys that had finished learning back into learning until the longer period, counted from each key's first forwarded request, has passed.",
  ),
  soft_budget_defaults: array(int).doc(
    "The percentages of each spend cap or soft budget that raise a warning when crossed, rising, for keys whose policy sets none (soft_budget_percents). Each warns once per day or month. Default 50, 80, 100; an empty list warns for no key that sets none. A change takes effect at the next check, within a minute.",
  ),
  retention: string.doc(
    "How long kman keeps events, hourly usage and delivered alerts: default (30 days of events and delivered alerts, 400 days of hourly usage) or keep_everything (never prune automatically). Changes apply without restarting.",
  ),
  update_check: boolean.doc("When true, kman asks the GitHub releases API once a day whether a newer release exists. Off by default. Changes apply without restarting."),
  trusted_proxies: array(string).doc("Addresses or CIDR networks of reverse proxies in front of the proxy listener whose X-Forwarded-For kman trusts. Changes apply without restarting."),
  dashboard_trusted_proxies: array(string).doc(
    "Addresses or CIDR networks of reverse proxies in front of the dashboard whose X-Forwarded-For kman trusts. Changes apply without restarting.",
  ),
});
export type Settings = Infer<typeof Settings>;

export const SettingsUpdate = object("SettingsUpdate", {
  max_key_lifetime_seconds: int64.optional,
  default_key_ttl_seconds: int64.optional,
  spend_timezone: string.optional,
  soft_budget_defaults: array(int).optional,
  learning_period_seconds: int64.optional,
  expose_client_addresses: boolean.optional,
  retention: string.optional,
  update_check: boolean.optional,
  trusted_proxies: array(string).optional,
  dashboard_trusted_proxies: array(string).optional,
});

const hour = 60 * 60;
const day = 24 * hour;
export const maxLifetime = 3650 * day; // finite: there is no "never"

export const defaultSettings: Settings = {
  max_key_lifetime_seconds: 365 * day,
  default_key_ttl_seconds: 90 * day,
  spend_timezone: "UTC",
  expose_client_addresses: false,
  learning_period_seconds: 7 * day,
  soft_budget_defaults: [50, 80, 100],
  retention: "default",
  update_check: false,
  trusted_proxies: [],
  dashboard_trusted_proxies: [],
};

// Each setting's name in the settings table and the audit log, in the order a change records them.
const keys: [key: string, field: keyof Settings][] = [
  ["max_key_lifetime", "max_key_lifetime_seconds"],
  ["default_key_ttl", "default_key_ttl_seconds"],
  ["spend_timezone", "spend_timezone"],
  ["soft_budget_defaults", "soft_budget_defaults"],
  ["expose_client_addresses", "expose_client_addresses"],
  ["learning_period", "learning_period_seconds"],
  ["retention", "retention"],
  ["update_check", "update_check"],
  ["trusted_proxies", "trusted_proxies"],
  ["dashboard_trusted_proxies", "dashboard_trusted_proxies"],
];

const json = (settings: Settings, field: keyof Settings) => encode<unknown>(Settings.fields[field], settings[field]);

// The settings in force. A stored one that this kman doesn't know is a newer kman's, and is left alone.
export function loadSettings(tx: Tx, defaults: Settings): Settings {
  const stored = listSettings(tx);
  const settings: Record<string, unknown> = { ...defaults };
  for (const [key, field] of keys) {
    const text = stored.get(key);
    if (text === undefined) continue;
    try {
      settings[field] = read<unknown>(Settings.fields[field], readJSON(text).value);
    } catch (err) {
      throw new Error(`admin: setting ${key} holds ${text}: ${(err as Error).message}`, { cause: err });
    }
  }
  return settings as Settings;
}

export const getSettings = (admin: Admin, caller: Caller): Settings => admin.read(caller, (tx) => loadSettings(tx, admin.options.settingDefaults));

// Changes the settings it is given, each with an audit entry of its own. They are checked together, so a lifetime and a
// TTL can move at once.
export async function updateSettings(admin: Admin, caller: Caller, update: Infer<typeof SettingsUpdate>): Promise<Settings> {
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const before = loadSettings(tx, admin.options.settingDefaults);
    const given = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
    if (Object.keys(given).length === 0) throw invalid("the update names no setting");
    const after: Settings = { ...before, ...given };
    check(after);
    for (const [key, field] of keys) {
      const [was, is] = [json(before, field), json(after, field)];
      if (was === is) continue;
      putSetting(tx, key, is, now);
      audit({ action: "settings.set", kind: "setting", id: key, before: was, after: is });
      effects.settings = after;
    }
    return after;
  });
}

const maxSoftBudgets = 10;
const maxSoftPercent = 1000;

function check(s: Settings): void {
  for (const [name, seconds] of [["max_key_lifetime", s.max_key_lifetime_seconds] as const, ["default_key_ttl", s.default_key_ttl_seconds] as const]) {
    if (seconds < hour || seconds > maxLifetime) throw invalid(`${name} must be between 1 hour and 3650 days`);
  }
  if (s.default_key_ttl_seconds > s.max_key_lifetime_seconds) throw invalid("default_key_ttl must not exceed max_key_lifetime");
  if (s.spend_timezone === "" || s.spend_timezone === "Local") throw invalid("spend_timezone must name an IANA time zone, such as UTC or Europe/Berlin");
  if (!isTimeZone(s.spend_timezone)) throw invalid(`spend_timezone ${quote(s.spend_timezone)} is not a time zone kman knows`);
  if (s.learning_period_seconds < 0 || s.learning_period_seconds > 90 * day) throw invalid("learning_period must be between 0 (none) and 90 days");
  if (s.soft_budget_defaults.length > maxSoftBudgets) throw invalid(`soft_budget_defaults holds at most ${maxSoftBudgets} percentages`);
  if (s.soft_budget_defaults.some((percent, i, all) => percent <= (all[i - 1] ?? 0) || percent > maxSoftPercent)) {
    throw invalid(`soft_budget_defaults must be rising percentages from 1 to ${maxSoftPercent}`);
  }
  if (!["default", "keep_everything"].includes(s.retention)) throw invalid(`retention ${quote(s.retention)} must be default or keep_everything`);
  for (const setting of ["trusted_proxies", "dashboard_trusted_proxies"] as const) for (const proxy of s[setting]) checked(() => parseProxy(setting, proxy));
}

// Intl takes a name in any case, and an offset such as +01:00. Neither is a zone's name.
function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    const { timeZone } = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions();
    return timeZone === name || timeZone.toLowerCase() !== name.toLowerCase();
  } catch {
    return false;
  }
}
