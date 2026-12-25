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
