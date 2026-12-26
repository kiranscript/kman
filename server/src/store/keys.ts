import type { Tx } from "./tx.ts";

export type KeyStatus = "active" | "disabled" | "revoked";

// A virtual key. Its secrets are apart, as hashes.
export type VirtualKey = {
  id: string; // the key id inside the token
  name: string; // empty for none; unique among those not revoked
  credentialId: string; // empty for a canary
  kind: "standard" | "canary";
  status: KeyStatus;
  note: string;
  tagsJSON: string;
  policyJSON: string;
  policyVersion: number;
  expiresAt: number; // 0 for never
  createdAt: number;
  disabledAt: number; // 0 for not
  revokedAt: number; // 0 for not
  generation: number;
};

export type KeySecret = {
  keyId: string;
  hash: Uint8Array;
  state: "current" | "previous" | "retired";
  createdAt: number;
  validUntil: number; // 0 for no limit
  forgetAt: number; // 0 for no limit
};

const columns = `key_id AS id, COALESCE(name, '') AS name, COALESCE(credential_id, '') AS credentialId, kind, status, note, tags_json AS tagsJSON,
  policy_json AS policyJSON, policy_version AS policyVersion, COALESCE(expires_at, 0) AS expiresAt, created_at AS createdAt, COALESCE(disabled_at, 0) AS disabledAt,
  COALESCE(revoked_at, 0) AS revokedAt, generation`;

// Every key, revoked or not, oldest first.
export function listKeys(tx: Tx): VirtualKey[] {
  return tx.all("list keys", `SELECT ${columns} FROM virtual_keys ORDER BY created_at, key_id`);
}

export function keyById(tx: Tx, id: string): VirtualKey {
  return tx.one(`key ${id}`, `SELECT ${columns} FROM virtual_keys WHERE key_id = ?`, id);
}

// The key with that name, which a revoked one gives up.
export function keyByName(tx: Tx, name: string): VirtualKey {
  return tx.one(`key ${name}`, `SELECT ${columns} FROM virtual_keys WHERE name = ? AND status <> 'revoked'`, name);
}

// Adds an active key with its first secret.
export function createKey(tx: Tx, k: Omit<VirtualKey, "status" | "disabledAt" | "revokedAt" | "generation">, secretHash: Uint8Array): VirtualKey {
  const created = tx.one<VirtualKey>(
    `create key ${k.id}`,
    `INSERT INTO virtual_keys (key_id, name, credential_id, kind, status, note, tags_json, policy_json, policy_version, expires_at, created_at, generation)
      VALUES (?, NULLIF(?, ''), NULLIF(?, ''), ?, 'active', ?, ?, ?, ?, NULLIF(?, 0), ?, ?) RETURNING ${columns}`,
    k.id, k.name, k.credentialId, k.kind, k.note, k.tagsJSON, k.policyJSON, k.policyVersion, k.expiresAt, k.createdAt, tx.generation(),
  );
  tx.run(`create key ${k.id} secret`, `INSERT INTO key_secrets (key_id, secret_hash, state, created_at) VALUES (?, ?, 'current', ?)`, k.id, secretHash, k.createdAt);
  return created;
}

// Writes everything about a key that can change, except its secrets.
export function updateKey(tx: Tx, k: VirtualKey): VirtualKey {
  return tx.one(
    `update key ${k.id}`,
    `UPDATE virtual_keys SET name = NULLIF(?, ''), status = ?, note = ?, tags_json = ?, policy_json = ?, policy_version = ?, expires_at = NULLIF(?, 0),
      disabled_at = NULLIF(?, 0), revoked_at = NULLIF(?, 0), generation = ? WHERE key_id = ? RETURNING ${columns}`,
    k.name, k.status, k.note, k.tagsJSON, k.policyJSON, k.policyVersion, k.expiresAt, k.disabledAt, k.revokedAt, tx.generation(), k.id,
  );
}

// Every key's secrets, or only one key's, each key's newest first.
export function listKeySecrets(tx: Tx, keyId = ""): KeySecret[] {
  return tx.all(
    "list key secrets",
    `SELECT key_id AS keyId, secret_hash AS hash, state, created_at AS createdAt, COALESCE(valid_until, 0) AS validUntil, COALESCE(forget_at, 0) AS forgetAt
      FROM key_secrets WHERE ?1 = '' OR key_id = ?1 ORDER BY key_id, created_at DESC, rowid DESC`,
    keyId,
  );
}

// Gives a key a new secret. The current one stays for the grace, as the previous one, or is retired at once with none. An
// earlier previous one is retired now, because a key has at most two that work. Hashes are kept until forgetMs after their
// secret stopped working.
export function rotateKeySecret(tx: Tx, id: string, hash: Uint8Array, at: number, graceMs: number, forgetMs: number): VirtualKey {
  const key = tx.one<VirtualKey>(`rotate key ${id}`, `UPDATE virtual_keys SET generation = ? WHERE key_id = ? RETURNING ${columns}`, tx.generation(), id);
  const retire = (state: KeySecret["state"]) =>
    tx.run(
      `retire secrets of key ${id}`,
      `UPDATE key_secrets SET state = 'retired', valid_until = MIN(COALESCE(valid_until, ?1), ?1), forget_at = MIN(COALESCE(valid_until, ?1), ?1) + ?2 WHERE key_id = ?3 AND state = ?4`,
      at, forgetMs, id, state,
    );
  retire("previous");
  if (graceMs > 0) tx.run(`demote the secret of key ${id}`, `UPDATE key_secrets SET state = 'previous', valid_until = ? WHERE key_id = ? AND state = 'current'`, at + graceMs, id);
  else retire("current");
  tx.run(`add the new secret of key ${id}`, `INSERT INTO key_secrets (key_id, secret_hash, state, created_at) VALUES (?, ?, 'current', ?)`, id, hash, at);
  return key;
}

// Retires the previous secrets whose grace has ended, and deletes the retired ones whose time is up. Returns when the next
// grace ends, or 0 when none runs. It takes no generation: the gateway stops a secret at the end of its grace by itself.
export function settleKeySecrets(tx: Tx, now: number, forgetMs: number): number {
  tx.run("retire secrets", `UPDATE key_secrets SET state = 'retired', forget_at = valid_until + ? WHERE state = 'previous' AND valid_until <= ?`, forgetMs, now);
  tx.run("forget secrets", `DELETE FROM key_secrets WHERE state = 'retired' AND forget_at <= ?`, now);
  return tx.one<{ next: number }>("next grace", `SELECT COALESCE(MIN(valid_until), 0) AS next FROM key_secrets WHERE state = 'previous'`).next;
}
