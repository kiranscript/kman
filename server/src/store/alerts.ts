// Where alerts go, and the alerts that wait to be sent there.
import { StoreError } from "./errors.ts";
import type { Tx, Value } from "./tx.ts";

export const severities = ["low", "medium", "high", "critical"] as const; // lowest first
export type Severity = (typeof severities)[number];

// A Slack channel or a signed webhook. Its address and signing secret are sealed by the vault, so the row holds nothing
// secret without the data key.
export type AlertChannel = {
  id: string; // "ch_" and 12 random characters, which the sealing binds
  name: string; // unique among those not removed
  kind: string; // "slack" or "webhook"
  ciphertext: Uint8Array; // of a ChannelConfig, as JSON
  nonce: Uint8Array;
  dataKeyId: string;
  host: string; // of the address, which is all of it that may be shown
  minSeverity: string;
  lifecycleAlerts: boolean; // whether it also takes spend and lifecycle warnings
  createdAt: number;
};

export type ChannelConfig = { url: string; signing_secret?: string };

type ChannelRow = Omit<AlertChannel, "lifecycleAlerts"> & { lifecycle: number };

const channelColumns = `id, name, kind, config_ciphertext AS ciphertext, nonce, dek_id AS dataKeyId, display_host AS host, min_severity AS minSeverity,
  lifecycle_alerts AS lifecycle, created_at AS createdAt`;

const channel = ({ lifecycle, ...row }: ChannelRow): AlertChannel => ({ ...row, lifecycleAlerts: lifecycle === 1 });

// What this kman doesn't know counts as medium, the default, and never as everything.
const rank = (severity: string) => {
  const i = severities.indexOf(severity as Severity);
  return i < 0 ? severities.indexOf("medium") : i;
};

// Whether a channel is meant to get what is of this severity.
export const takes = ({ minSeverity }: Pick<AlertChannel, "minSeverity">, severity: string): boolean => rank(severity) >= rank(minSeverity);

export function createChannel(tx: Tx, c: AlertChannel): AlertChannel {
  const row = tx.one<ChannelRow>(
    `create alert channel ${c.name}`,
    `INSERT INTO alert_channels (id, name, kind, config_ciphertext, nonce, dek_id, display_host, min_severity, lifecycle_alerts, created_at, updated_at, generation)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11) RETURNING ${channelColumns}`,
    c.id, c.name, c.kind, c.ciphertext, c.nonce, c.dataKeyId, c.host, c.minSeverity, c.lifecycleAlerts, c.createdAt, tx.generation(),
  );
  return channel(row);
}

// Every channel not removed, by name.
export const listChannels = (tx: Tx): AlertChannel[] => tx.all<ChannelRow>("list alert channels", `SELECT ${channelColumns} FROM alert_channels WHERE deleted_at IS NULL ORDER BY name`).map(channel);

export const channelById = (tx: Tx, id: string): AlertChannel => channel(tx.one(`alert channel ${id}`, `SELECT ${channelColumns} FROM alert_channels WHERE id = ? AND deleted_at IS NULL`, id));

export const channelByName = (tx: Tx, name: string): AlertChannel => channel(tx.one(`alert channel ${name}`, `SELECT ${channelColumns} FROM alert_channels WHERE name = ? AND deleted_at IS NULL`, name));

// Removes a channel, which frees its name, wipes its address, and gives up the alerts that still wait for it.
export function deleteChannel(tx: Tx, id: string, at: number): void {
  tx.one(
    `delete alert channel ${id}`,
    `UPDATE alert_channels SET deleted_at = ?1, updated_at = ?1, generation = ?2, config_ciphertext = x'', nonce = x'' WHERE id = ?3 AND deleted_at IS NULL RETURNING id`,
    at, tx.generation(), id,
  );
  tx.run(`give up alerts for channel ${id}`, `UPDATE alert_outbox SET failed_at = ?, last_error = 'the channel was removed' WHERE channel_id = ? AND delivered_at IS NULL AND failed_at IS NULL`, at, id);
}

// An alert that waits for one channel until it is delivered or given up.
export type OutboxAlert = {
  id: number;
  channelId: string;
  kind: string; // what raised it, such as "audit"
  incidentId: number; // 0 for none
  priority: boolean; // sent before ordinary ones
  payload: string; // the alert, as JSON. It never holds a secret
  createdAt: number;
  attempts: number;
};

const waiting = "channel_id = ? AND delivered_at IS NULL AND failed_at IS NULL";

export function enqueueAlert(tx: Tx, a: Omit<OutboxAlert, "id" | "attempts"> & { nextAttemptAt?: number }): OutboxAlert {
  const { urgent, ...row } = tx.one<Omit<OutboxAlert, "priority"> & { urgent: number }>(
    "enqueue alert",
    `INSERT INTO alert_outbox (channel_id, kind, incident_id, priority, payload_json, created_at, next_attempt_at)
      VALUES (?1, ?2, NULLIF(?3, 0), ?4, ?5, ?6, ?7)
      RETURNING id, channel_id AS channelId, kind, COALESCE(incident_id, 0) AS incidentId, priority AS urgent, payload_json AS payload, created_at AS createdAt, attempts`,
    a.channelId, a.kind, a.incidentId, a.priority, a.payload, a.createdAt, a.nextAttemptAt ?? a.createdAt,
  );
  return { ...row, priority: urgent === 1 };
}

// The alerts of a channel to send now, at most this many: those with priority first, and then the oldest.
export function dueAlerts(tx: Tx, channelId: string, now: number, limit: number): OutboxAlert[] {
  const rows = tx.all<Omit<OutboxAlert, "priority"> & { urgent: number }>(
    "list due alerts",
    `SELECT id, channel_id AS channelId, kind, COALESCE(incident_id, 0) AS incidentId, priority AS urgent, payload_json AS payload, created_at AS createdAt, attempts
      FROM alert_outbox WHERE ${waiting} AND next_attempt_at <= ? ORDER BY priority DESC, id LIMIT ?`,
    channelId, now, limit,
  );
  return rows.map(({ urgent, ...row }) => ({ ...row, priority: urgent === 1 }));
}

// When the next alert of a channel is due, or undefined when none waits.
export const nextDue = (tx: Tx, channelId: string): number | undefined =>
  tx.one<{ next: number | null }>("next due alert", `SELECT min(next_attempt_at) AS next FROM alert_outbox WHERE ${waiting}`, channelId).next ?? undefined;

export function alertDelivered(tx: Tx, id: number, at: number): void {
  markAlert(tx, `UPDATE alert_outbox SET delivered_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?`, at, id);
}

// Records an attempt that failed, for another at next.
export function alertRetry(tx: Tx, id: number, next: number, reason: string): void {
  markAlert(tx, `UPDATE alert_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?`, next, reason, id);
}

export function alertFailed(tx: Tx, id: number, at: number, reason: string): void {
  markAlert(tx, `UPDATE alert_outbox SET attempts = attempts + 1, failed_at = ?, last_error = ? WHERE id = ?`, at, reason, id);
}

function markAlert(tx: Tx, sql: string, ...values: Value[]): void {
  if (tx.run("update alert", sql, ...values) === 0) throw new StoreError("not_found", "alert");
}

export type OutboxCount = {
  pending: number;
  failed: number;
  delivered: number;
  lastError: string; // why the newest alert whose last attempt failed did, or empty
};

// What the outbox holds, by channel.
export function outboxCounts(tx: Tx): Map<string, OutboxCount> {
  const rows = tx.all<OutboxCount & { id: string }>(
    "count the outbox",
    `SELECT channel_id AS id, count(*) FILTER (WHERE delivered_at IS NULL AND failed_at IS NULL) AS pending, count(*) FILTER (WHERE failed_at IS NOT NULL) AS failed,
        count(*) FILTER (WHERE delivered_at IS NOT NULL) AS delivered,
        COALESCE((SELECT last_error FROM alert_outbox o WHERE o.channel_id = alert_outbox.channel_id AND o.last_error IS NOT NULL ORDER BY o.id DESC LIMIT 1), '') AS lastError
      FROM alert_outbox GROUP BY channel_id`,
  );
  return new Map(rows.map(({ id, ...count }) => [id, count]));
}

// Records that a warning was sent, and returns whether this is the first time, which alone is to be sent. So a warning is
// sent once for each period, also across restarts. period says what it is about: a day (2026-11-11), a month (2026-11), or
// a label that can't be taken for either.
export const markWarned = (tx: Tx, keyId: string, period: string, threshold: number, at: number): boolean =>
  tx.run(`record warning for key ${keyId}`, `INSERT OR IGNORE INTO budget_alerts (key_id, period, threshold, sent_at) VALUES (?, ?, ?, ?)`, keyId, period, threshold, at) === 1;

// Takes that back, in the same transaction, for a warning that no channel got: it is still owed.
export function unmarkWarned(tx: Tx, keyId: string, period: string, threshold: number): void {
  tx.run(`take back warning for key ${keyId}`, `DELETE FROM budget_alerts WHERE key_id = ? AND period = ? AND threshold = ?`, keyId, period, threshold);
}
