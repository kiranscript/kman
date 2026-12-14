const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_CHANNEL_URL_BYTES = 2048;

export const ALERT_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const CHANNEL_KINDS = ["webhook", "slack"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export function validateChannelName(name: string): string | null {
  if (!CHANNEL_NAME_RE.test(name)) {
    return "Use 1 to 63 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";
  }
  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  if (normalized.startsWith("127.")) {
    const parts = normalized.split(".");
    if (parts.length === 4) {
      return parts.every((part) => {
        const n = Number(part);
        return /^\d+$/.test(part) && n >= 0 && n <= 255;
      });
    }
  }
  return false;
}

export function validateChannelURL(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Destination URL is required.";
  }
  if (new TextEncoder().encode(trimmed).length > MAX_CHANNEL_URL_BYTES) {
    return `Destination URL must be at most ${MAX_CHANNEL_URL_BYTES} bytes.`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid URL with scheme and host, such as https://hooks.example.com/...";
  }
  if (!parsed.host || !parsed.hostname) {
    return "Enter a valid URL with scheme and host, such as https://hooks.example.com/...";
  }
  if (parsed.username || parsed.password) {
    return "Do not put credentials in the URL userinfo; include authentication in the path or query string.";
  }
  if (parsed.protocol === "https:") {
    return null;
  }
  if (parsed.protocol === "http:") {
    if (isLoopbackHostname(parsed.hostname)) {
      return null;
    }
    return "Plain http is allowed only to localhost or loopback (127.0.0.1 / ::1); use https otherwise.";
  }
  return "Destination URL must use https (or http for localhost/loopback).";
}

export function formatTimestamp(raw?: string): string {
  if (!raw) return "Never";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toLocaleString();
}

export function channelKindLabel(kind: string): string {
  if (kind === "slack") return "Slack";
  if (kind === "webhook") return "Signed webhook";
  return kind;
}

export function severityBadgeVariant(
  severity: string,
): "neutral" | "accent" | "warn" | "danger" {
  switch (severity) {
    case "critical":
    case "high":
      return "danger";
    case "medium":
      return "warn";
    case "low":
      return "accent";
    default:
      return "neutral";
  }
}
