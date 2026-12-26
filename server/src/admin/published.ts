// The store's rows as the gateway thread has them.
import type { Credential, Key, Upstream } from "../registry/registry.ts";
import type { Credential as StoredCredential } from "../store/credentials.ts";
import { listKeySecrets, type KeySecret, type VirtualKey } from "../store/keys.ts";
import type { Tx } from "../store/tx.ts";
import type { Upstream as StoredUpstream } from "../store/upstreams.ts";

const hashSize = 32;

// How long a retired secret is remembered, so that a use of it can be told from any other bad one.
export const retiredForMs = 30 * 24 * 60 * 60 * 1000;

export function publishedUpstream(row: StoredUpstream): Upstream {
  const { id, name, preset, presetVersion, profile, host, port, tls, serverName, pathAllowlistJSON, injectUsage, authJSON, sdkEnv, sdkBasePath, priceMultiplierPPM, generation } = row;
  const parse = <T>(what: string, json: string): T => {
    try {
      return JSON.parse(json) as T;
    } catch (err) {
      throw new Error(`admin: upstream ${id}: ${what}: ${(err as Error).message}`, { cause: err });
    }
  };
  const auth = parse<{ style?: string; header?: string; basic_username?: string }>("auth", authJSON);
  return {
    id, name, preset, presetVersion, profile, host, port, tls, serverName, injectUsage, sdkEnv, sdkBasePath, priceMultiplierPPM, generation,
    paths: parse<string[] | null>("path allowlist", pathAllowlistJSON) ?? [],
    auth: { style: auth.style ?? "", header: auth.header ?? "", basicUsername: auth.basic_username ?? "" },
  };
}

export const publishedCredential = ({ id, upstreamId, name, generation }: StoredCredential): Credential => ({ id, upstreamId, name, generation });

// secrets are the key's, newest first.
export function publishedKey(row: VirtualKey, secrets: KeySecret[]): Key {
  const { id, name, credentialId, status, expiresAt, policyJSON, policyVersion, generation } = row;
  const published: Key = { id, name, credentialId, status, secrets: [], retired: [], expiresAt, policy: policyJSON, policyVersion, generation };
  for (const [i, { hash, state, createdAt, validUntil, forgetAt }] of secrets.entries()) {
    if (hash.length !== hashSize) throw new Error(`key ${id}: a secret hash of ${hash.length} bytes`);
    if (state !== "retired") published.secrets.push({ hash, validUntil });
    // A previous secret is retired by time alone, when its grace ends, and nothing is published then: it is said now.
    if (state !== "current" && validUntil !== 0) {
      published.retired.push({ hash, replacedAt: secrets[i - 1]?.createdAt ?? createdAt, from: validUntil, until: forgetAt || validUntil + retiredForMs });
    }
  }
  return published;
}

// A key that a command has just written.
export const publishedKeyNow = (tx: Tx, key: VirtualKey): Key => publishedKey(key, listKeySecrets(tx, key.id));
