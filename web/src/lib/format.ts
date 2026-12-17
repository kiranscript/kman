const DATE_TIME_UTC = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  hourCycle: "h23",
  timeZone: "UTC",
});

/**
 * Formats an ISO-8601 timestamp the one way the dashboard shows dates:
 * `Dec 16, 2026, 18:33 UTC`. Falls back to `emptyLabel` when missing and to the
 * original string when invalid.
 */
export function formatDateTime(raw?: string, emptyLabel = "Never"): string {
  if (!raw) return emptyLabel;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return `${DATE_TIME_UTC.format(ms)} UTC`;
}

/**
 * Formats an ISO-8601 timestamp string as `YYYY-MM-DD HH:MM:SS UTC`,
 * falling back to `emptyLabel` when missing or the original string if invalid.
 */
export function formatUTCDateTime(raw?: string, emptyLabel = "—"): string {
  if (!raw) return emptyLabel;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}
