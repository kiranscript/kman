import type { Tx } from "./tx.ts";

// A real secret for one upstream, sealed by the vault.
export type Credential = {
  id: string; // "cr_" and 12 random characters, which the sealing binds
  upstreamId: string;
  name: string; // unique among those not deleted
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  dataKeyId: string;
  generation: number;
};

// Every credential not deleted, by name.
export function listCredentials(tx: Tx): Credential[] {
  return tx.all("list credentials", `SELECT id, upstream_id AS upstreamId, name, ciphertext, nonce, dek_id AS dataKeyId, generation FROM credentials WHERE deleted_at IS NULL ORDER BY name`);
}
