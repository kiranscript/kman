// What signing in to the dashboard needs. None of it is anything the gateway reads, so none of it takes a generation.
import { newId } from "./ids.ts";
import type { Tx } from "./tx.ts";

export type OperatorPassword = { hash: string; passes: number; memory: number; threads: number };

export type DashboardSession = {
  id: string; // "ds_" and 12 characters
  tokenHash: Uint8Array;
  createdAt: number;
  lastUsedAt: number;
  idleUntil: number;
  expiresAt: number;
  remembered: number; // 1 or 0
  elevatedUntil: number; // 0 for never
  client: string;
  clientIP: string;
  revokedAt: number; // 0 for not
};

// setup makes the first password, and reset replaces one that is lost.
export type SetupPurpose = "setup" | "reset";

export type SetupToken = {
  id: string; // "st_" and 12 characters
  tokenHash: Uint8Array;
  purpose: SetupPurpose;
  createdAt: number;
  expiresAt: number;
  consumedAt: number; // 0 for not
};

const sessionColumns = `id, token_hash AS tokenHash, created_at AS createdAt, last_used_at AS lastUsedAt, idle_until AS idleUntil, expires_at AS expiresAt, remembered,
  COALESCE(elevated_until, 0) AS elevatedUntil, client, client_ip AS clientIP, COALESCE(revoked_at, 0) AS revokedAt`;
const tokenColumns = `id, token_hash AS tokenHash, purpose, created_at AS createdAt, expires_at AS expiresAt, COALESCE(consumed_at, 0) AS consumedAt`;

export function hasOperatorPassword(tx: Tx): boolean {
  return tx.all("check operator password", "SELECT id FROM operator_auth WHERE id = 1").length > 0;
}

export function operatorPassword(tx: Tx): string {
  return tx.one<{ hash: string }>("read operator auth", "SELECT password_hash AS hash FROM operator_auth WHERE id = 1").hash;
}

export function setOperatorPassword(tx: Tx, { hash, passes, memory, threads }: OperatorPassword, at: number): void {
  const sql = `INSERT INTO operator_auth (id, password_hash, argon_time, argon_memory, argon_threads, created_at, updated_at) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?5)
    ON CONFLICT (id) DO UPDATE SET password_hash = excluded.password_hash, argon_time = excluded.argon_time, argon_memory = excluded.argon_memory,
      argon_threads = excluded.argon_threads, updated_at = excluded.updated_at`;
  tx.run("set operator auth", sql, hash, passes, memory, threads, at);
}

export type NewSession = Pick<DashboardSession, "tokenHash" | "createdAt" | "idleUntil" | "expiresAt" | "client" | "clientIP"> & { remembered: boolean };

export function createDashboardSession(tx: Tx, s: NewSession): DashboardSession {
  const sql = `INSERT INTO dashboard_sessions (id, token_hash, created_at, last_used_at, idle_until, expires_at, remembered, client, client_ip)
    VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING ${sessionColumns}`;
  return tx.one("create dashboard session", sql, newId("ds_"), s.tokenHash, s.createdAt, s.idleUntil, s.expiresAt, s.remembered, s.client, s.clientIP);
}

export function dashboardSession(tx: Tx, id: string): DashboardSession {
  return tx.one(`dashboard session ${id}`, `SELECT ${sessionColumns} FROM dashboard_sessions WHERE id = ?`, id);
}

export function dashboardSessionByHash(tx: Tx, hash: Uint8Array): DashboardSession {
  return tx.one("dashboard session by hash", `SELECT ${sessionColumns} FROM dashboard_sessions WHERE token_hash = ?`, hash);
}

// The sessions that are live, newest first.
export function listDashboardSessions(tx: Tx, now: number): DashboardSession[] {
  const sql = `SELECT ${sessionColumns} FROM dashboard_sessions WHERE revoked_at IS NULL AND expires_at > ?1 AND idle_until > ?1 ORDER BY created_at DESC, id DESC`;
  return tx.all("list active dashboard sessions", sql, now);
}

// Quietly: a page that reads again when something changed would, by reading, change something again.
export function touchDashboardSession(tx: Tx, id: string, at: number, idleUntil: number): DashboardSession {
  const sql = `UPDATE dashboard_sessions SET last_used_at = ?, idle_until = ? WHERE id = ? AND revoked_at IS NULL RETURNING ${sessionColumns}`;
  return tx.quietly(() => tx.one(`touch dashboard session ${id}`, sql, at, idleUntil, id));
}

export function elevateDashboardSession(tx: Tx, id: string, until: number): DashboardSession {
  const sql = `UPDATE dashboard_sessions SET elevated_until = ? WHERE id = ? AND revoked_at IS NULL RETURNING ${sessionColumns}`;
  return tx.one(`elevate dashboard session ${id}`, sql, until, id);
}

export function revokeDashboardSession(tx: Tx, id: string, at: number): DashboardSession {
  const sql = `UPDATE dashboard_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING ${sessionColumns}`;
  return tx.one(`revoke dashboard session ${id}`, sql, at, id);
}

const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);

// These three return the ids of the sessions they end.
export function revokeAllDashboardSessions(tx: Tx, at: number): string[] {
  return ids(tx.all("revoke all dashboard sessions", "UPDATE dashboard_sessions SET revoked_at = ? WHERE revoked_at IS NULL RETURNING id", at));
}

export function revokeOtherDashboardSessions(tx: Tx, keep: string, at: number): string[] {
  return ids(tx.all("revoke other dashboard sessions", "UPDATE dashboard_sessions SET revoked_at = ? WHERE id <> ? AND revoked_at IS NULL RETURNING id", at, keep));
}

export function deleteExpiredDashboardSessions(tx: Tx, now: number): string[] {
  return ids(tx.all("delete expired dashboard sessions", "DELETE FROM dashboard_sessions WHERE expires_at <= ?1 OR idle_until <= ?1 RETURNING id", now));
}

export function createSetupToken(tx: Tx, hash: Uint8Array, purpose: SetupPurpose, at: number, expiresAt: number): SetupToken {
  const sql = `INSERT INTO setup_tokens (id, token_hash, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING ${tokenColumns}`;
  return tx.one("create setup token", sql, newId("st_"), hash, purpose, at, expiresAt);
}

export function setupTokenByHash(tx: Tx, hash: Uint8Array): SetupToken {
  return tx.one("setup token by hash", `SELECT ${tokenColumns} FROM setup_tokens WHERE token_hash = ?`, hash);
}

// Uses a token up, once.
export function consumeSetupToken(tx: Tx, id: string, at: number): SetupToken {
  const sql = `UPDATE setup_tokens SET consumed_at = ?1 WHERE id = ?2 AND consumed_at IS NULL AND expires_at > ?1 RETURNING ${tokenColumns}`;
  return tx.one(`consume setup token ${id}`, sql, at, id);
}

export function consumePendingSetupTokens(tx: Tx, at: number): void {
  tx.run("consume pending setup tokens", "UPDATE setup_tokens SET consumed_at = ? WHERE consumed_at IS NULL", at);
}

export function deleteExpiredSetupTokens(tx: Tx, now: number): void {
  tx.run("delete expired setup tokens", "DELETE FROM setup_tokens WHERE expires_at <= ?", now);
}
