import type { Tx } from "./tx.ts";

// A real secret for one upstream, sealed by the vault.
export type Credential = {
  id: string; // "cr_" and 12 random characters, which the sealing binds
  upstreamId: string;
  name: string; // unique among those not deleted
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  dataKeyId: string;
  last4: string; // of the secret; empty for one too short to show any of
  createdAt: number;
  rotatedAt: number; // when the secret was last replaced; 0 for never
  generation: number;
};

const columns = `id, upstream_id AS upstreamId, name, ciphertext, nonce, dek_id AS dataKeyId, last4, created_at AS createdAt, COALESCE(rotated_at, 0) AS rotatedAt, generation`;

// Every credential not deleted, by name.
export function listCredentials(tx: Tx): Credential[] {
  return tx.all("list credentials", `SELECT ${columns} FROM credentials WHERE deleted_at IS NULL ORDER BY name`);
}

export function credentialById(tx: Tx, id: string): Credential {
  return tx.one(`credential ${id}`, `SELECT ${columns} FROM credentials WHERE id = ? AND deleted_at IS NULL`, id);
}

export function credentialByName(tx: Tx, name: string): Credential {
  return tx.one(`credential ${name}`, `SELECT ${columns} FROM credentials WHERE name = ? AND deleted_at IS NULL`, name);
}

export function createCredential(tx: Tx, c: Omit<Credential, "rotatedAt" | "generation">): Credential {
  return tx.one(
    `create credential ${c.name}`,
    `INSERT INTO credentials (id, upstream_id, name, ciphertext, nonce, dek_id, last4, created_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`,
    c.id, c.upstreamId, c.name, c.ciphertext, c.nonce, c.dataKeyId, c.last4, c.createdAt, tx.generation(),
  );
}

export function updateCredential(tx: Tx, c: Credential): Credential {
  return tx.one(
    `update credential ${c.id}`,
    `UPDATE credentials SET name = ?, ciphertext = ?, nonce = ?, dek_id = ?, last4 = ?, rotated_at = NULLIF(?, 0), generation = ? WHERE id = ? AND deleted_at IS NULL RETURNING ${columns}`,
    c.name, c.ciphertext, c.nonce, c.dataKeyId, c.last4, c.rotatedAt, tx.generation(), c.id,
  );
}

export function deleteCredential(tx: Tx, id: string, at: number): void {
  const sql = `UPDATE credentials SET deleted_at = ?, generation = ? WHERE id = ? AND deleted_at IS NULL RETURNING id`;
  tx.one(`delete credential ${id}`, sql, at, tx.generation(), id);
}

// The ids of the keys that use it, except revoked ones.
export function keysOnCredential(tx: Tx, id: string): string[] {
  const sql = `SELECT key_id AS id FROM virtual_keys WHERE credential_id = ? AND status <> 'revoked' ORDER BY key_id`;
  return tx.all<{ id: string }>(`keys on credential ${id}`, sql, id).map((key) => key.id);
}
