import type { components } from "../api/types.ts";

export type AuditEntry = components["schemas"]["AuditEntry"];

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  "admin_token.create": "Created an admin token",
  "admin_token.rotate": "Rotated an admin token",
  "admin_token.revoke": "Revoked an admin token",
  "alert_channel.create": "Added an alert channel",
  "alert_channel.delete": "Removed an alert channel",
  "backup.create": "Created a database backup",
  "canary.create": "Created a canary key",
  "canary.reset": "Reset a fired canary key",
  "canary.update": "Updated a canary key",
  "credential.create": "Added a credential",
  "credential.update": "Updated a credential",
  "credential.delete": "Removed a credential",
  "credential.compromise": "Replaced a compromised credential",
  "dashboard.setup_token": "Issued a dashboard setup token",
  "dashboard.setup_complete": "Completed initial dashboard setup",
  "dashboard.password_login": "Signed in to the dashboard",
  "dashboard.password_login_failed": "Failed dashboard password sign-in",
  "dashboard.logout": "Signed out of the dashboard",
  "dashboard.session_revoke": "Revoked a dashboard session",
  "dashboard.session_revoke_all": "Revoked all dashboard sessions",
  "dashboard.step_up": "Verified step-up password",
  "dashboard.password_change": "Changed operator password",
  "dashboard.login_link": "Issued a dashboard sign-in link",
  "dashboard.sign_in": "Signed in to the dashboard",
  "dashboard.sign_out": "Signed out of the dashboard",
  "data.prune": "Pruned historical data",
  "data.restore": "Restored a database backup",
  "data_key.rekey": "Rekeyed master key",
  "geoip.update": "Updated GeoIP databases",
  "incident.open": "Opened an incident",
  "incident.escalate": "Escalated an incident",
  "incident.expire": "Closed an expired incident",
  "incident.acknowledge": "Acknowledged an incident",
  "incident.resolve": "Resolved an incident",
  "incident.this_was_me": "Marked incident as expected traffic",
  "key.create": "Created a virtual key",
  "key.update": "Updated a virtual key",
  "key.rotate": "Rotated a virtual key",
  "key.disable": "Disabled a virtual key",
  "key.enable": "Enabled a virtual key",
  "key.revoke": "Revoked a virtual key",
  "known_source.create": "Added a known source",
  "known_source.delete": "Removed a known source",
  "price_override.set": "Set a price override",
  "price_override.delete": "Removed a price override",
  "settings.set": "Updated settings",
  "upstream.create": "Added an upstream",
  "upstream.update": "Updated an upstream",
  "upstream.sync": "Synced an upstream from preset",
  "upstream.delete": "Removed an upstream",
};

export const TARGET_KIND_LABELS: Record<string, string> = {
  admin_token: "admin token",
  alert_channel: "alert channel",
  canary: "canary",
  credential: "credential",
  data_key: "data key",
  dashboard_session: "dashboard session",
  geoip: "GeoIP database",
  incident: "incident",
  key: "virtual key",
  known_source: "known source",
  price_override: "price override",
  setting: "setting",
  store: "install",
  upstream: "upstream",
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

export interface AuditFieldDiff {
  field: string;
  beforeText?: string;
  afterText?: string;
  kind: "added" | "removed" | "changed";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDiffValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return value === "" ? '""' : value;
  }
  return JSON.stringify(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]),
    );
  }
  return false;
}

export function computeAuditDiff(before: unknown, after: unknown): AuditFieldDiff[] {
  const hasBefore = before !== undefined;
  const hasAfter = after !== undefined;
  if (!hasBefore && !hasAfter) return [];

  if (
    (hasBefore && !isPlainObject(before)) ||
    (hasAfter && !isPlainObject(after))
  ) {
    const beforeText = formatDiffValue(before);
    const afterText = formatDiffValue(after);
    const kind: AuditFieldDiff["kind"] = !hasBefore
      ? "added"
      : !hasAfter
        ? "removed"
        : "changed";
    return [{ field: "value", beforeText, afterText, kind }];
  }

  const beforeObj = (hasBefore ? before : {}) as Record<string, unknown>;
  const afterObj = (hasAfter ? after : {}) as Record<string, unknown>;
  const both = hasBefore && hasAfter;
  const keys = Array.from(
    new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]),
  ).sort();

  const diffs: AuditFieldDiff[] = [];
  for (const field of keys) {
    const bVal = beforeObj[field];
    const aVal = afterObj[field];
    if (both && (field === "updated_at" || deepEqual(bVal, aVal))) {
      continue;
    }
    const kind: AuditFieldDiff["kind"] =
      bVal === undefined ? "added" : aVal === undefined ? "removed" : "changed";
    diffs.push({
      field,
      beforeText: formatDiffValue(bVal),
      afterText: formatDiffValue(aVal),
      kind,
    });
  }
  return diffs;
}

export interface AuditTargetInfo {
  kindLabel: string;
  label: string;
  subId?: string;
  to?: string;
}

function extractRecordedName(entry: AuditEntry): string | undefined {
  for (const candidate of [entry.after, entry.before]) {
    if (isPlainObject(candidate) && typeof candidate.name === "string" && candidate.name) {
      return candidate.name;
    }
  }
  return undefined;
}

export function auditTargetDisplay(entry: AuditEntry): AuditTargetInfo {
  const kindLabel = TARGET_KIND_LABELS[entry.target_kind] ?? entry.target_kind;
  const recordedName = extractRecordedName(entry);
  const label =
    entry.target_kind === "incident"
      ? `Incident #${entry.target_id}`
      : recordedName || entry.target_id || "";
  const subId =
    recordedName && recordedName !== entry.target_id && entry.target_id
      ? entry.target_id
      : undefined;

  let to: string | undefined;
  switch (entry.target_kind) {
    case "key":
      if (entry.target_id) to = `/keys/${encodeURIComponent(entry.target_id)}`;
      break;
    case "canary":
      to = "/canaries";
      break;
    case "incident":
      if (/^\d+$/.test(entry.target_id)) {
        to = `/incidents/${entry.target_id}`;
      }
      break;
    case "upstream":
    case "credential":
      to = "/upstreams";
      break;
    case "alert_channel":
      to = "/alerts";
      break;
    case "known_source":
      to = "/known-sources";
      break;
    case "price_override":
      to = "/pricing";
      break;
    case "setting":
      to = "/settings";
      break;
    case "admin_token":
      to = "/settings/tokens";
      break;
    default:
      break;
  }

  return { kindLabel, label, subId, to };
}

export function matchesAuditSearch(entry: AuditEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const haystackParts: string[] = [
    String(entry.id),
    entry.time,
    entry.actor,
    entry.action,
    auditActionLabel(entry.action),
    entry.target_kind,
    entry.target_id,
    entry.client_ip ?? "",
    entry.incident_id !== undefined ? String(entry.incident_id) : "",
    entry.before !== undefined ? JSON.stringify(entry.before) : "",
    entry.after !== undefined ? JSON.stringify(entry.after) : "",
  ];

  return haystackParts.some((part) => part.toLowerCase().includes(q));
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown, neutralizeFormula = true): string {
  if (value === undefined || value === null) return "";
  let text = String(value);
  if (neutralizeFormula && FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

const CSV_HEADER = [
  "id",
  "time",
  "actor",
  "action",
  "target_kind",
  "target_id",
  "incident_id",
  "client_ip",
  "before_json",
  "after_json",
].join(",");

export function formatAuditCSV(entries: AuditEntry[]): string {
  const rows = [CSV_HEADER];
  for (const e of entries) {
    const cells = [
      escapeCsvCell(e.id, false),
      escapeCsvCell(e.time),
      escapeCsvCell(e.actor),
      escapeCsvCell(e.action),
      escapeCsvCell(e.target_kind),
      escapeCsvCell(e.target_id),
      escapeCsvCell(e.incident_id ?? "", false),
      escapeCsvCell(e.client_ip ?? ""),
      escapeCsvCell(e.before === undefined ? "" : JSON.stringify(e.before)),
      escapeCsvCell(e.after === undefined ? "" : JSON.stringify(e.after)),
    ];
    rows.push(cells.join(","));
  }
  return rows.join("\r\n");
}

export function formatAuditJSON(entries: AuditEntry[]): string {
  return JSON.stringify(entries, null, 2);
}
