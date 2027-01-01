import type { Tx } from "./tx.ts";

// The data key, wrapped under the master key.
export type DataKey = {
  id: string; // "dek_" and 12 random characters
  wrapped: Uint8Array;
  nonce: Uint8Array;
  fingerprint: string; // names the master key that wraps it
};

// A second current data key is a conflict.
export function createDataKey(tx: Tx, { id, wrapped, nonce, fingerprint }: DataKey, now: number): void {
  tx.run(`create data key ${id}`, `INSERT INTO data_keys (dek_id, wrapped, nonce, kek_fingerprint, created_at) VALUES (?, ?, ?, ?, ?)`, id, wrapped, nonce, fingerprint, now);
}

export function currentDataKey(tx: Tx): DataKey {
  return tx.one("current data key", `SELECT dek_id AS id, wrapped, nonce, kek_fingerprint AS fingerprint FROM data_keys WHERE retired_at IS NULL`);
}

// One secret sealed under the data key, whichever table holds it. The sealing binds its id, which so stays the same under
// another key.
export type SealedSecret = { kind: "credential" | "channel"; id: string; ciphertext: Uint8Array; nonce: Uint8Array; dataKeyId: string };

export const liveSecrets = `SELECT 'credential' AS kind, id, ciphertext, nonce, dek_id AS dataKeyId FROM credentials WHERE deleted_at IS NULL
  UNION ALL SELECT 'channel', id, config_ciphertext, nonce, dek_id FROM alert_channels WHERE deleted_at IS NULL`;

// Every secret that is not deleted: what a rekey has to seal again.
export const sealedSecrets = (tx: Tx): SealedSecret[] => tx.all("list sealed secrets", liveSecrets);

// Puts a data key in the place of the current one, and secrets, which are sealed under it, over the rows they came from.
// The old key's row goes, so that nothing it wrapped is left, and a row that is itself deleted loses its ciphertext, which
// nothing could open again. A live secret that is not among them fails it, because its row would still need the old key.
export function replaceDataKey(tx: Tx, oldId: string, key: DataKey, secrets: readonly SealedSecret[], now: number): void {
  // Retired first, as there is one current key, while the rows that name either need both.
  tx.one(`retire data key ${oldId}`, `UPDATE data_keys SET retired_at = ? WHERE dek_id = ? AND retired_at IS NULL RETURNING dek_id`, now, oldId);
  createDataKey(tx, key, now);
  const generation = tx.generation();
  for (const { kind, id, ciphertext, nonce } of secrets) {
    const set =
      kind === "credential" ? `credentials SET ciphertext = ?1, nonce = ?2, dek_id = ?3, generation = ?4`
      : `alert_channels SET config_ciphertext = ?1, nonce = ?2, dek_id = ?3, generation = ?4, updated_at = ?6`;
    tx.one(`reseal ${id}`, `UPDATE ${set} WHERE id = ?5 AND deleted_at IS NULL RETURNING id`, ciphertext, nonce, key.id, generation, id, ...(kind === "channel" ? [now] : []));
  }
  tx.run("clear deleted secrets", `UPDATE credentials SET ciphertext = x'', nonce = x'', dek_id = ?, generation = ? WHERE deleted_at IS NOT NULL`, key.id, generation);
  tx.run("clear deleted secrets", `UPDATE alert_channels SET config_ciphertext = x'', nonce = x'', dek_id = ?, generation = ? WHERE deleted_at IS NOT NULL`, key.id, generation);
  tx.run(`delete data key ${oldId}`, `DELETE FROM data_keys WHERE dek_id = ?`, oldId);
}
