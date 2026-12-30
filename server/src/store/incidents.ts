import { writeJSON } from "../token/json.ts";
import type { Tx } from "./tx.ts";

// How much a detection or an incident matters (SPEC §10): the same four names an alert channel's min_severity takes.
export type Severity = "low" | "medium" | "high" | "critical";

const severityRanks: Readonly<Record<string, number>> = { low: 1, medium: 2, high: 3, critical: 4 };

// Orders severities from 1 (low) to 4 (critical), or 0 for an unknown name.
export const severityRank = (s: string): number => (Object.hasOwn(severityRanks, s) ? severityRanks[s] : 0);

// Fixed timings (SPEC §10): quiet after an hour, and unacknowledged non-critical expiry after seven days.
export const incidentQuietAfterMs = 60 * 60 * 1000;
export const incidentExpireAfterMs = 7 * 24 * 60 * 60 * 1000;

// The case kman opens for a key when a rule fires. A key has at most one that is not resolved.
export type Incident = {
  id: number;
  keyId: string;
  state: "open" | "acknowledged" | "resolved";
  severity: Severity;
  alertedSeverity: "" | Severity; // empty before any alert was queued
  rulesJSON: string; // the rules that have fired, in the order they first did
  detections: number;
  openedAt: number;
  lastFiredAt: number;
  acknowledgedAt: number; // 0 for not
  acknowledgedBy: string;
  resolvedAt: number; // 0 for not
  resolvedBy: string;
  resolution: "" | Resolution;
  wouldDisableAt: number; // dry-run results (unused)
  wouldBlockCount: number;
  generation: number;
};
export type Resolution = "confirmed" | "false_positive" | "expired";

export type Detection = {
  id: number;
  incidentId: number;
  keyId: string;
  at: number;
  rule: string;
  severity: Severity;
  evidenceJSON: string; // a JSON object, "{}" for none
};

// What a detection saw, as detections.evidence_json holds it. Address, network and usual are the only fields that may hold
// an address, so the admin API withholds exactly those unless expose_client_addresses is on (ADR 0010).
export type Evidence = {
  address?: string;
  network?: string;
  country?: string;
  asn?: number;
  as_org?: string;
  client?: string;
  observed?: string;
  baseline?: string;
  detail?: string;
  usual?: string;
};

// Encodes evidence in Go's field order, leaving out empty strings and zero ASNs.
export function encodeEvidence(ev: Evidence): string {
  const fields: [string, string][] = [];
  const addText = (name: string, value: string | undefined) => {
    if (value) fields.push([name, writeJSON(value)]);
  };
  addText("address", ev.address);
  addText("network", ev.network);
  addText("country", ev.country);
  if (ev.asn) fields.push(["asn", String(ev.asn)]);
  addText("as_org", ev.as_org);
  addText("client", ev.client);
  addText("observed", ev.observed);
  addText("baseline", ev.baseline);
  addText("detail", ev.detail);
  addText("usual", ev.usual);
  return `{${fields.map(([k, v]) => `"${k}":${v}`).join(",")}}`;
}

// The rules that have fired, in order. Unreadable JSON reads as none.
export function incidentRules({ rulesJSON }: Pick<Incident, "rulesJSON">): string[] {
  try {
    const rules = JSON.parse(rulesJSON) as unknown;
    return Array.isArray(rules) && rules.every((rule) => typeof rule === "string") ? rules : [];
  } catch {
    return [];
  }
}

const columns = `id, key_id AS keyId, state, severity, COALESCE(alerted_severity, '') AS alertedSeverity, rules_json AS rulesJSON,
  detection_count AS detections, opened_at AS openedAt, last_fired_at AS lastFiredAt,
  COALESCE(acknowledged_at, 0) AS acknowledgedAt, COALESCE(acknowledged_by, '') AS acknowledgedBy,
  COALESCE(resolved_at, 0) AS resolvedAt, COALESCE(resolved_by, '') AS resolvedBy, COALESCE(resolution, '') AS resolution,
  COALESCE(would_disable_at, 0) AS wouldDisableAt, would_block_count AS wouldBlockCount, generation`;

export type NewIncident = Pick<Incident, "keyId" | "severity" | "rulesJSON" | "detections" | "openedAt" | "lastFiredAt"> & {
  alertedSeverity?: "" | Severity;
};

// Opens an incident in state open with this transaction's generation. A second unresolved incident for the key is conflict.
export function createIncident(tx: Tx, i: NewIncident): Incident {
  return tx.one(
    `create incident for key ${i.keyId}`,
    `INSERT INTO incidents (key_id, state, severity, alerted_severity, rules_json, detection_count, opened_at, last_fired_at, generation)
      VALUES (?, 'open', ?, NULLIF(?, ''), ?, ?, ?, ?, ?) RETURNING ${columns}`,
    i.keyId, i.severity, i.alertedSeverity ?? "", i.rulesJSON || "[]", i.detections, i.openedAt, i.lastFiredAt, tx.generation(),
  );
}

export function incidentById(tx: Tx, id: number): Incident {
  return tx.one(`incident ${id}`, `SELECT ${columns} FROM incidents WHERE id = ?`, id);
}

// The key's open or acknowledged incident, or not_found when it has none.
export function unresolvedIncident(tx: Tx, keyId: string): Incident {
  return tx.one(`unresolved incident of key ${keyId}`, `SELECT ${columns} FROM incidents WHERE key_id = ? AND state <> 'resolved'`, keyId);
}

// Writes the fields of an incident that change over its life.
export function updateIncident(tx: Tx, i: Incident): Incident {
  return tx.one(
    `update incident ${i.id}`,
    `UPDATE incidents SET state = ?, severity = ?, alerted_severity = NULLIF(?, ''), rules_json = ?, detection_count = ?,
      last_fired_at = ?, acknowledged_at = NULLIF(?, 0), acknowledged_by = NULLIF(?, ''),
      resolved_at = NULLIF(?, 0), resolved_by = NULLIF(?, ''), resolution = NULLIF(?, ''),
      would_disable_at = NULLIF(?, 0), would_block_count = ?, generation = ?
      WHERE id = ? RETURNING ${columns}`,
    i.state, i.severity, i.alertedSeverity, i.rulesJSON, i.detections, i.lastFiredAt,
    i.acknowledgedAt, i.acknowledgedBy, i.resolvedAt, i.resolvedBy, i.resolution,
    i.wouldDisableAt, i.wouldBlockCount, tx.generation(), i.id,
  );
}

export type IncidentFilter = {
  keyId?: string;
  unresolvedOnly?: boolean;
  before?: number; // only incidents with an id below it, when not zero
  limit?: number; // 0 for all
};

// Incidents matching the filter, newest first.
export function listIncidents(tx: Tx, filter: IncidentFilter = {}): Incident[] {
  const clauses = ["1 = 1"];
  const args: (string | number)[] = [];
  if (filter.keyId) {
    clauses.push("key_id = ?");
    args.push(filter.keyId);
  }
  if (filter.unresolvedOnly) clauses.push("state <> 'resolved'");
  if (filter.before) {
    clauses.push("id < ?");
    args.push(filter.before);
  }
  let sql = `SELECT ${columns} FROM incidents WHERE ${clauses.join(" AND ")} ORDER BY id DESC`;
  if (filter.limit && filter.limit > 0) {
    sql += " LIMIT ?";
    args.push(filter.limit);
  }
  return tx.all("list incidents", sql, ...args);
}

// Open, non-critical incidents that have not fired since quietBefore, oldest first, at most limit.
export function expirableIncidents(tx: Tx, quietBefore: number, limit: number): Incident[] {
  return tx.all(
    "list expirable incidents",
    `SELECT ${columns} FROM incidents WHERE state = 'open' AND severity <> 'critical' AND last_fired_at <= ? ORDER BY last_fired_at, id LIMIT ?`,
    quietBefore, limit,
  );
}

export function resolveIncident(tx: Tx, id: number, resolution: Resolution, at: number, by: string): Incident {
  const sql = `UPDATE incidents SET state = 'resolved', resolution = ?, resolved_at = ?, resolved_by = ?, generation = ? WHERE id = ? RETURNING ${columns}`;
  return tx.one(`resolve incident ${id}`, sql, resolution, at, by, tx.generation(), id);
}

// Records a detection under its incident and returns it with its assigned id.
export function addDetection(tx: Tx, d: Omit<Detection, "id">): Detection {
  return tx.one(
    `add detection to incident ${d.incidentId}`,
    `INSERT INTO detections (incident_id, key_id, ts, rule, severity, evidence_json) VALUES (?, ?, ?, ?, ?, ?)
      RETURNING id, incident_id AS incidentId, key_id AS keyId, ts AS at, rule, severity, evidence_json AS evidenceJSON`,
    d.incidentId, d.keyId, d.at, d.rule, d.severity, d.evidenceJSON || "{}",
  );
}

// How many detection rows an incident has, counting no further than limit.
export function countDetections(tx: Tx, incidentId: number, limit: number): number {
  return tx.one<{ n: number }>(
    "count detections",
    "SELECT COUNT(*) AS n FROM (SELECT 1 FROM detections WHERE incident_id = ? LIMIT ?)",
    incidentId, limit,
  ).n;
}

const detectionColumns = `id, incident_id AS incidentId, key_id AS keyId, ts AS at, rule, severity, evidence_json AS evidenceJSON`;

// The detections recorded under an incident, oldest first, at most limit.
export function listDetections(tx: Tx, incidentId: number, limit: number): Detection[] {
  return tx.all("list detections", `SELECT ${detectionColumns} FROM detections WHERE incident_id = ? ORDER BY id LIMIT ?`, incidentId, limit);
}

// The newest limit detections recorded under an incident, returned oldest first.
export function newestDetections(tx: Tx, incidentId: number, limit: number): Detection[] {
  return tx.all<Detection>("list detections", `SELECT ${detectionColumns} FROM detections WHERE incident_id = ? ORDER BY id DESC LIMIT ?`, incidentId, limit).reverse();
}

// Where a canary was planted, or undefined for a key that is none.
export function plantedAt(tx: Tx, keyId: string): string | undefined {
  return tx.all<{ planted: string }>(`canary ${keyId}`, "SELECT planted FROM canaries WHERE key_id = ?", keyId)[0]?.planted;
}
