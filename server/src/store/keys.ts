import type { Tx } from "./tx.ts";

export type KeyStatus = "active" | "disabled" | "revoked";

// A virtual key. Its secrets are apart, as hashes.
export type VirtualKey = {
  id: string; // the key id inside the token
  name: string; // empty for none; unique among those not revoked
  credentialId: string; // empty for a canary
  status: KeyStatus;
  policyJSON: string;
  policyVersion: number;
  expiresAt: number; // 0 for never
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

// Every key, revoked or not, oldest first.
export function listKeys(tx: Tx): VirtualKey[] {
  return tx.all(
    "list keys",
    `SELECT key_id AS id, COALESCE(name, '') AS name, COALESCE(credential_id, '') AS credentialId, status, policy_json AS policyJSON, policy_version AS policyVersion,
      COALESCE(expires_at, 0) AS expiresAt, generation FROM virtual_keys ORDER BY created_at, key_id`,
  );
}

// Every key's secrets, each key's newest first.
export function listKeySecrets(tx: Tx): KeySecret[] {
  return tx.all(
    "list key secrets",
    `SELECT key_id AS keyId, secret_hash AS hash, state, created_at AS createdAt, COALESCE(valid_until, 0) AS validUntil, COALESCE(forget_at, 0) AS forgetAt
      FROM key_secrets ORDER BY key_id, created_at DESC`,
  );
}
