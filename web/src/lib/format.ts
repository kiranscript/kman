/**
 * Formats an ISO-8601 timestamp string into the user's local date-time string,
 * falling back to `emptyLabel` when missing or the original string if invalid.
 */
export function formatDateTime(raw?: string, emptyLabel = "Never"): string {
  if (!raw) return emptyLabel;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toLocaleString();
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
