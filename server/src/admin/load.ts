// Everything kman needs to start: the whole registry for the gateway, with each credential in the clear, and the config of
// each alert channel.
import type { Change } from "../registry/registry.ts";
import { listChannels } from "../store/alerts.ts";
import { listCredentials } from "../store/credentials.ts";
import { listKeys, listKeySecrets } from "../store/keys.ts";
import { readMeta } from "../store/meta.ts";
import type { Store } from "../store/store.ts";
import { listUpstreams } from "../store/upstreams.ts";
import { errorText } from "../token/text.ts";
import type { Sealed, Vault } from "../vault/vault.ts";
import { publishedCredential, publishedKey, publishedUpstream } from "./published.ts";

export type Secrets = [id: string, secret: Uint8Array<ArrayBuffer>][];

export function load(store: Store, vault: Vault): { change: Change; secrets: Secrets; channels: Secrets } {
  const stored = store.do((tx) => ({
    generation: readMeta(tx).generation,
    upstreams: listUpstreams(tx),
    credentials: listCredentials(tx),
    keys: listKeys(tx),
    channels: listChannels(tx),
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
  const opened: Secrets = [];
  const open = (rows: (Sealed & { id: string })[]): Secrets =>
    rows.map((row) => {
      try {
        opened.push([row.id, vault.open(row.id, row)]);
      } catch (err) {
        throw new Error(`load secret ${row.id}: ${errorText(err)}`, { cause: err });
      }
      return opened.at(-1)!;
    });
  try {
    return { change, secrets: open(stored.credentials), channels: open(stored.channels) };
  } catch (err) {
    for (const [, secret] of opened) secret.fill(0);
    throw err;
  }
}
