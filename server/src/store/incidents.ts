import type { Tx } from "./tx.ts";

// The case kman opens for a key when a rule fires. A key has at most one that is not resolved.
export type Incident = {
  id: number;
  keyId: string;
  state: "open" | "acknowledged" | "resolved";
  severity: "low" | "medium" | "high" | "critical";
  rulesJSON: string; // the rules that have fired, in the order they first did
  detections: number;
  openedAt: number;
  lastFiredAt: number;
  acknowledgedAt: number; // 0 for not
  acknowledgedBy: string;
  resolvedAt: number; // 0 for not
  resolvedBy: string;
  resolution: "" | Resolution;
};
export type Resolution = "confirmed" | "false_positive" | "expired";

const columns = `id, key_id AS keyId, state, severity, rules_json AS rulesJSON, detection_count AS detections, opened_at AS openedAt, last_fired_at AS lastFiredAt,
  COALESCE(acknowledged_at, 0) AS acknowledgedAt, COALESCE(acknowledged_by, '') AS acknowledgedBy, COALESCE(resolved_at, 0) AS resolvedAt,
  COALESCE(resolved_by, '') AS resolvedBy, COALESCE(resolution, '') AS resolution`;

export function incidentById(tx: Tx, id: number): Incident {
  return tx.one(`incident ${id}`, `SELECT ${columns} FROM incidents WHERE id = ?`, id);
}

export function resolveIncident(tx: Tx, id: number, resolution: Resolution, at: number, by: string): Incident {
  const sql = `UPDATE incidents SET state = 'resolved', resolution = ?, resolved_at = ?, resolved_by = ?, generation = ? WHERE id = ? RETURNING ${columns}`;
  return tx.one(`resolve incident ${id}`, sql, resolution, at, by, tx.generation(), id);
}

// Where a canary was planted, or undefined for a key that is none.
export function plantedAt(tx: Tx, keyId: string): string | undefined {
  return tx.all<{ planted: string }>(`canary ${keyId}`, "SELECT planted FROM canaries WHERE key_id = ?", keyId)[0]?.planted;
}
