import type { components } from "../api/types.ts";

export type Upstream = components["schemas"]["Upstream"];
export type Preset = components["schemas"]["Preset"];
export type AuthConfig = components["schemas"]["Auth"];
export type Credential = components["schemas"]["Credential"];
export type KeyItem = components["schemas"]["Key"];
export type UpstreamSyncPlan = components["schemas"]["UpstreamSyncPlan"];
export type UpstreamChange = components["schemas"]["UpstreamChange"];

export const UPSTREAM_PROFILES = ["openai", "anthropic", "generic"] as const;
export type UpstreamProfile = (typeof UPSTREAM_PROFILES)[number];

export const DEFAULT_PRICE_MULTIPLIER_PPM = 1_000_000;
const MAX_PRICE_MULTIPLIER_PPM = 100_000_000;
const MAX_SECRET_BYTES = 16 << 10;

const IDENT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const HOST_CHARS_RE = /^[A-Za-z0-9._-]+$/;
const IPV6_CHARS_RE = /^[0-9A-Fa-f:.%]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const FORBIDDEN_HEADERS = new Set([
  "connection",
  "proxy-connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function hasControlChar(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isValidIdentifierName(name: string): boolean {
  return IDENT_NAME_RE.test(name);
}

export function checkHostInput(raw: string): string | null {
  const h = raw.trim();
  if (!h || h.length > 253) {
    return "Use a host name or IP address of 1 to 253 characters.";
  }
  if (h.includes("://") || h.includes("/") || h.includes("?") || h.includes("#") || /\s/.test(h)) {
    return "Use a host name or IP address with no scheme, port, or path.";
  }
  if (HOST_CHARS_RE.test(h)) {
    return null;
  }
  if (h.includes(":") && IPV6_CHARS_RE.test(h)) {
    return null;
  }
  return "Use a host name or IP address with no scheme, port, or path.";
}

export function formatProviderURL(
  tls: boolean,
  host: string,
  port: number,
  sdkBasePath = "",
): string {
  const scheme = tls ? "https" : "http";
  const usualPort = tls ? 443 : 80;
  const isIPv6 = host.includes(":");
  let formattedHost = isIPv6 ? `[${host}]` : host;
  if (port !== usualPort) {
    formattedHost = `${formattedHost}:${port}`;
  }
  return `${scheme}://${formattedHost}${sdkBasePath}`;
}

export function ppmToMultiplierInput(ppm: number): string {
  const factor = ppm / DEFAULT_PRICE_MULTIPLIER_PPM;
  return Number.isInteger(factor)
    ? String(factor)
    : Number(factor.toFixed(6)).toString();
}

export function formatMultiplierPPM(ppm: number): string {
  const factor = ppm / DEFAULT_PRICE_MULTIPLIER_PPM;
  const display = Number.isInteger(factor)
    ? String(factor)
    : Number(factor.toFixed(4)).toString();
  return `×${display} (${ppm.toLocaleString("en-US")} ppm)`;
}

export function parseMultiplierToPPM(raw: string): { ppm?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: "Price multiplier is required (use 1 for default ×1)." };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return { error: "Price multiplier must be greater than 0 (1 is ×1)." };
  }
  const ppm = Math.round(num * DEFAULT_PRICE_MULTIPLIER_PPM);
  if (ppm <= 0 || ppm > MAX_PRICE_MULTIPLIER_PPM) {
    return { error: "Price multiplier must be between >0 and 100 (×100)." };
  }
  return { ppm };
}

export function parsePathAllowlist(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export interface UpstreamDraft {
  name: string;
  profile: UpstreamProfile;
  host: string;
  port: string;
  tls: boolean;
  serverName: string;
  pathsText: string;
  injectUsage: boolean;
  authStyle: "header" | "basic";
  authHeader: string;
  basicUsername: string;
  sdkEnv: string;
  sdkBasePath: string;
  multiplier: string;
}

export interface UpstreamDraftErrors {
  name?: string;
  host?: string;
  port?: string;
  serverName?: string;
  pathsText?: string;
  injectUsage?: string;
  authHeader?: string;
  basicUsername?: string;
  sdkEnv?: string;
  sdkBasePath?: string;
  multiplier?: string;
}

export interface UpstreamTargetSnapshot {
  host: string;
  port: number;
  tls: boolean;
  server_name?: string;
  sdk_base_path?: string;
}

export function hasTargetRedirectRisk(
  original: UpstreamTargetSnapshot,
  draft: Pick<UpstreamDraft, "host" | "port" | "tls" | "serverName" | "sdkBasePath">,
): boolean {
  const portNum = Number.parseInt(draft.port.trim(), 10);
  if (draft.host.trim() !== original.host) return true;
  if (!Number.isFinite(portNum) || portNum !== original.port) return true;
  if (draft.tls !== original.tls) return true;
  if (draft.serverName.trim() !== (original.server_name ?? "")) return true;
  if (draft.sdkBasePath.trim() !== (original.sdk_base_path ?? "")) return true;
  return false;
}

export function validateUpstreamDraft(
  draft: UpstreamDraft,
  opts: { requireName?: boolean } = {},
): UpstreamDraftErrors {
  const errors: UpstreamDraftErrors = {};
  const trimmedName = draft.name.trim();
  if ((opts.requireName ?? true) || trimmedName !== "") {
    if (!isValidIdentifierName(trimmedName)) {
      errors.name =
        "Use 1 to 63 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";
    }
  }

  const hostErr = checkHostInput(draft.host);
  if (hostErr) errors.host = hostErr;

  const portTrim = draft.port.trim();
  const portNum = Number.parseInt(portTrim, 10);
  if (!/^\d+$/.test(portTrim) || portNum < 1 || portNum > 65535) {
    errors.port = "Port must be an integer between 1 and 65535.";
  }

  const serverNameTrim = draft.serverName.trim();
  if (serverNameTrim) {
    if (!draft.tls) {
      errors.serverName = "TLS server name only applies when TLS is enabled.";
    } else {
      const snErr = checkHostInput(serverNameTrim);
      if (snErr) errors.serverName = snErr;
    }
  }

  const paths = parsePathAllowlist(draft.pathsText);
  if (paths.length === 0) {
    errors.pathsText =
      'Enter at least one allowlist rule, such as "POST /v1/chat/completions" or "* /**".';
  } else {
    for (const rule of paths) {
      const parts = rule.split(/\s+/);
      if (parts.length !== 2 || !parts[0] || !parts[1]?.startsWith("/")) {
        errors.pathsText = `Rule "${rule}" must have the form "METHOD /path" (for example "POST /v1/messages" or "* /**").`;
        break;
      }
    }
  }

  if (draft.injectUsage && draft.profile !== "openai") {
    errors.injectUsage = "Inject usage only applies to the openai profile.";
  }

  if (draft.authStyle === "header") {
    const hdr = draft.authHeader.trim();
    const colon = hdr.indexOf(":");
    const hdrName = colon >= 0 ? hdr.slice(0, colon).trim() : "";
    const hdrVal = colon >= 0 ? hdr.slice(colon + 1) : "";
    if (colon < 0 || !HEADER_NAME_RE.test(hdrName)) {
      errors.authHeader = 'Use the form "Header-Name: prefix {key}".';
    } else if (FORBIDDEN_HEADERS.has(hdrName.toLowerCase())) {
      errors.authHeader = `Header "${hdrName}" is managed by kman and cannot hold credentials.`;
    } else if (hdrVal.split("{key}").length - 1 !== 1) {
      errors.authHeader = "The header value must include {key} exactly once.";
    } else if (hasControlChar(hdr)) {
      errors.authHeader = "Auth header must not contain control characters.";
    }
  } else {
    if (draft.basicUsername.includes(":") || hasControlChar(draft.basicUsername)) {
      errors.basicUsername = "Basic username must not contain ':' or control characters.";
    }
  }

  const sdkEnvTrim = draft.sdkEnv.trim();
  if (sdkEnvTrim && !ENV_NAME_RE.test(sdkEnvTrim)) {
    errors.sdkEnv = "Use a valid environment variable name (letters, digits, underscores).";
  }

  const sdkBaseTrim = draft.sdkBasePath.trim();
  if (
    sdkBaseTrim &&
    (!sdkBaseTrim.startsWith("/") ||
      sdkBaseTrim.endsWith("/") ||
      /[?#\\\s]/.test(sdkBaseTrim))
  ) {
    errors.sdkBasePath = "Use a path like /v1 starting with '/' and without a trailing '/'.";
  }

  const mult = parseMultiplierToPPM(draft.multiplier);
  if (mult.error) errors.multiplier = mult.error;

  return errors;
}

export interface CredentialValidationErrors {
  name?: string;
  secret?: string;
}

export function validateCredentialInput(
  name: string,
  secret: string,
  auth: Pick<AuthConfig, "style" | "basic_username">,
  opts: { requireName: boolean; requireSecret: boolean },
): CredentialValidationErrors {
  const errors: CredentialValidationErrors = {};
  const trimmedName = name.trim();
  if (opts.requireName || trimmedName !== "") {
    if (!isValidIdentifierName(trimmedName)) {
      errors.name =
        "Use 1 to 63 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";
    }
  }

  if (opts.requireSecret || secret !== "") {
    if (!secret) {
      errors.secret = "Secret is required.";
    } else if (new TextEncoder().encode(secret).length > MAX_SECRET_BYTES) {
      errors.secret = `Secret must be at most ${MAX_SECRET_BYTES} bytes.`;
    } else if (hasControlChar(secret)) {
      errors.secret = "Secret must not contain control characters or line breaks.";
    } else if (auth.style === "basic" && !auth.basic_username) {
      const colon = secret.indexOf(":");
      if (colon <= 0) {
        errors.secret =
          "This upstream uses basic auth without a fixed username, so the secret must be user:password.";
      }
    }
  }

  return errors;
}

export function dependentKeysForCredential(
  keys: KeyItem[],
  credentialId: string,
): KeyItem[] {
  return keys.filter(
    (k) => k.credential_id === credentialId && k.status !== "revoked",
  );
}

export function describeAuth(auth: AuthConfig): string {
  if (auth.style === "basic") {
    return auth.basic_username
      ? `Basic auth (username: ${auth.basic_username})`
      : "Basic auth (secret holds user:password)";
  }
  return auth.header || "Header auth";
}

export function formatSyncFieldLabel(field: string): string {
  const labels: Record<string, string> = {
    profile: "Profile",
    host: "Host",
    port: "Port",
    tls: "TLS",
    server_name: "TLS server name",
    path_allowlist: "Path allowlist",
    inject_usage: "Inject usage",
    auth: "Authentication",
    sdk_env: "SDK env variable",
    sdk_base_path: "SDK base path",
  };
  return labels[field] ?? field;
}

export function formatTimestamp(raw?: string): string {
  if (!raw) return "Never";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toLocaleString();
}
