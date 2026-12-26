// Everything the gateway needs to start: the whole registry, and each credential in the clear.
import type { Change } from "../registry/registry.ts";
import { listCredentials } from "../store/credentials.ts";
import { listKeys, listKeySecrets } from "../store/keys.ts";
import { readMeta } from "../store/meta.ts";
import type { Store } from "../store/store.ts";
import { listUpstreams } from "../store/upstreams.ts";
import type { Vault } from "../vault/vault.ts";
import { publishedCredential, publishedKey, publishedUpstream } from "./published.ts";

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
    credentials: stored.credentials.map(publishedCredential),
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
