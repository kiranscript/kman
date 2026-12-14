import type { components } from "../../api/types.ts";

export type Settings = components["schemas"]["Settings"];
export type SettingsUpdate = components["schemas"]["SettingsUpdate"];

export const DAY_SECONDS = 24 * 60 * 60;
export const MIN_KEY_LIFETIME_SECONDS = 60 * 60; // 1 hour
export const MAX_KEY_LIFETIME_SECONDS = 3650 * DAY_SECONDS; // 3650 days
export const MAX_LEARNING_PERIOD_SECONDS = 90 * DAY_SECONDS; // 90 days
export const MAX_SOFT_BUDGETS = 10;
export const MAX_SOFT_PERCENT = 1000;

export const RETENTION_DEFAULT = "default";
export const RETENTION_KEEP_EVERYTHING = "keep_everything";

const ADMIN_TOKEN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const FALLBACK_TIMEZONES = [
  "UTC",
  "Africa/Cairo",
  "Africa/Johannesburg",
  "Africa/Lagos",
  "America/Anchorage",
  "America/Argentina/Buenos_Aires",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Mexico_City",
  "America/New_York",
  "America/Phoenix",
  "America/Sao_Paulo",
  "America/Toronto",
  "Asia/Bangkok",
  "Asia/Dubai",
  "Asia/Hong_Kong",
  "Asia/Kolkata",
  "Asia/Seoul",
  "Asia/Shanghai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Melbourne",
  "Australia/Sydney",
  "Europe/Amsterdam",
  "Europe/Berlin",
  "Europe/Dublin",
  "Europe/London",
  "Europe/Madrid",
  "Europe/Paris",
  "Europe/Stockholm",
  "Europe/Zurich",
  "Pacific/Auckland",
  "Pacific/Honolulu",
] as const;

const UNIT_SECONDS: Record<string, number> = {
  d: DAY_SECONDS,
  h: 3600,
  m: 60,
  s: 1,
};

function formatHumanLimit(seconds: number): string {
  if (seconds === 0) return "0s";
  if (seconds % DAY_SECONDS === 0) {
    const days = seconds / DAY_SECONDS;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${seconds}s`;
}

export function parseDurationInput(
  raw: string,
  opts: { minSeconds: number; maxSeconds: number; fieldLabel: string },
): { seconds?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: `${opts.fieldLabel} is required (for example 7d, 1d12h, or 3600).` };
  }

  let total: number;
  if (/^[0-9]+$/.test(trimmed)) {
    total = Number(trimmed);
  } else {
    const compact = trimmed.replace(/\s+/g, "").toLowerCase();
    const tokenRe = /([0-9]+)([dhms])/g;
    let consumed = 0;
    let sum = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(compact)) !== null) {
      if (match.index !== consumed) {
        return {
          error: `${opts.fieldLabel} must use whole units such as 7d, 1d12h, 30m, or seconds.`,
        };
      }
      consumed = tokenRe.lastIndex;
      const qty = Number(match[1]);
      const mult = UNIT_SECONDS[match[2]!];
      if (!Number.isSafeInteger(qty) || mult === undefined) {
        return { error: `${opts.fieldLabel} duration is out of range.` };
      }
      sum += qty * mult;
      if (!Number.isSafeInteger(sum)) {
        return { error: `${opts.fieldLabel} duration is too large.` };
      }
    }
    if (consumed !== compact.length || consumed === 0) {
      return {
        error: `${opts.fieldLabel} must use whole units such as 7d, 1d12h, 30m, or seconds.`,
      };
    }
    total = sum;
  }

  if (!Number.isSafeInteger(total) || total < 0) {
    return { error: `${opts.fieldLabel} must be a non-negative duration.` };
  }
  if (total < opts.minSeconds) {
    return {
      error: `${opts.fieldLabel} must be at least ${formatHumanLimit(opts.minSeconds)}.`,
    };
  }
  if (total > opts.maxSeconds) {
    return {
      error: `${opts.fieldLabel} must be at most ${formatHumanLimit(opts.maxSeconds)}.`,
    };
  }
  return { seconds: total };
}

export function formatDurationInput(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0s";
  }
  let rem = Math.floor(seconds);
  const parts: string[] = [];
  for (const [unit, size] of [
    ["d", DAY_SECONDS],
    ["h", 3600],
    ["m", 60],
    ["s", 1],
  ] as const) {
    const count = Math.floor(rem / size);
    if (count > 0) {
      parts.push(`${count}${unit}`);
      rem %= size;
    }
  }
  return parts.length > 0 ? parts.join("") : "0s";
}

let cachedSupportedTimeZones: string[] | null = null;

export function getSupportedTimeZones(): string[] {
  if (cachedSupportedTimeZones) {
    return cachedSupportedTimeZones;
  }
  let rawZones: string[] = [];
  try {
    const supportedValuesOf = (
      Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
    ).supportedValuesOf;
    if (typeof supportedValuesOf === "function") {
      rawZones = supportedValuesOf("timeZone");
    }
  } catch {
    rawZones = [];
  }

  const seen = new Set<string>(["UTC"]);
  const rest: string[] = [];
  const source = rawZones.length > 0 ? rawZones : [...FALLBACK_TIMEZONES];
  for (const zone of source) {
    if (!zone || zone === "UTC" || seen.has(zone)) continue;
    seen.add(zone);
    rest.push(zone);
  }
  cachedSupportedTimeZones = ["UTC", ...rest];
  return cachedSupportedTimeZones;
}

function normalizeZoneSearch(s: string): string {
  return s.trim().toLowerCase().replaceAll("_", " ");
}

export function filterTimeZones(zones: string[], query: string): string[] {
  const q = normalizeZoneSearch(query);
  if (!q) return zones;

  const exact: string[] = [];
  const prefix: string[] = [];
  const segmentPrefix: string[] = [];
  const substring: string[] = [];

  for (const zone of zones) {
    const norm = normalizeZoneSearch(zone);
    const rawLower = zone.toLowerCase();
    const matches = norm.includes(q) || rawLower.includes(query.trim().toLowerCase());
    if (!matches) continue;

    if (norm === q || rawLower === query.trim().toLowerCase()) {
      exact.push(zone);
    } else if (norm.startsWith(q)) {
      prefix.push(zone);
    } else if (norm.split("/").some((part) => part.startsWith(q))) {
      segmentPrefix.push(zone);
    } else {
      substring.push(zone);
    }
  }

  return [...exact, ...prefix, ...segmentPrefix, ...substring];
}

export function validateTimeZone(raw: string): { value?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      error: "Spend timezone must name an IANA time zone, such as UTC or Europe/Berlin.",
    };
  }
  if (trimmed.toLowerCase() === "local") {
    return {
      error: 'Spend timezone cannot be "Local"; name an IANA time zone, such as UTC or Europe/Berlin.',
    };
  }

  const zones = getSupportedTimeZones();
  const byLower = new Map<string, string>();
  for (const zone of zones) {
    byLower.set(zone.toLowerCase(), zone);
  }
  const direct = byLower.get(trimmed.toLowerCase());
  if (direct) {
    return { value: direct };
  }

  try {
    const resolved = new Intl.DateTimeFormat(undefined, { timeZone: trimmed }).resolvedOptions()
      .timeZone;
    if (resolved && resolved.toLowerCase() !== "local") {
      return { value: byLower.get(resolved.toLowerCase()) ?? resolved };
    }
  } catch {
    // Fall through to error message.
  }

  return {
    error: `Spend timezone "${trimmed}" is not a recognized IANA time zone.`,
  };
}

export function addSoftBudgetPercent(
  current: number[],
  rawInput: string,
): { next?: number[]; error?: string } {
  const cleaned = rawInput.trim().replace(/%+$/, "").trim();
  if (!/^[0-9]+$/.test(cleaned)) {
    return { error: "Enter a whole percentage between 1 and 1000." };
  }
  const pct = Number(cleaned);
  if (!Number.isSafeInteger(pct) || pct < 1 || pct > MAX_SOFT_PERCENT) {
    return { error: `Percentage must be between 1 and ${MAX_SOFT_PERCENT}.` };
  }
  if (current.includes(pct)) {
    return { error: `${pct}% is already in soft budget defaults.` };
  }
  if (current.length >= MAX_SOFT_BUDGETS) {
    return { error: `Soft budget defaults hold at most ${MAX_SOFT_BUDGETS} percentages.` };
  }
  const next = [...current, pct].sort((a, b) => a - b);
  return { next };
}

interface ParsedAddr {
  family: 4 | 6;
  value: bigint;
  is4In6: boolean;
}

function parseIPv4Groups(raw: string): number[] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseAddr(raw: string): ParsedAddr | null {
  if (!raw || raw.includes("%")) return null;
  if (!raw.includes(":")) {
    const octets = parseIPv4Groups(raw);
    if (!octets) return null;
    const value =
      (BigInt(octets[0]!) << 24n) |
      (BigInt(octets[1]!) << 16n) |
      (BigInt(octets[2]!) << 8n) |
      BigInt(octets[3]!);
    return { family: 4, value, is4In6: false };
  }

  const dblIdx = raw.indexOf("::");
  if (dblIdx !== -1 && raw.indexOf("::", dblIdx + 2) !== -1) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIPv4Groups(tok);
        if (!octets) return null;
        groups.push((octets[0]! << 8) | octets[1]!);
        groups.push((octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (dblIdx === -1) {
    const parsed = parseSide(raw);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  } else {
    const leftRaw = raw.slice(0, dblIdx);
    const rightRaw = raw.slice(dblIdx + 2);
    if (leftRaw.includes(".")) return null;
    const left = parseSide(leftRaw);
    const right = parseSide(rightRaw);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  const is4In6 =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  return { family: 6, value, is4In6 };
}

function formatAddr(family: 4 | 6, value: bigint): string {
  if (family === 4) {
    return [
      Number((value >> 24n) & 0xffn),
      Number((value >> 16n) & 0xffn),
      Number((value >> 8n) & 0xffn),
      Number(value & 0xffn),
    ].join(".");
  }

  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
  return `${left}::${right}`;
}

function parseCIDRBits(raw: string, family: 4 | 6): number | null {
  if (!/^[0-9]{1,3}$/.test(raw)) return null;
  if (raw.length > 1 && raw.startsWith("0")) return null;
  const bits = Number(raw);
  const maxBits = family === 4 ? 32 : 128;
  return bits >= 0 && bits <= maxBits ? bits : null;
}

function maskValue(family: 4 | 6, value: bigint, bits: number): bigint {
  const total = family === 4 ? 32 : 128;
  const shift = BigInt(total - bits);
  return (value >> shift) << shift;
}

export function validateProxyEntry(raw: string): { value?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: "Enter an IP address or CIDR network such as 10.0.0.0/8 or 127.0.0.1." };
  }
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      return { error: `"${trimmed}" is not an address or CIDR network such as 10.0.0.0/8.` };
    }
    const addr = parseAddr(parts[0]!);
    const bits = addr ? parseCIDRBits(parts[1]!, addr.family) : null;
    if (!addr || bits === null) {
      return { error: `"${trimmed}" is not an address or CIDR network such as 10.0.0.0/8.` };
    }
    const masked = maskValue(addr.family, addr.value, bits);
    return { value: `${formatAddr(addr.family, masked)}/${bits}` };
  }

  const addr = parseAddr(trimmed);
  if (!addr) {
    return { error: `"${trimmed}" is not an IP address or CIDR network such as 10.0.0.0/8.` };
  }
  const family = addr.is4In6 ? 4 : addr.family;
  const val = addr.is4In6 ? addr.value & 0xffffffffn : addr.value;
  return { value: formatAddr(family, val) };
}

export interface SettingsDraft {
  exposeClientAddresses: boolean;
  learningPeriod: string;
  defaultKeyTtl: string;
  maxKeyLifetime: string;
  spendTimezone: string;
  softBudgetDefaults: number[];
  retention: string;
  updateCheck: boolean;
  trustedProxies: string[];
  dashboardTrustedProxies: string[];
}

export interface SettingsDraftErrors {
  learningPeriod?: string;
  defaultKeyTtl?: string;
  maxKeyLifetime?: string;
  spendTimezone?: string;
  softBudgetDefaults?: string;
  retention?: string;
  trustedProxies?: string;
  dashboardTrustedProxies?: string;
}

export function draftFromSettings(s: Settings): SettingsDraft {
  return {
    exposeClientAddresses: s.expose_client_addresses,
    learningPeriod: formatDurationInput(s.learning_period_seconds),
    defaultKeyTtl: formatDurationInput(s.default_key_ttl_seconds),
    maxKeyLifetime: formatDurationInput(s.max_key_lifetime_seconds),
    spendTimezone: s.spend_timezone,
    softBudgetDefaults: [...(s.soft_budget_defaults ?? [])],
    retention: s.retention || RETENTION_DEFAULT,
    updateCheck: s.update_check,
    trustedProxies: [...(s.trusted_proxies ?? [])],
    dashboardTrustedProxies: [...(s.dashboard_trusted_proxies ?? [])],
  };
}

export function validateSettingsDraft(draft: SettingsDraft): {
  parsed?: Settings;
  errors: SettingsDraftErrors;
} {
  const errors: SettingsDraftErrors = {};

  const learningRes = parseDurationInput(draft.learningPeriod, {
    minSeconds: 0,
    maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
    fieldLabel: "Learning period",
  });
  if (learningRes.error) {
    errors.learningPeriod = learningRes.error;
  }

  const ttlRes = parseDurationInput(draft.defaultKeyTtl, {
    minSeconds: MIN_KEY_LIFETIME_SECONDS,
    maxSeconds: MAX_KEY_LIFETIME_SECONDS,
    fieldLabel: "Default key TTL",
  });
  if (ttlRes.error) {
    errors.defaultKeyTtl = ttlRes.error;
  }

  const maxRes = parseDurationInput(draft.maxKeyLifetime, {
    minSeconds: MIN_KEY_LIFETIME_SECONDS,
    maxSeconds: MAX_KEY_LIFETIME_SECONDS,
    fieldLabel: "Max key lifetime",
  });
  if (maxRes.error) {
    errors.maxKeyLifetime = maxRes.error;
  }

  if (
    ttlRes.seconds !== undefined &&
    maxRes.seconds !== undefined &&
    ttlRes.seconds > maxRes.seconds
  ) {
    errors.defaultKeyTtl = "Default key TTL must not exceed max key lifetime.";
  }

  const tzRes = validateTimeZone(draft.spendTimezone);
  if (tzRes.error) {
    errors.spendTimezone = tzRes.error;
  }

  if (draft.softBudgetDefaults.length > MAX_SOFT_BUDGETS) {
    errors.softBudgetDefaults = `Soft budget defaults hold at most ${MAX_SOFT_BUDGETS} percentages.`;
  } else {
    let prev = 0;
    for (const p of draft.softBudgetDefaults) {
      if (!Number.isInteger(p) || p <= prev || p > MAX_SOFT_PERCENT) {
        errors.softBudgetDefaults = `Soft budget defaults must be rising integers from 1 to ${MAX_SOFT_PERCENT}.`;
        break;
      }
      prev = p;
    }
  }

  if (draft.retention !== RETENTION_DEFAULT && draft.retention !== RETENTION_KEEP_EVERYTHING) {
    errors.retention = `Retention must be "${RETENTION_DEFAULT}" or "${RETENTION_KEEP_EVERYTHING}".`;
  }

  const normalizedTrusted: string[] = [];
  for (const raw of draft.trustedProxies) {
    const res = validateProxyEntry(raw);
    if (res.error) {
      errors.trustedProxies = res.error;
      break;
    }
    normalizedTrusted.push(res.value!);
  }

  const normalizedDashTrusted: string[] = [];
  for (const raw of draft.dashboardTrustedProxies) {
    const res = validateProxyEntry(raw);
    if (res.error) {
      errors.dashboardTrustedProxies = res.error;
      break;
    }
    normalizedDashTrusted.push(res.value!);
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }

  return {
    errors,
    parsed: {
      expose_client_addresses: draft.exposeClientAddresses,
      learning_period_seconds: learningRes.seconds!,
      default_key_ttl_seconds: ttlRes.seconds!,
      max_key_lifetime_seconds: maxRes.seconds!,
      spend_timezone: tzRes.value!,
      soft_budget_defaults: [...draft.softBudgetDefaults],
      retention: draft.retention,
      update_check: draft.updateCheck,
      trusted_proxies: normalizedTrusted,
      dashboard_trusted_proxies: normalizedDashTrusted,
    },
  };
}

function arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildSettingsPatch(
  base: Settings,
  next: Settings,
): { changedKeys: Array<keyof Settings>; patch: SettingsUpdate } {
  const changedKeys: Array<keyof Settings> = [];
  const patch: SettingsUpdate = {};

  if (base.expose_client_addresses !== next.expose_client_addresses) {
    changedKeys.push("expose_client_addresses");
    patch.expose_client_addresses = next.expose_client_addresses;
  }
  if (base.learning_period_seconds !== next.learning_period_seconds) {
    changedKeys.push("learning_period_seconds");
    patch.learning_period_seconds = next.learning_period_seconds;
  }
  if (base.default_key_ttl_seconds !== next.default_key_ttl_seconds) {
    changedKeys.push("default_key_ttl_seconds");
    patch.default_key_ttl_seconds = next.default_key_ttl_seconds;
  }
  if (base.max_key_lifetime_seconds !== next.max_key_lifetime_seconds) {
    changedKeys.push("max_key_lifetime_seconds");
    patch.max_key_lifetime_seconds = next.max_key_lifetime_seconds;
  }
  if (base.spend_timezone !== next.spend_timezone) {
    changedKeys.push("spend_timezone");
    patch.spend_timezone = next.spend_timezone;
  }
  if (!arraysEqual(base.soft_budget_defaults, next.soft_budget_defaults)) {
    changedKeys.push("soft_budget_defaults");
    patch.soft_budget_defaults = [...next.soft_budget_defaults];
  }
  if (base.retention !== next.retention) {
    changedKeys.push("retention");
    patch.retention = next.retention;
  }
  if (base.update_check !== next.update_check) {
    changedKeys.push("update_check");
    patch.update_check = next.update_check;
  }
  if (!arraysEqual(base.trusted_proxies, next.trusted_proxies)) {
    changedKeys.push("trusted_proxies");
    patch.trusted_proxies = [...next.trusted_proxies];
  }
  if (!arraysEqual(base.dashboard_trusted_proxies, next.dashboard_trusted_proxies)) {
    changedKeys.push("dashboard_trusted_proxies");
    patch.dashboard_trusted_proxies = [...next.dashboard_trusted_proxies];
  }

  return { changedKeys, patch };
}

export function validateAdminTokenName(name: string): string | undefined {
  if (!ADMIN_TOKEN_NAME_RE.test(name)) {
    return "Use 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit.";
  }
  return undefined;
}

export function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function formatTimestamp(iso?: string): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString();
}
