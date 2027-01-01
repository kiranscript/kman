// The settings an operator changes while kman runs, as opposed to kman.yaml, which is read at startup.
import { listSettings, putSetting } from "../store/settings.ts";
import type { Tx } from "../store/tx.ts";
import { readJSON } from "../token/json.ts";
import { quote } from "../token/text.ts";
import { checked, invalid } from "./errors.ts";
import { parseProxy } from "./proxies.ts";
import { encode, read, type Infer } from "./schema.ts";
import { Settings, SettingsUpdate } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { Settings, SettingsUpdate };
export type Settings = Infer<typeof Settings>;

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
