import { compile, type Compiled } from "../policy/evaluate.ts";
import { Paths } from "../policy/paths.ts";

// What the request path reads: the upstreams, credentials and keys as of one committed change. The control thread sends
// each change, and the gateway thread puts a new snapshot in place of the old one, which readers see whole or not at all.

export type Upstream = {
  id: string;
  name: string;
  preset: string; // empty for a custom upstream
  presetVersion: number;
  profile: string;
  host: string;
  port: number;
  tls: boolean;
  serverName: string; // the TLS server name, when it is not host
  paths: string[];
  injectUsage: boolean;
  auth: { style: string; header: string; basicUsername: string }; // how a credential is presented
  sdkEnv: string;
  sdkBasePath: string;
  priceMultiplierPPM: number;
  generation: number;
};

// Its secret is not here: the vault holds it, under id.
export type Credential = { id: string; upstreamId: string; name: string; generation: number };

export type Key = {
  id: string;
  name: string;
  credentialId: string; // empty for a canary
  status: "active" | "disabled" | "revoked";
  secrets: { hash: Uint8Array; validUntil: number }[]; // those that can authenticate; 0 for no limit
  // Those a rotation replaced. None authenticates: the use of one can be told from any other bad secret, from when it
  // stopped working until kman forgets it.
  retired: { hash: Uint8Array; replacedAt: number; from: number; until: number }[];
  expiresAt: number; // 0 for never
  policy: string; // JSON, as stored
  policyVersion: number;
  generation: number;
};

// What one committed transaction changed. A row replaces the one with its id.
export type Change = {
  generation: number;
  reset: boolean; // the change is all there is, as after a restore, when generation may go back
  upstreams: Upstream[];
  credentials: Credential[];
  keys: Key[];
  deletedUpstreams: string[];
  deletedCredentials: string[];
  deletedKeys: string[];
};

// Rows as the snapshot has them, with what the request path would otherwise work out for each request. A policy that can't
// be read compiles to one that allows nothing, and a path list that can't be to none, which does the same.
export type LiveKey = Key & { readonly compiled: Compiled };
export type LiveUpstream = Upstream & { readonly rules: Paths | undefined };

// What is needed to serve a key. A canary has no credential and no upstream.
export type Route = { key: LiveKey; credential?: Credential; upstream?: LiveUpstream };

export type Snapshot = {
  readonly generation: number;
  readonly upstreams: ReadonlyMap<string, LiveUpstream>;
  readonly credentials: ReadonlyMap<string, Credential>;
  readonly keys: ReadonlyMap<string, LiveKey>;
};

export class Registry {
  #snapshot: Snapshot = { generation: 0, upstreams: new Map(), credentials: new Map(), keys: new Map() };

  // The current snapshot, for a reader that needs several lookups to agree. It never changes.
  get snapshot(): Snapshot {
    return this.#snapshot;
  }

  lookup(keyId: string): Route | undefined {
    const { keys, credentials, upstreams } = this.#snapshot;
    const key = keys.get(keyId);
    if (!key) return undefined;
    const credential = credentials.get(key.credentialId);
    return { key, credential, upstream: credential && upstreams.get(credential.upstreamId) };
  }

  // A change no newer than the snapshot is ignored, so that a late one can't undo a later one.
  apply(change: Change): void {
    const { generation, upstreams, credentials, keys } = this.#snapshot;
    if (!change.reset && change.generation <= generation) return;
    const base = <T>(rows: ReadonlyMap<string, T>) => (change.reset ? new Map<string, T>() : rows);
    this.#snapshot = {
      generation: change.generation,
      upstreams: merged(base(upstreams), change.upstreams.map(liveUpstream), change.deletedUpstreams),
      credentials: merged(base(credentials), change.credentials, change.deletedCredentials),
      keys: merged(base(keys), change.keys.map(liveKey), change.deletedKeys),
    };
  }
}

const liveKey = (key: Key): LiveKey => ({ ...key, compiled: compile(key.policyVersion, key.policy) });

function liveUpstream(upstream: Upstream): LiveUpstream {
  let rules: Paths | undefined;
  try {
    rules = new Paths(upstream.paths);
  } catch {}
  return { ...upstream, rules };
}

function merged<T extends { id: string }>(rows: ReadonlyMap<string, T>, changed: T[], deleted: string[]): ReadonlyMap<string, T> {
  if (changed.length === 0 && deleted.length === 0) return rows;
  const next = new Map(rows);
  for (const row of changed) next.set(row.id, row);
  for (const id of deleted) next.delete(id);
  return next;
}
