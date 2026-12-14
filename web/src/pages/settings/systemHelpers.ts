export interface GeoIPStatus {
  country: boolean;
  asn: boolean;
  country_path?: string;
  asn_path?: string;
  updated_at?: string;
  age_days: number;
}

export interface UpdateStatus {
  enabled: boolean;
  current?: string;
  latest?: string;
  available: boolean;
  url?: string;
  checked_at?: string;
  error?: string;
}

export interface SystemStatus {
  version: string;
  commit: string;
  built_at: string;
  proxy_url: string;
  dashboard_url: string;
  key_source: string;
  can_rekey_online: boolean;
  rekey_guidance: string;
  demo: boolean;
  geoip: GeoIPStatus;
  update: UpdateStatus;
}

export interface RestoreResult {
  ok: boolean;
  schema_version: number;
  install_id: string;
  data_key_id: string;
  revoked_sessions: number;
  needs_setup: boolean;
}

export interface RekeyResult {
  ok: boolean;
  data_key_id: string;
  kek_fingerprint: string;
  secrets: number;
}

export function formatSystemTimestamp(iso?: string): string {
  if (!iso) return "Never updated";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export function formatGeoIPAge(ageDays: number, updatedAt?: string): string {
  if (!updatedAt) return "—";
  return `${ageDays} ${ageDays === 1 ? "day" : "days"}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.className = "sr-only";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function defaultPruneCutoffLocal(nowMs = Date.now()): string {
  const d = new Date(nowMs - 30 * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export const AUDIT_PRUNE_CONFIRM_TEXT = "PRUNE AUDIT";

export function parsePruneBeforeTimestamp(
  raw: string,
  nowMs = Date.now(),
): { iso?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: "Cutoff date and time is required." };
  }
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed;
  const ts = Date.parse(normalized);
  if (!Number.isFinite(ts)) {
    return { error: "Enter a valid cutoff date and time." };
  }
  if (ts > nowMs) {
    return { error: "Cutoff timestamp cannot be in the future." };
  }
  return { iso: new Date(ts).toISOString() };
}
