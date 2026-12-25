// Everything the gateway needs to start: the whole registry, and each credential in the clear.
import type { Change, Key, Upstream } from "../registry/registry.ts";
import { listCredentials } from "../store/credentials.ts";
import { listKeys, listKeySecrets, type KeySecret, type VirtualKey } from "../store/keys.ts";
import { readMeta } from "../store/meta.ts";
import type { Store } from "../store/store.ts";
import { listUpstreams, type Upstream as StoredUpstream } from "../store/upstreams.ts";
import type { Vault } from "../vault/vault.ts";

const hashSize = 32;
const retiredForMs = 30 * 24 * 60 * 60 * 1000;

export type Secrets = [id: string, secret: Uint8Array<ArrayBuffer>][];

export function load(store: Store, vault: Vault): { change: Change; secrets: Secrets } {
  const stored = store.do((tx) => ({
    generation: readMeta(tx).generation,
    upstreams: listUpstreams(tx),
    credentials: listCredentials(tx),
    keys: listKeys(tx),
    keySecrets: Map.groupBy(listKeySecrets(tx), (s) => s.keyId),
  }));
  const change: Change = {
    generation: stored.generation,
    reset: true,
    upstreams: stored.upstreams.map(publishedUpstream),
    credentials: stored.credentials.map(({ id, upstreamId, name, generation }) => ({ id, upstreamId, name, generation })),
    keys: stored.keys.map((key) => publishedKey(key, stored.keySecrets.get(key.id) ?? [])),
    deletedUpstreams: [],
    deletedCredentials: [],
    deletedKeys: [],
  };
  const secrets: Secrets = [];
  for (const credential of stored.credentials) {
    try {
      secrets.push([credential.id, vault.open(credential.id, credential)]);
    } catch (err) {
      for (const [, secret] of secrets) secret.fill(0);
      throw new Error(`load secret ${credential.id}: ${(err as Error).message}`, { cause: err });
    }
  }
  return { change, secrets };
}

function publishedUpstream({ pathAllowlistJSON, authJSON, ...upstream }: StoredUpstream): Upstream {
  const parse = <T>(what: string, json: string): T => {
    try {
      return JSON.parse(json) as T;
    } catch (err) {
      throw new Error(`admin: upstream ${upstream.id}: ${what}: ${(err as Error).message}`, { cause: err });
    }
  };
  const auth = parse<{ style?: string; header?: string; basic_username?: string }>("auth", authJSON);
  return {
    ...upstream,
    paths: parse<string[] | null>("path allowlist", pathAllowlistJSON) ?? [],
    auth: { style: auth.style ?? "", header: auth.header ?? "", basicUsername: auth.basic_username ?? "" },
  };
}

// stored are the key's secrets, newest first.
function publishedKey({ policyJSON, ...key }: VirtualKey, stored: KeySecret[]): Key {
  const published: Key = { ...key, policy: policyJSON, secrets: [], retired: [] };
  for (const [i, { hash, state, createdAt, validUntil, forgetAt }] of stored.entries()) {
    if (hash.length !== hashSize) throw new Error(`key ${key.id}: a secret hash of ${hash.length} bytes`);
    if (state !== "retired") published.secrets.push({ hash, validUntil });
    // A previous secret is retired by time alone, when its grace ends, and nothing is published then: it is said now.
    if (state !== "current" && validUntil !== 0) {
      published.retired.push({ hash, replacedAt: stored[i - 1]?.createdAt ?? createdAt, from: validUntil, until: forgetAt || validUntil + retiredForMs });
    }
  }
  return published;
}
