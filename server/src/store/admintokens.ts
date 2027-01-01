import type { Tx } from "./tx.ts";

export type AdminToken = {
  name: string; // for good: a revoked token keeps its name
  hash: Uint8Array;
  createdAt: number;
  lastUsedAt: number; // 0 for never
  revokedAt: number; // 0 for not
  generation: number;
};

const columns = `name, token_hash AS hash, created_at AS createdAt, COALESCE(last_used_at, 0) AS lastUsedAt, COALESCE(revoked_at, 0) AS revokedAt, generation`;

export function createAdminToken(tx: Tx, name: string, hash: Uint8Array, at: number): AdminToken {
  const sql = `INSERT INTO admin_tokens (name, token_hash, created_at, generation) VALUES (?, ?, ?, ?) RETURNING ${columns}`;
  return tx.one(`create admin token ${name}`, sql, name, hash, at, tx.generation());
}

export function adminTokenByHash(tx: Tx, hash: Uint8Array): AdminToken {
  return tx.one("admin token by hash", `SELECT ${columns} FROM admin_tokens WHERE token_hash = ?`, hash);
}

export function adminTokenByName(tx: Tx, name: string): AdminToken {
  return tx.one(`admin token ${name}`, `SELECT ${columns} FROM admin_tokens WHERE name = ?`, name);
}

// Every token, revoked or not, by name.
export function listAdminTokens(tx: Tx): AdminToken[] {
  return tx.all("list admin tokens", `SELECT ${columns} FROM admin_tokens ORDER BY name`);
}

// Replaces a live token's secret.
export function rotateAdminToken(tx: Tx, name: string, hash: Uint8Array): AdminToken {
  const sql = `UPDATE admin_tokens SET token_hash = ?, generation = ? WHERE name = ? AND revoked_at IS NULL RETURNING ${columns}`;
  return tx.one(`rotate admin token ${name}`, sql, hash, tx.generation(), name);
}

export function revokeAdminToken(tx: Tx, name: string, at: number): AdminToken {
  const sql = `UPDATE admin_tokens SET revoked_at = ?, generation = ? WHERE name = ? AND revoked_at IS NULL RETURNING ${columns}`;
  return tx.one(`revoke admin token ${name}`, sql, at, tx.generation(), name);
}

// Records a use. It is no change to what kman does, so it takes no generation.
export function touchAdminToken(tx: Tx, name: string, at: number): void {
  tx.run(`touch admin token ${name}`, `UPDATE admin_tokens SET last_used_at = ? WHERE name = ?`, at, name);
}
