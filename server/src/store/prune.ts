// Deletes what retention lets go (SPEC §14). Daily spend and incidents are kept for good, so nothing here deletes them.
import { byItsUsers, dayMs, hourMs } from "./events.ts";
import type { Tx } from "./tx.ts";

// What is older than this goes.
export type Cutoffs = { events: number; hourlyUsage: number; deliveredAlerts: number };

// How many rows of each a prune deletes.
export type Pruned = { events: number; hourlyUsage: number; deliveredAlerts: number };

// Begins a prune, and says what it comes to. Everything goes now but the events: there can be a million of them, so
// pruneEvents takes them a few at a time. What was added up from them is right at once.
//
// usage_hourly, which counted the events as they came, keeps an hour that reaches past the cutoff, as a row can't be cut in
// half. An alert that is still pending, or was given up on, is kept: the operator has not seen what it said.
export function beginPrune(tx: Tx, cutoffs: Cutoffs): Pruned {
  const { events } = tx.one<{ events: number }>("prune events", `SELECT count(*) AS events FROM events WHERE ts < ?`, cutoffs.events);
  if (events > 0) pruneCallers(tx, cutoffs.events);
  return {
    events,
    hourlyUsage: tx.run("prune hourly usage", `DELETE FROM usage_hourly WHERE hour + ? <= ?`, hourMs, cutoffs.hourlyUsage),
    deliveredAlerts: tx.run("prune delivered alerts", `DELETE FROM alert_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?`, cutoffs.deliveredAlerts),
  };
}

// Deletes the oldest events before a moment, at most this many, and returns how many it did.
export const pruneEvents = (tx: Tx, before: number, most: number): number =>
  tx.run("prune events", `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < ? ORDER BY ts LIMIT ?)`, before, most);

// Deletes audit entries older than before: the one thing that may delete from the audit log, and only inside this guard.
// meta.audit_prune_before opens the append-only trigger for rows older than it, and closes it again in the same
// transaction, so a prune that fails or rolls back leaves the log whole and the guard shut.
export function pruneAuditLog(tx: Tx, before: number): number {
  tx.run("prune the audit log", `UPDATE meta SET audit_prune_before = ? WHERE id = 1`, before);
  const deleted = tx.run("prune the audit log", `DELETE FROM audit_log WHERE ts < ?`, before);
  tx.run("prune the audit log", `UPDATE meta SET audit_prune_before = NULL WHERE id = 1`);
  return deleted;
}

// The caller buckets that began before the one that holds this moment go. That one is made again from what it keeps: an
// hour from its events, and a day from its hours, which are far fewer than its events.
function pruneCallers(tx: Tx, before: number): void {
  const what = "prune callers";
  const [hour, day] = [hourMs, dayMs].map((span) => Math.floor(before / span) * span);
  tx.run(what, `DELETE FROM caller_buckets WHERE span = ? AND start <= ?`, hourMs, hour);
  tx.run(what, `DELETE FROM caller_buckets WHERE span = ? AND start <= ?`, dayMs, day);
  tx.run(
    what,
    `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen)
      SELECT key_id, ?1, ?2, COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0), SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts)
      FROM events WHERE key_id IS NOT NULL AND ${byItsUsers} AND ts >= ?3 AND ts < ?2 + ?1 GROUP BY 1, 4, 5, 6`,
    hourMs, hour, before,
  );
  tx.run(
    what,
    `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen)
      SELECT key_id, ?1, ?2, client, country, asn, SUM(requests), SUM(blocked), MIN(first_seen), MAX(last_seen)
      FROM caller_buckets WHERE span = ?3 AND start >= ?2 AND start < ?2 + ?1 GROUP BY 1, 4, 5, 6`,
    dayMs, day, hourMs,
  );
}
