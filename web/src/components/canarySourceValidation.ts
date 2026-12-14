const TOKEN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const TAG_RULE_RE = /^[a-z0-9][a-z0-9._:-]{0,62}$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const CLIENT_SHAPE_RE = /^[a-z][a-z0-9_-]*(?:\/[0-9]{1,4})?$/;

const MAX_PLANTED = 200;
const MAX_TAGS = 32;
const MAX_IGNORE = 100;
const MIN_BITS_4 = 16;
const MIN_BITS_6 = 32;
const MAX_BASE_URL = 256;
const MAX_SOURCE_LABEL = 64;
const VALID_FORMATS = new Set(["env", "mcp", "shell", "ci"]);
const VALID_SOURCE_KINDS = new Set(["cidr", "country", "asn", "client"]);

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

export function parseTokenList(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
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
    if (rightRaw.includes(".")) {
      // ok, embedded IPv4 in right side
    }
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

function maskValue(family: 4 | 6, value: bigint, bits: number): bigint {
  const total = family === 4 ? 32 : 128;
  const shift = BigInt(total - bits);
  return (value >> shift) << shift;
}

function parseCIDRBits(raw: string, family: 4 | 6): number | null {
  if (!/^[0-9]{1,3}$/.test(raw)) return null;
  if (raw.length > 1 && raw.startsWith("0")) return null;
  const bits = Number(raw);
  const maxBits = family === 4 ? 32 : 128;
  return bits >= 0 && bits <= maxBits ? bits : null;
}

function validateNetworkOrAddr(
  raw: string,
  opts: { wideReason: "canary" | "known_source"; canonicalizeSingleToCIDR: boolean },
): { canonical?: string; error?: string } {
  const trimmed = raw.trim();
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      return {
        error:
          opts.wideReason === "canary"
            ? `Ignore "${raw}" is not an address or a network such as 192.0.2.0/24.`
            : `"${raw}" is not a network such as 203.0.113.0/24.`,
      };
    }
    const addr = parseAddr(parts[0]!);
    const bits = addr ? parseCIDRBits(parts[1]!, addr.family) : null;
    if (!addr || bits === null) {
      return {
        error:
          opts.wideReason === "canary"
            ? `Ignore "${raw}" is not an address or a network such as 192.0.2.0/24.`
            : `"${raw}" is not a network such as 203.0.113.0/24.`,
      };
    }
    if (addr.is4In6) {
      return {
        error:
          opts.wideReason === "canary"
            ? `Ignore "${raw}" is an IPv4 network written as IPv6: write it as IPv4.`
            : `"${raw}" is an IPv4 network written as IPv6: write it as IPv4.`,
      };
    }
    if ((addr.family === 4 && bits < MIN_BITS_4) || (addr.family === 6 && bits < MIN_BITS_6)) {
      return {
        error:
          opts.wideReason === "canary"
            ? `Ignore "${raw}" is too wide: a list that held that many addresses would silence the canary (no wider than an IPv4 /${MIN_BITS_4} or an IPv6 /${MIN_BITS_6}).`
            : `"${raw}" is too wide: a known source that held that many addresses would silence the location rules (no wider than an IPv4 /${MIN_BITS_4} or an IPv6 /${MIN_BITS_6}).`,
      };
    }
    const masked = maskValue(addr.family, addr.value, bits);
    return { canonical: `${formatAddr(addr.family, masked)}/${bits}` };
  }

  const addr = parseAddr(trimmed);
  if (!addr) {
    return {
      error:
        opts.wideReason === "canary"
          ? `Ignore "${raw}" is not an address or a network such as 192.0.2.0/24.`
          : `"${raw}" is not an address or a network such as 203.0.113.0/24.`,
    };
  }
  const family = addr.is4In6 ? 4 : addr.family;
  const val = addr.is4In6 ? addr.value & 0xffffffffn : addr.value;
  if (opts.canonicalizeSingleToCIDR) {
    return { canonical: `${formatAddr(family, val)}/${family === 4 ? 32 : 128}` };
  }
  return { canonical: formatAddr(family, val) };
}

export function validatePlanted(planted: string): string | null {
  if (planted.trim() === "") {
    return "Say where the canary is planted: an alert names the place.";
  }
  if (utf8Length(planted) > MAX_PLANTED) {
    return `Where it is planted is over ${MAX_PLANTED} bytes.`;
  }
  if (hasControlChar(planted)) {
    return "Where it is planted holds a control character, such as a line break.";
  }
  return null;
}

export function validateCanaryName(name: string): string | null {
  if (name === "") return null;
  if (!TOKEN_NAME_RE.test(name)) {
    return `Canary name "${name}": use 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit.`;
  }
  return null;
}

export function validateCanaryVar(varName: string): string | null {
  if (varName === "") return null;
  if (!ENV_VAR_RE.test(varName)) {
    return "Use capital letters, digits and '_', starting with a letter, such as OPENAI_API_KEY.";
  }
  return null;
}

export function validateCanaryBaseURL(baseURL: string): string | null {
  if (baseURL === "") return null;
  if (utf8Length(baseURL) > MAX_BASE_URL) {
    return `Proxy URL is over ${MAX_BASE_URL} bytes.`;
  }
  for (let i = 0; i < baseURL.length; i++) {
    const ch = baseURL[i]!;
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || `'"\`$`.includes(ch) || ch === "\\") {
      return "Use an http or https URL with no spaces, quotes, or shell characters.";
    }
  }
  try {
    const parsed = new URL(baseURL);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.host ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return "Use an http or https URL without embedded credentials.";
    }
  } catch {
    return "Use an http or https URL such as https://kman.example.com/v1.";
  }
  return null;
}

export function reachesOnlyOwnMachine(baseURL: string): boolean {
  if (!baseURL.trim()) return false;
  try {
    const u = new URL(baseURL);
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
      return true;
    }
    const octets = parseIPv4Groups(host);
    if (octets && octets[0] === 127) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function validateTags(tags: string[]): string | null {
  if (tags.length > MAX_TAGS) {
    return `A key has at most ${MAX_TAGS} tags.`;
  }
  const seen = new Set<string>();
  for (const tag of tags) {
    if (!TAG_RULE_RE.test(tag)) {
      return `Tag "${tag}": use 1 to 63 of a-z, 0-9, '.', '_', ':' and '-', starting with a letter or digit.`;
    }
    if (seen.has(tag)) {
      return `Tag "${tag}" is given twice.`;
    }
    seen.add(tag);
  }
  return null;
}

export function validateIgnoreEntries(entries: string[]): string | null {
  if (entries.length > MAX_IGNORE) {
    return `A canary ignores at most ${MAX_IGNORE} addresses.`;
  }
  const seen = new Set<string>();
  for (const raw of entries) {
    const res = validateNetworkOrAddr(raw, {
      wideReason: "canary",
      canonicalizeSingleToCIDR: false,
    });
    if (res.error) return res.error;
    if (res.canonical) {
      if (seen.has(res.canonical)) {
        return `Ignore "${res.canonical}" is given twice.`;
      }
      seen.add(res.canonical);
    }
  }
  return null;
}

export interface CanaryCreateFormErrors {
  name?: string;
  planted?: string;
  format?: string;
  var?: string;
  base_url?: string;
  tags?: string;
  ignore?: string;
}

export function validateCanaryCreate(input: {
  name: string;
  planted: string;
  format: string;
  varName: string;
  baseURL: string;
  tagsRaw: string;
  ignoreRaw: string;
}): CanaryCreateFormErrors {
  const errors: CanaryCreateFormErrors = {};
  const nameErr = validateCanaryName(input.name.trim());
  if (nameErr) errors.name = nameErr;

  const plantedErr = validatePlanted(input.planted);
  if (plantedErr) errors.planted = plantedErr;

  if (input.format && !VALID_FORMATS.has(input.format)) {
    errors.format = `Format "${input.format}" must be one of env, mcp, shell, or ci.`;
  }

  const varErr = validateCanaryVar(input.varName.trim());
  if (varErr) errors.var = varErr;

  const baseErr = validateCanaryBaseURL(input.baseURL.trim());
  if (baseErr) errors.base_url = baseErr;

  const tagsErr = validateTags(parseTokenList(input.tagsRaw));
  if (tagsErr) errors.tags = tagsErr;

  const ignoreErr = validateIgnoreEntries(parseTokenList(input.ignoreRaw));
  if (ignoreErr) errors.ignore = ignoreErr;

  return errors;
}

export interface CanaryUpdateFormErrors {
  planted?: string;
  tags?: string;
  ignore?: string;
}

export function validateCanaryUpdate(input: {
  planted: string;
  tagsRaw: string;
  ignoreRaw: string;
}): CanaryUpdateFormErrors {
  const errors: CanaryUpdateFormErrors = {};
  const plantedErr = validatePlanted(input.planted);
  if (plantedErr) errors.planted = plantedErr;

  const tagsErr = validateTags(parseTokenList(input.tagsRaw));
  if (tagsErr) errors.tags = tagsErr;

  const ignoreErr = validateIgnoreEntries(parseTokenList(input.ignoreRaw));
  if (ignoreErr) errors.ignore = ignoreErr;

  return errors;
}

function isValidEventClient(v: string): boolean {
  if (!v || v.length > 32 || v === "none" || v === "unknown") return false;
  if (v.includes("kmn_")) return false;
  if (!CLIENT_SHAPE_RE.test(v)) return false;

  const slashIdx = v.indexOf("/");
  const name = slashIdx === -1 ? v : v.slice(0, slashIdx);
  let runs = 0;
  let digits = 0;
  let inRun = false;
  for (let i = 0; i < name.length; i++) {
    const ch = name.charCodeAt(i);
    const isDigit = ch >= 48 && ch <= 57;
    if (isDigit) {
      digits++;
      if (!inRun) runs++;
    }
    inRun = isDigit;
  }
  if (runs > 1 || digits > 3) return false;
  if (digits > 0 && name.length >= 20) return false;
  return true;
}

export interface KnownSourceFormErrors {
  kind?: string;
  value?: string;
  label?: string;
}

export function validateKnownSourceInput(input: {
  kind: string;
  value: string;
  label: string;
}): KnownSourceFormErrors {
  const errors: KnownSourceFormErrors = {};
  const kind = input.kind.trim().toLowerCase();
  const value = input.value.trim();
  const label = input.label;

  if (label.trim() === "") {
    errors.label = "A known source needs a label: say what it is.";
  } else if ([...label].length > MAX_SOURCE_LABEL) {
    errors.label = `The label is over ${MAX_SOURCE_LABEL} characters.`;
  } else if (hasControlChar(label)) {
    errors.label = "The label holds a control character, such as a line break.";
  }

  if (!VALID_SOURCE_KINDS.has(kind)) {
    errors.kind = `Kind "${input.kind}" is not one of cidr, country, asn, or client.`;
    return errors;
  }

  switch (kind) {
    case "cidr": {
      const res = validateNetworkOrAddr(value, {
        wideReason: "known_source",
        canonicalizeSingleToCIDR: true,
      });
      if (res.error) errors.value = res.error;
      break;
    }
    case "country": {
      if (!COUNTRY_CODE_RE.test(value)) {
        errors.value = `"${input.value}" is not an ISO 3166-1 alpha-2 country code in capitals, such as DE.`;
      }
      break;
    }
    case "asn": {
      const stripped = value.toLowerCase().startsWith("as") ? value.slice(2) : value;
      if (!/^[0-9]+$/.test(stripped)) {
        errors.value = `"${input.value}" is not an AS number from 1 to 4294967295, such as 3320 or AS3320.`;
      } else {
        const n = Number(stripped);
        if (!Number.isSafeInteger(n) || n <= 0 || n > 4294967295) {
          errors.value = `"${input.value}" is not an AS number from 1 to 4294967295, such as 3320 or AS3320.`;
        }
      }
      break;
    }
    case "client": {
      const lower = value.toLowerCase();
      if (lower === "none" || lower === "unknown") {
        errors.value = `The client "${lower}" is what a request that does not say what it is is given: a known source for it would silence every such request.`;
      } else if (!isValidEventClient(lower)) {
        errors.value = `"${input.value}" is not a client as kman records one: a product and a major version, such as curl/8.`;
      }
      break;
    }
  }

  return errors;
}
