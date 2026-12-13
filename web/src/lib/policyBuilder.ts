import type { components } from "../api/types.ts";

export type KeySchema = components["schemas"]["Key"];

export const DETECTION_RULES = [
  {
    id: "new_country",
    label: "New country",
    description: "Alert when the key is used from a country never seen before.",
  },
  {
    id: "new_asn",
    label: "New network operator (ASN)",
    description: "Alert when the key is used from an autonomous system never seen before.",
  },
  {
    id: "new_network",
    label: "New network (/24 or /64)",
    description: "Alert when the key is used from an IP subnet never seen before.",
  },
  {
    id: "new_client",
    label: "New client",
    description: "Alert when the key is called with a reduced User-Agent never seen before.",
  },
  {
    id: "retired_secret",
    label: "Retired secret use",
    description: "Alert if a rotated-out secret is presented after its grace period.",
  },
] as const;

export type DetectionRuleName = (typeof DETECTION_RULES)[number]["id"];

export interface WirePolicy {
  allowed_paths?: string[];
  allowed_models?: string[];
  allowed_cidrs?: string[];
  allowed_countries?: string[];
  rpm_limit?: number;
  daily_cap_micro?: number;
  monthly_cap_micro?: number;
  daily_budget_micro?: number;
  monthly_budget_micro?: number;
  soft_budget_percents?: number[];
  learning_period?: string;
  detect?: Partial<Record<DetectionRuleName, boolean>>;
  [key: string]: unknown;
}

export interface PolicyDraft {
  dailyCapDollars: string;
  monthlyCapDollars: string;
  dailyBudgetDollars: string;
  monthlyBudgetDollars: string;
  softBudgetPercents: string;
  allowedCidrs: string;
  allowedCountries: string;
  allowedModels: string;
  allowedPaths: string;
  rpmLimit: string;
  learningPeriod: string;
  detect: Record<DetectionRuleName, boolean>;
}

export type PolicyFieldKey = Exclude<keyof PolicyDraft, "detect">;
export type PolicyFieldErrors = Partial<Record<PolicyFieldKey, string>>;

const KNOWN_POLICY_KEYS = new Set<string>([
  "allowed_paths",
  "allowed_models",
  "allowed_cidrs",
  "allowed_countries",
  "rpm_limit",
  "daily_cap_micro",
  "monthly_cap_micro",
  "daily_budget_micro",
  "monthly_budget_micro",
  "soft_budget_percents",
  "learning_period",
  "detect",
]);

const MAX_MICRO_DOLLARS = 9_000_000_000_000_000; // safe integer bound (< 2^53)
const MAX_CIDRS = 64;
const MAX_COUNTRIES = 250;
const MAX_MODELS = 256;
const MAX_PATHS = 64;
const MAX_RPM = 1_000_000;
const MAX_SOFT_PERCENTS = 10;
const MAX_SOFT_PERCENT = 1000;
const MAX_LEARNING_SECONDS = 90 * 24 * 3600;
const NEAR_SPEND_CAP = 0.8;
const EXPIRING_SOON_MS = 7 * 24 * 3600 * 1000;

const KEY_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const TAG_RE = /^[a-z0-9][a-z0-9._:-]{0,62}$/;

export function validateKeyName(name: string): string | undefined {
  if (name === "") return undefined;
  if (!KEY_NAME_RE.test(name)) {
    return "Use 1 to 63 lowercase letters (a-z), digits (0-9), '.', '_', or '-', starting with a letter or digit.";
  }
  return undefined;
}

export function parseTagsInput(raw: string): { tags: string[]; error?: string } {
  const parts = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length > 32) {
    return { tags: [], error: "At most 32 tags are allowed." };
  }
  const seen = new Set<string>();
  for (const tag of parts) {
    if (!TAG_RE.test(tag)) {
      return {
        tags: [],
        error: `Tag "${tag}": use 1 to 63 lowercase a-z, 0-9, '.', '_', ':', or '-', starting with a letter or digit.`,
      };
    }
    if (seen.has(tag)) {
      return { tags: [], error: `Tag "${tag}" is listed twice.` };
    }
    seen.add(tag);
  }
  return { tags: parts };
}

export function dollarsToMicro(raw: string): { micro?: number; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return {};
  const withoutDollar = trimmed.startsWith("$") ? trimmed.slice(1).trim() : trimmed;
  if (withoutDollar === "" || withoutDollar.startsWith("-")) {
    return { error: "Write a positive dollar amount such as 5 or 2.50, or leave empty for none." };
  }
  const parts = withoutDollar.split(".");
  if (parts.length > 2) {
    return { error: "Write dollars such as 25 or 2.50, with at most six decimal places." };
  }
  const wholeStr = parts[0] ?? "";
  const fracStr = parts[1] ?? "";
  if (!/^\d+$/.test(wholeStr) || (parts.length === 2 && !/^\d+$/.test(fracStr)) || fracStr.length > 6) {
    return { error: "Write dollars such as 25 or 2.50, with at most six decimal places." };
  }
  const whole = Number.parseInt(wholeStr, 10);
  const frac = Number.parseInt(fracStr.padEnd(6, "0"), 10);
  if (!Number.isSafeInteger(whole) || whole > Math.floor(MAX_MICRO_DOLLARS / 1_000_000)) {
    return { error: "That amount is too large." };
  }
  const micro = whole * 1_000_000 + frac;
  if (micro <= 0) {
    return { error: "An amount of 0 is refused; leave the field empty for no limit." };
  }
  return { micro };
}

export function microToDollarsInput(micro?: number): string {
  if (!micro || micro <= 0) return "";
  if (micro % 1_000_000 === 0) {
    return String(micro / 1_000_000);
  }
  const whole = Math.floor(micro / 1_000_000);
  let frac = String(micro % 1_000_000).padStart(6, "0");
  while (frac.length > 2 && frac.endsWith("0")) {
    frac = frac.slice(0, -1);
  }
  return `${whole}.${frac}`;
}

export function formatMicroUSD(micro = 0): string {
  const abs = Math.abs(micro);
  const sign = micro < 0 ? "-" : "";
  const dollars = abs / 1_000_000;
  if (abs === 0) return "$0.00";
  if (abs < 100_000 && abs % 10_000 !== 0) {
    return `${sign}$${dollars.toFixed(4)}`;
  }
  return `${sign}$${dollars.toFixed(2)}`;
}

interface ParsedCidr {
  family: 4 | 6;
  addr: bigint;
  bits: number;
  rawAddrHasHostBits: boolean;
  maskedText: string;
}

function parseIPv4(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function formatIPv4(addr: bigint): string {
  return [
    Number((addr >> 24n) & 0xffn),
    Number((addr >> 16n) & 0xffn),
    Number((addr >> 8n) & 0xffn),
    Number(addr & 0xffn),
  ].join(".");
}

function parseIPv6(raw: string): { addr: bigint; isIPv4Mapped: boolean } | null {
  if (raw.includes("%")) return null; // zone not allowed
  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIPv4(tok);
        if (v4 === null) return null;
        words.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  let hextets: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSide(raw);
    if (!all || all.length !== 8) return null;
    hextets = all;
  }

  let addr = 0n;
  for (const h of hextets) {
    addr = (addr << 16n) | BigInt(h);
  }
  const isIPv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  return { addr, isIPv4Mapped };
}

function formatIPv6(addr: bigint): string {
  const hextets: number[] = [];
  for (let i = 7; i >= 0; i--) {
    hextets.push(Number((addr >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (hextets[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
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
    return hextets.map((h) => h.toString(16)).join(":");
  }
  const left = hextets.slice(0, bestStart).map((h) => h.toString(16)).join(":");
  const right = hextets.slice(bestStart + bestLen).map((h) => h.toString(16)).join(":");
  return `${left}::${right}`;
}

function prefixMask(totalBits: number, bits: number): bigint {
  const allOnes = (1n << BigInt(totalBits)) - 1n;
  if (bits === 0) return 0n;
  const hostMask = (1n << BigInt(totalBits - bits)) - 1n;
  return allOnes ^ hostMask;
}

function parseCidrInternal(raw: string): { parsed?: ParsedCidr; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { error: "A network entry cannot be empty." };
  }
  const slashIdx = trimmed.indexOf("/");
  const addrPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const bitsPart = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : null;

  const v4 = parseIPv4(addrPart);
  if (v4 !== null) {
    let bits = 32;
    if (bitsPart !== null) {
      if (!/^\d{1,2}$/.test(bitsPart)) {
        return { error: "Use an address or a network such as 203.0.113.0/24." };
      }
      bits = Number.parseInt(bitsPart, 10);
      if (bits < 0 || bits > 32) {
        return { error: "IPv4 prefix length must be between 1 and 32." };
      }
    }
    if (bits === 0) {
      return { error: "That is every address. To allow every address, leave Allowed networks empty." };
    }
    const mask = prefixMask(32, bits);
    const masked = v4 & mask;
    return {
      parsed: {
        family: 4,
        addr: masked,
        bits,
        rawAddrHasHostBits: masked !== v4,
        maskedText: `${formatIPv4(masked)}/${bits}`,
      },
    };
  }

  const v6 = parseIPv6(addrPart);
  if (v6 !== null) {
    if (v6.isIPv4Mapped) {
      return { error: "Write an IPv4 network as IPv4, such as 203.0.113.0/24." };
    }
    let bits = 128;
    if (bitsPart !== null) {
      if (!/^\d{1,3}$/.test(bitsPart)) {
        return { error: "Use an address or a network such as 2001:db8::/32." };
      }
      bits = Number.parseInt(bitsPart, 10);
      if (bits < 0 || bits > 128) {
        return { error: "IPv6 prefix length must be between 1 and 128." };
      }
    }
    if (bits === 0) {
      return { error: "That is every address. To allow every address, leave Allowed networks empty." };
    }
    const mask = prefixMask(128, bits);
    const masked = v6.addr & mask;
    return {
      parsed: {
        family: 6,
        addr: masked,
        bits,
        rawAddrHasHostBits: masked !== v6.addr,
        maskedText: `${formatIPv6(masked)}/${bits}`,
      },
    };
  }

  return { error: "Use an address or a network such as 203.0.113.0/24." };
}

export function validateAndNormalizeCidr(raw: string): { cidr?: string; error?: string } {
  const { parsed, error } = parseCidrInternal(raw);
  if (error || !parsed) {
    return { error: error ?? "Invalid network." };
  }
  if (parsed.rawAddrHasHostBits) {
    return { error: `Host bits are set past its prefix; did you mean ${parsed.maskedText}?` };
  }
  return { cidr: parsed.maskedText };
}

export function isCidrCovered(candidateCidrOrIp: string, allowedList: string[]): boolean {
  const candidate = parseCidrInternal(candidateCidrOrIp).parsed;
  if (!candidate) return false;
  for (const entry of allowedList) {
    const allowed = parseCidrInternal(entry).parsed;
    if (!allowed || allowed.family !== candidate.family || allowed.bits > candidate.bits) {
      continue;
    }
    const totalBits = allowed.family === 4 ? 32 : 128;
    const mask = prefixMask(totalBits, allowed.bits);
    if ((candidate.addr & mask) === allowed.addr) {
      return true;
    }
  }
  return false;
}

export function appendCidrToDraftText(currentText: string, cidr: string): string {
  const existing = splitCommasAndSpaces(currentText);
  if (isCidrCovered(cidr, existing)) {
    return currentText;
  }
  return existing.length === 0 ? cidr : `${currentText.trimEnd()}\n${cidr}`;
}

function splitCommasAndSpaces(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseLearningPeriodSeconds(raw: string): { seconds?: number; normalized?: string; error?: string } {
  const s = raw.trim();
  if (s === "") return {};
  if (s === "0") return { seconds: 0, normalized: "0s" };
  const daysMatch = /^(-?\d+)d$/.exec(s);
  if (daysMatch) {
    const days = Number.parseInt(daysMatch[1]!, 10);
    if (!Number.isFinite(days) || days < 0 || days * 24 * 3600 > MAX_LEARNING_SECONDS) {
      return { error: "Use 0s to 90d, such as 3d or 36h." };
    }
    return { seconds: days * 24 * 3600, normalized: days === 0 ? "0s" : `${days}d` };
  }

  const re = /(\d+)(ns|us|µs|ms|s|m|h)/g;
  let totalSeconds = 0;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(s)) !== null) {
    if (match.index !== consumed) {
      return { error: "Use a duration such as 3d, 36h, 1h30m, or 0s." };
    }
    consumed = re.lastIndex;
    const val = Number.parseInt(match[1]!, 10);
    const unit = match[2]!;
    if (unit === "h") totalSeconds += val * 3600;
    else if (unit === "m") totalSeconds += val * 60;
    else if (unit === "s") totalSeconds += val;
    else totalSeconds += val / 1000;
  }
  if (consumed !== s.length) {
    return { error: "Use a duration such as 3d, 36h, 1h30m, or 0s." };
  }
  if (totalSeconds < 0 || totalSeconds > MAX_LEARNING_SECONDS) {
    return { error: "Use 0s to 90d, such as 3d or 36h." };
  }
  return { seconds: totalSeconds, normalized: formatDurationShortest(Math.round(totalSeconds)) };
}

function formatDurationShortest(seconds: number): string {
  if (seconds <= 0) return "0s";
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  let out = "";
  if (h > 0) out += `${h}h`;
  if (m > 0) out += `${m}m`;
  if (s > 0) out += `${s}s`;
  return out || "0s";
}

function defaultDetectMap(): Record<DetectionRuleName, boolean> {
  return {
    new_country: true,
    new_asn: true,
    new_network: true,
    new_client: true,
    retired_secret: true,
  };
}

export function parsePolicyToDraft(rawPolicy: unknown): {
  draft: PolicyDraft;
  hasUnknownFields: boolean;
  unknownKeys: string[];
  preservedUnknown: Record<string, unknown>;
} {
  const obj =
    rawPolicy && typeof rawPolicy === "object" && !Array.isArray(rawPolicy)
      ? (rawPolicy as Record<string, unknown>)
      : {};

  const unknownKeys: string[] = [];
  const preservedUnknown: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!KNOWN_POLICY_KEYS.has(k)) {
      unknownKeys.push(k);
      preservedUnknown[k] = v;
    }
  }

  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
  const numList = (v: unknown): number[] =>
    Array.isArray(v) ? v.filter((item): item is number => typeof item === "number") : [];
  const posNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

  const detect = defaultDetectMap();
  if (obj.detect && typeof obj.detect === "object" && !Array.isArray(obj.detect)) {
    const rawDetect = obj.detect as Record<string, unknown>;
    for (const rule of DETECTION_RULES) {
      if (rawDetect[rule.id] === false) {
        detect[rule.id] = false;
      }
    }
  }

  const rpm = posNum(obj.rpm_limit);
  const draft: PolicyDraft = {
    dailyCapDollars: microToDollarsInput(posNum(obj.daily_cap_micro)),
    monthlyCapDollars: microToDollarsInput(posNum(obj.monthly_cap_micro)),
    dailyBudgetDollars: microToDollarsInput(posNum(obj.daily_budget_micro)),
    monthlyBudgetDollars: microToDollarsInput(posNum(obj.monthly_budget_micro)),
    softBudgetPercents: numList(obj.soft_budget_percents).join(", "),
    allowedCidrs: strList(obj.allowed_cidrs).join("\n"),
    allowedCountries: strList(obj.allowed_countries).join(", "),
    allowedModels: strList(obj.allowed_models).join("\n"),
    allowedPaths: strList(obj.allowed_paths).join("\n"),
    rpmLimit: rpm ? String(rpm) : "",
    learningPeriod: typeof obj.learning_period === "string" ? obj.learning_period : "",
    detect,
  };

  return {
    draft,
    hasUnknownFields: unknownKeys.length > 0,
    unknownKeys,
    preservedUnknown,
  };
}

function hasControlOrSpace(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function buildPolicyFromDraft(
  draft: PolicyDraft,
  preservedUnknown?: Record<string, unknown>,
): { policy: WirePolicy; errors: PolicyFieldErrors } {
  const errors: PolicyFieldErrors = {};
  const policy: WirePolicy = preservedUnknown ? { ...preservedUnknown } : {};

  // Spend caps and soft budgets
  const dailyCap = dollarsToMicro(draft.dailyCapDollars);
  if (dailyCap.error) errors.dailyCapDollars = dailyCap.error;
  else if (dailyCap.micro) policy.daily_cap_micro = dailyCap.micro;

  const monthlyCap = dollarsToMicro(draft.monthlyCapDollars);
  if (monthlyCap.error) errors.monthlyCapDollars = monthlyCap.error;
  else if (monthlyCap.micro) policy.monthly_cap_micro = monthlyCap.micro;

  const dailyBudget = dollarsToMicro(draft.dailyBudgetDollars);
  if (dailyBudget.error) errors.dailyBudgetDollars = dailyBudget.error;
  else if (dailyBudget.micro) policy.daily_budget_micro = dailyBudget.micro;

  const monthlyBudget = dollarsToMicro(draft.monthlyBudgetDollars);
  if (monthlyBudget.error) errors.monthlyBudgetDollars = monthlyBudget.error;
  else if (monthlyBudget.micro) policy.monthly_budget_micro = monthlyBudget.micro;

  if (
    !errors.monthlyCapDollars &&
    dailyCap.micro &&
    monthlyCap.micro &&
    monthlyCap.micro < dailyCap.micro
  ) {
    errors.monthlyCapDollars = "The monthly cap cannot be below the daily cap.";
  }
  if (
    !errors.dailyBudgetDollars &&
    dailyCap.micro &&
    dailyBudget.micro &&
    dailyBudget.micro > dailyCap.micro
  ) {
    errors.dailyBudgetDollars =
      "The daily soft budget cannot exceed the daily cap (it warns before the cap refuses).";
  }
  if (
    !errors.monthlyBudgetDollars &&
    monthlyCap.micro &&
    monthlyBudget.micro &&
    monthlyBudget.micro > monthlyCap.micro
  ) {
    errors.monthlyBudgetDollars =
      "The monthly soft budget cannot exceed the monthly cap (it warns before the cap refuses).";
  }
  if (
    !errors.monthlyBudgetDollars &&
    dailyBudget.micro &&
    monthlyBudget.micro &&
    monthlyBudget.micro < dailyBudget.micro
  ) {
    errors.monthlyBudgetDollars = "The monthly soft budget cannot be below the daily soft budget.";
  }

  // Soft budget percents
  const rawPercents = splitCommasAndSpaces(draft.softBudgetPercents);
  if (rawPercents.length > 0) {
    if (rawPercents.length > MAX_SOFT_PERCENTS) {
      errors.softBudgetPercents = `At most ${MAX_SOFT_PERCENTS} percentages are allowed.`;
    } else {
      const nums: number[] = [];
      let prev = 0;
      for (const word of rawPercents) {
        const clean = word.endsWith("%") ? word.slice(0, -1) : word;
        if (!/^\d+$/.test(clean)) {
          errors.softBudgetPercents =
            "Write rising percentages from 1 to 1000, such as 50, 80, 100.";
          break;
        }
        const n = Number.parseInt(clean, 10);
        if (n <= prev || n > MAX_SOFT_PERCENT) {
          errors.softBudgetPercents =
            "Write strictly rising percentages from 1 to 1000, such as 50, 80, 100.";
          break;
        }
        nums.push(n);
        prev = n;
      }
      if (!errors.softBudgetPercents) {
        policy.soft_budget_percents = nums;
      }
    }
  }

  // Allowed CIDRs
  const rawCidrs = splitCommasAndSpaces(draft.allowedCidrs);
  if (rawCidrs.length > MAX_CIDRS) {
    errors.allowedCidrs = `At most ${MAX_CIDRS} networks are allowed.`;
  } else if (rawCidrs.length > 0) {
    const cidrs: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawCidrs) {
      const res = validateAndNormalizeCidr(entry);
      if (res.error || !res.cidr) {
        errors.allowedCidrs = `${entry}: ${res.error}`;
        break;
      }
      if (seen.has(res.cidr)) {
        errors.allowedCidrs = `${res.cidr} is listed twice.`;
        break;
      }
      seen.add(res.cidr);
      cidrs.push(res.cidr);
    }
    if (!errors.allowedCidrs) {
      policy.allowed_cidrs = cidrs;
    }
  }

  // Allowed countries
  const rawCountries = splitCommasAndSpaces(draft.allowedCountries);
  if (rawCountries.length > MAX_COUNTRIES) {
    errors.allowedCountries = `At most ${MAX_COUNTRIES} countries are allowed.`;
  } else if (rawCountries.length > 0) {
    const codes: string[] = [];
    const seen = new Set<string>();
    for (const c of rawCountries) {
      const up = c.toUpperCase();
      if (!/^[A-Z]{2}$/.test(up)) {
        errors.allowedCountries = `${c}: use a two-letter ISO 3166-1 country code such as US or DE.`;
        break;
      }
      if (seen.has(up)) {
        errors.allowedCountries = `${up} is listed twice.`;
        break;
      }
      seen.add(up);
      codes.push(up);
    }
    if (!errors.allowedCountries) {
      policy.allowed_countries = codes;
    }
  }

  // Allowed models
  const rawModels = splitCommasAndSpaces(draft.allowedModels);
  if (rawModels.length > MAX_MODELS) {
    errors.allowedModels = `At most ${MAX_MODELS} models are allowed.`;
  } else if (rawModels.length > 0) {
    const seen = new Set<string>();
    for (const m of rawModels) {
      if (m === "*") {
        errors.allowedModels = "To allow every model, leave Allowed models empty.";
        break;
      }
      if (new TextEncoder().encode(m).length > 128) {
        errors.allowedModels = `${m}: a model id is at most 128 bytes.`;
        break;
      }
      const withoutTrailingStar = m.endsWith("*") ? m.slice(0, -1) : m;
      if (withoutTrailingStar.includes("*")) {
        errors.allowedModels = `${m}: '*' may only appear at the end as a prefix.`;
        break;
      }
      if (hasControlOrSpace(m)) {
        errors.allowedModels = `${m}: spaces or control characters are not allowed.`;
        break;
      }
      if (seen.has(m)) {
        errors.allowedModels = `${m} is listed twice.`;
        break;
      }
      seen.add(m);
    }
    if (!errors.allowedModels) {
      policy.allowed_models = rawModels;
    }
  }

  // Allowed paths
  const rawPaths = splitLines(draft.allowedPaths);
  if (rawPaths.length > MAX_PATHS) {
    errors.allowedPaths = `At most ${MAX_PATHS} path rules are allowed.`;
  } else if (rawPaths.length > 0) {
    const seen = new Set<string>();
    for (const rule of rawPaths) {
      const spaceIdx = rule.indexOf(" ");
      const method = spaceIdx > 0 ? rule.slice(0, spaceIdx) : "";
      const pathPart = spaceIdx > 0 ? rule.slice(spaceIdx + 1) : "";
      const validMethod = method === "*" || /^[A-Z]+$/.test(method);
      if (!validMethod || !pathPart.startsWith("/") || pathPart.includes(" ")) {
        errors.allowedPaths = `${rule}: write an uppercase HTTP method or *, a space, and a path starting with / (e.g. POST /v1/chat/completions).`;
        break;
      }
      if (seen.has(rule)) {
        errors.allowedPaths = `${rule} is listed twice.`;
        break;
      }
      seen.add(rule);
    }
    if (!errors.allowedPaths) {
      policy.allowed_paths = rawPaths;
    }
  }

  // RPM limit
  const rpmTrim = draft.rpmLimit.trim();
  if (rpmTrim !== "") {
    if (!/^\d+$/.test(rpmTrim)) {
      errors.rpmLimit = `Write a whole number from 1 to ${MAX_RPM}, or leave empty for no limit.`;
    } else {
      const n = Number.parseInt(rpmTrim, 10);
      if (n < 1 || n > MAX_RPM) {
        errors.rpmLimit = `Write a whole number from 1 to ${MAX_RPM}, or leave empty for no limit.`;
      } else {
        policy.rpm_limit = n;
      }
    }
  }

  // Learning period
  if (draft.learningPeriod.trim() !== "") {
    const lp = parseLearningPeriodSeconds(draft.learningPeriod);
    if (lp.error) {
      errors.learningPeriod = lp.error;
    } else if (lp.normalized) {
      policy.learning_period = lp.normalized;
    }
  }

  // Detect overrides (only disabled rules are persisted)
  const offDetect: Partial<Record<DetectionRuleName, boolean>> = {};
  for (const rule of DETECTION_RULES) {
    if (draft.detect[rule.id] === false) {
      offDetect[rule.id] = false;
    }
  }
  if (Object.keys(offDetect).length > 0) {
    policy.detect = offDetect;
  }

  return { policy, errors };
}

export function canonicalPolicyJSON(policy: WirePolicy): string {
  const sortValue = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortValue);
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        out[k] = sortValue((val as Record<string, unknown>)[k]);
      }
      return out;
    }
    return val;
  };
  return JSON.stringify(sortValue(policy));
}

export type EffectiveKeyStatus = "active" | "disabled" | "revoked" | "expired";

export function getEffectiveKeyStatus(key: { status: string; expired: boolean }): EffectiveKeyStatus {
  if (key.status === "revoked") return "revoked";
  if (key.expired) return "expired";
  if (key.status === "disabled") return "disabled";
  return "active";
}

export interface KeyRiskItem {
  reason: "open_to_every_address" | "no_spend_cap" | "near_spend_cap" | "expiring_soon";
  label: string;
  period?: "daily" | "monthly";
  used?: number;
}

export function computeKeyRisks(
  key: KeySchema,
  metered: boolean,
  nowMs: number = Date.now(),
): KeyRiskItem[] {
  if (key.status !== "active" || key.kind === "canary" || key.expired) {
    return [];
  }
  const expiresMs = key.expires_at ? Date.parse(key.expires_at) : 0;
  if (expiresMs > 0 && nowMs >= expiresMs) {
    return [];
  }

  const risks: KeyRiskItem[] = [];
  const rawPolicy =
    key.policy && typeof key.policy === "object" && !Array.isArray(key.policy)
      ? (key.policy as WirePolicy)
      : {};
  const hasAddressLock =
    (Array.isArray(rawPolicy.allowed_cidrs) && rawPolicy.allowed_cidrs.length > 0) ||
    (Array.isArray(rawPolicy.allowed_countries) && rawPolicy.allowed_countries.length > 0);
  if (!hasAddressLock) {
    risks.push({ reason: "open_to_every_address", label: "Open to any address" });
  }

  if (metered && key.spend) {
    const dailyCap = key.spend.today.cap_micro ?? 0;
    const monthlyCap = key.spend.month.cap_micro ?? 0;
    if (dailyCap === 0 && monthlyCap === 0) {
      risks.push({ reason: "no_spend_cap", label: "No spend cap" });
    } else {
      const dailyUsed =
        dailyCap > 0
          ? (key.spend.today.cost_micro + key.spend.today.reserved_micro) / dailyCap
          : -1;
      const monthlyUsed =
        monthlyCap > 0
          ? (key.spend.month.cost_micro + key.spend.month.reserved_micro) / monthlyCap
          : -1;
      const period = dailyUsed >= monthlyUsed ? "daily" : "monthly";
      const used = Math.max(dailyUsed, monthlyUsed);
      if (used >= NEAR_SPEND_CAP) {
        const label =
          used >= 1
            ? `At ${period} cap`
            : `${Math.floor(used * 100)}% of ${period} cap`;
        risks.push({ reason: "near_spend_cap", label, period, used });
      }
    }
  }

  if (expiresMs > 0 && expiresMs - nowMs < EXPIRING_SOON_MS) {
    risks.push({ reason: "expiring_soon", label: "Expires soon" });
  }
  return risks;
}

export function formatDurationSeconds(seconds: number): string {
  if (seconds <= 0) return "0s";
  if (seconds % 86400 === 0) {
    const days = seconds / 86400;
    return days === 1 ? "1 day" : `${days} days`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  if (seconds % 60 === 0) {
    const mins = seconds / 60;
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  return `${seconds}s`;
}

export function formatTimeRemaining(isoDate: string, nowMs: number = Date.now()): string {
  const target = Date.parse(isoDate);
  if (!Number.isFinite(target) || target <= 0) return "Unknown";
  const diffMs = target - nowMs;
  if (diffMs <= 0) {
    const agoDays = Math.floor(-diffMs / 86_400_000);
    if (agoDays >= 1) return `${agoDays}d ago`;
    const agoHours = Math.floor(-diffMs / 3_600_000);
    if (agoHours >= 1) return `${agoHours}h ago`;
    return "just now";
  }
  const days = Math.floor(diffMs / 86_400_000);
  if (days >= 2) return `in ${days} days`;
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours >= 1) return `in ${hours}h`;
  const mins = Math.max(1, Math.floor(diffMs / 60_000));
  return `in ${mins}m`;
}
