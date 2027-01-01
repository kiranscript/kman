import type { Tx } from "./tx.ts";

export type NewAuditEntry = {
  ts: number;
  actor: string; // such as "owner" or "system:detect"
  action: string;
  targetKind: string;
  targetId: string;
  incidentId: number; // 0 for none
  beforeJSON: string; // empty for none, as are the rest
  afterJSON: string;
  clientIP: string;
  requestId: string;
};

export type AuditEntry = NewAuditEntry & { id: number };

const columns = `id, ts, actor, action, target_kind AS targetKind, target_id AS targetId, COALESCE(incident_id, 0) AS incidentId, COALESCE(before_json, '') AS beforeJSON,
  COALESCE(after_json, '') AS afterJSON, COALESCE(client_ip, '') AS clientIP, COALESCE(request_id, '') AS requestId`;

// Adds an entry. There is no way to change or remove one, except the prune of old ones.
export function appendAudit(tx: Tx, e: NewAuditEntry): AuditEntry {
  return tx.one(
    "append audit entry",
    `INSERT INTO audit_log (ts, actor, action, target_kind, target_id, incident_id, before_json, after_json, client_ip, request_id)
      VALUES (?, ?, ?, ?, ?, NULLIF(?, 0), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, '')) RETURNING ${columns}`,
    e.ts, e.actor, e.action, e.targetKind, e.targetId, e.incidentId, e.beforeJSON, e.afterJSON, e.clientIP, e.requestId,
  );
}

export type AuditFilter = {
  afterId: number; // entries with a larger id
  beforeId: number; // and with a smaller one, unless 0
  actor: string; // empty for any
  action: string; // empty for any
  newest: boolean; // the page ends at the newest entry instead of starting at the oldest
};

// One page of the log, oldest first.
export function listAudit(tx: Tx, { afterId, beforeId, actor, action, newest }: AuditFilter, limit: number): AuditEntry[] {
  const page = tx.all<AuditEntry>(
    "list audit entries",
    `SELECT ${columns} FROM audit_log WHERE id > ?1 AND (?2 = 0 OR id < ?2) AND (?3 = '' OR actor = ?3) AND (?4 = '' OR action = ?4) ORDER BY id ${newest ? "DESC" : "ASC"} LIMIT ?5`,
    afterId, beforeId, actor, action, limit,
  );
  return newest ? page.reverse() : page;
}

// Every entry of an action on one target, newest first.
export function auditEntriesOf(tx: Tx, targetKind: string, targetId: string, action: string): AuditEntry[] {
  const sql = `SELECT ${columns} FROM audit_log WHERE target_kind = ? AND target_id = ? AND action = ? ORDER BY ts DESC, id DESC`;
  return tx.all("list audit entries", sql, targetKind, targetId, action);
}

// Every entry that carries an incident's id, oldest first: with its detections, the incident's timeline.
export function auditEntriesForIncident(tx: Tx, incidentId: number): AuditEntry[] {
  return tx.all("list incident audit entries", `SELECT ${columns} FROM audit_log WHERE incident_id = ? ORDER BY id`, incidentId);
}

// Who the log names, and what it says they did.
export function auditNames(tx: Tx): { actors: string[]; actions: string[] } {
  const distinct = (column: "actor" | "action") =>
    tx.all<{ name: string }>("list audit names", `SELECT DISTINCT ${column} AS name FROM audit_log ORDER BY ${column}`).map(({ name }) => name);
  return { actors: distinct("actor"), actions: distinct("action") };
}
