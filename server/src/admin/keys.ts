import crypto from "node:crypto";
import { listCredentials, type Credential } from "../store/credentials.ts";
import * as rows from "../store/keys.ts";
import { lastSightings, type Sighting } from "../store/places.ts";
import { projectedMonth, projectionFrom, spendSince } from "../store/spend.ts";
import type { Tx } from "../store/tx.ts";
import { listUpstreams, type Upstream } from "../store/upstreams.ts";
import { quote } from "../token/text.ts";
import { mint, newKeyId } from "../token/token.ts";
import { checked, checkName, conflict, found, hasControl, invalid, stored } from "./errors.ts";
import { publishedKeyNow } from "./published.ts";
import { credentialByRef, upstreamByRef } from "./refs.ts";
import { array, encode, string, type Infer } from "./schema.ts";
import { CreatedKey, CreateKeyRequest, Key, KeyLastSeen, KeyList, KeyQuery, KeySpend, KeyUpdate, SpendPeriod } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings, maxLifetime } from "./settings.ts";

export { CreatedKey, CreateKeyRequest, Key, KeyLastSeen, KeyList, KeyQuery, KeySpend, KeyUpdate, SpendPeriod };
type Shown = Infer<typeof Key>;
export type KeyRef = { id: string };

const maxNote = 1024; // bytes
const maxTags = 32;

export function checkNote(note: string): void {
  if (Buffer.byteLength(note) > maxNote) throw invalid(`the note is over ${maxNote} bytes`);
  if (hasControl(note)) throw invalid("the note holds a control character, such as a line break");
}

export function checkTags(tags: string[]): void {
  if (tags.length > maxTags) throw invalid(`a key has at most ${maxTags} tags`);
  for (const [i, tag] of tags.entries()) {
    if (!/^[a-z0-9][a-z0-9._:-]{0,62}$/.test(tag)) throw invalid(`tag ${quote(tag)}: use 1 to 63 of a-z, 0-9, '.', '_', ':' and '-', starting with a letter or digit`);
    if (tags.indexOf(tag) < i) throw invalid(`tag ${quote(tag)} is given twice`);
  }
}

// There is no value for a key that never expires.
function checkTTL(ttl: number, max: number): void {
  if (ttl <= 0) throw invalid(`ttl_seconds must be above 0: every key expires, within the maximum key lifetime of ${max} seconds`);
  if (ttl > max) throw invalid(`a TTL of ${ttl} seconds is past the maximum key lifetime of ${max} seconds`);
}

// Mints a virtual key on an upstream. Its secret is returned once, here: only its hash is stored.
export async function createKey(admin: Admin, caller: Caller, request: Infer<typeof CreateKeyRequest>): Promise<Infer<typeof CreatedKey>> {
  const { random, settingDefaults, normalizePolicy, proxyURL } = admin.options;
  if (request.upstream === "") throw invalid("a key needs an upstream");
  if (request.name !== "") checkName("key", request.name);
  checkNote(request.note);
  checkTags(request.tags);
  const { version, policy } = checked(() => normalizePolicy(request.policy || "{}"));
  const id = newKeyId(random);
  const minted = mint("virtual key", id, random);
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const settings = loadSettings(tx, settingDefaults);
    const ttl = request.ttl_seconds ?? settings.default_key_ttl_seconds;
    checkTTL(ttl, settings.max_key_lifetime_seconds);
    const upstream = upstreamByRef(tx, request.upstream);
    const credential = keyCredential(tx, upstream, request.credential);
    const row = stored(`key ${request.name || id}`, () =>
      rows.createKey(
        tx,
        {
          id, name: request.name, credentialId: credential.id, kind: "standard", note: request.note, tagsJSON: encode(array(string), request.tags),
          policyJSON: policy, policyVersion: version, expiresAt: now + ttl * 1000, createdAt: now,
        },
        minted.hash,
      ),
    );
    effects.change.keys.push(publishedKeyNow(tx, row));
    const key = shownKey(row, now, liveNames(tx));
    audit({ action: "key.create", kind: "key", id, after: encode(Key, key) });
    return { proxy_url: proxyURL(), key, secret: minted.reveal(), sdk_env: upstream.sdkEnv, sdk_base_path: upstream.sdkBasePath };
  });
}

// The credential that a new key uses: the one it names, or else the upstream's only one.
function keyCredential(tx: Tx, upstream: Upstream, ref: string): Credential {
  if (ref !== "") {
    const credential = credentialByRef(tx, ref);
    if (credential.upstreamId !== upstream.id) throw invalid(`credential ${credential.name} is not on upstream ${upstream.name}`);
    return credential;
  }
  const own = listCredentials(tx).filter(({ upstreamId }) => upstreamId === upstream.id);
  if (own.length === 0) throw conflict(`upstream ${upstream.name} has no credential: add one in the dashboard Upstreams page or via POST /admin/v1/credentials`);
  if (own.length > 1) throw invalid(`upstream ${upstream.name} has ${own.length} credentials: name one of ${own.map(({ name }) => name).join(", ")}`);
  return own[0];
}

// Every key but the canaries, oldest first, or the one not revoked with a name, a canary included.
export async function listKeys(admin: Admin, caller: Caller, { name }: Infer<typeof KeyQuery>): Promise<Infer<typeof KeyList>> {
  const keys = admin.read(caller, (tx) => {
    const named = name === "" ? undefined : found(() => rows.keyByName(tx, name));
    const listed = name === "" ? rows.listKeys(tx).filter(({ kind }) => kind !== "canary") : named ? [named] : [];
    const [names, seen] = [liveNames(tx), lastSightings(tx)];
    return listed.map((row) => asRead(admin, row, names, seen));
  });
  return { keys: await withSpend(admin, keys) };
}

export async function getKey(admin: Admin, caller: Caller, { id }: KeyRef): Promise<Shown> {
  const read = admin.read(caller, (tx) => {
    const row = stored(`key ${id}`, () => rows.keyById(tx, id));
    return asRead(admin, row, liveNames(tx), lastSightings(tx, id));
  });
  const [key] = await withSpend(admin, [read]);
  return key.spend && key.kind !== "canary" ? { ...key, spend: forecast(admin, caller, key, key.spend) } : key;
}

// A key with what the audit log does not record, but for what it has spent: where it was last seen, and its revision.
function asRead({ options: { now } }: Admin, row: rows.VirtualKey, names: Names, seen: Map<string, Sighting>): Shown {
  const last = seen.get(row.id);
  return {
    ...shownKey(row, now(), names),
    last_seen: last && { at: last.at, country: last.country, asn: last.asn, as_org: last.asOrg, client: last.client },
    revision: revision(row),
  };
}

// What keys with these policies have spent and may spend, in the order given.
export type ReadSpend = (keys: { id: string; policy: string }[]) => Promise<Infer<typeof KeySpend>[]>;

// The keys with what they have spent as of now. It is for what the API shows, and not for what it records.
export async function withSpend({ options: { spend } }: Admin, keys: Shown[]): Promise<Shown[]> {
  if (!spend || keys.length === 0) return keys;
  const spent = await spend(keys);
  return keys.map((key, i) => ({ ...key, spend: spent[i] }));
}

// Adds what a read of one key says of its spend: where its month is heading, and the percentages that warn.
function forecast(admin: Admin, caller: Caller, { id, policy }: Shown, { today, month }: Infer<typeof KeySpend>): Infer<typeof KeySpend> {
  const { soft_budget_percents: own = [] } = JSON.parse(policy) as { soft_budget_percents?: number[] };
  const projection = projectionFrom(today.period);
  return admin.read(caller, (tx) => {
    const byDay = new Map(spendSince(tx, projection.recentDays[0], id).map(({ day, costMicro }) => [day, costMicro]));
    const { projected } = projectedMonth(projection, month.cost_micro, byDay);
    return { today, month: { ...month, projected_micro: projected }, warn_percents: own.length > 0 ? own : loadSettings(tx, admin.options.settingDefaults).soft_budget_defaults };
  });
}

// Stands for what an update's policy and ttl_seconds replace: the policy, in the version it is stored in, and the expiry.
const revision = ({ policyVersion, expiresAt, policyJSON }: rows.VirtualKey): string =>
  crypto.hash("sha256", `${policyVersion} ${BigInt(expiresAt) * 1_000_000n} ${policyJSON}`, "hex").slice(0, 16);

// Changes what it is given. An update that changes nothing records nothing.
export async function updateKey(admin: Admin, caller: Caller, { id }: KeyRef, update: Infer<typeof KeyUpdate>): Promise<Shown> {
  const { name, note, tags, ttl_seconds: ttl, policy, if_revision: ifRevision } = update;
  if (name === undefined && note === undefined && tags === undefined && ttl === undefined && policy === "") throw invalid("the update changes nothing");
  if (name) checkName("key", name);
  if (note !== undefined) checkNote(note);
  if (tags !== undefined) checkTags(tags);
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const before = stored(`key ${id}`, () => rows.keyById(tx, id));
    if (before.status === "revoked") throw conflict(`key ${id} is revoked`);
    refuseCanary(before);
    if (ifRevision !== "" && ifRevision !== revision(before)) {
      throw conflict(
        `nothing was changed: the policy or expiry of key ${id} changed since the revision given. ` +
          `Read the key again in the dashboard or via GET /admin/v1/keys/${id}, and make the update from what it holds now`,
      );
    }
    const wanted: rows.VirtualKey = { ...before, name: name ?? before.name, note: note ?? before.note, tagsJSON: tags ? encode(array(string), tags) : before.tagsJSON };
    if (policy !== "") {
      const normalized = checked(() => admin.options.normalizePolicy(policy));
      [wanted.policyVersion, wanted.policyJSON] = [normalized.version, normalized.policy];
    }
    if (ttl !== undefined) wanted.expiresAt = newExpiry(before, ttl, now, loadSettings(tx, admin.options.settingDefaults).max_key_lifetime_seconds);
    const names = liveNames(tx);
    const prior = shownKey(before, now, names);
    if ((Object.keys(before) as (keyof rows.VirtualKey)[]).every((column) => before[column] === wanted[column])) return { ...prior, revision: revision(before) };
    const row = stored(`key ${wanted.name}`, () => rows.updateKey(tx, wanted));
    effects.change.keys.push(publishedKeyNow(tx, row));
    const key = shownKey(row, now, names);
    audit({ action: "key.update", kind: "key", id, before: encode(Key, prior), after: encode(Key, key) });
    return { ...key, revision: revision(row) };
  });
}

// When a key would expire, ttl seconds from now. The maximum lifetime counts from the key's creation, so that updates can't
// keep a key alive past it. A key already past a maximum that was lowered since may still be brought closer to it.
function newExpiry(key: rows.VirtualKey, ttl: number, now: number, max: number): number {
  if (ttl <= 0 || ttl > maxLifetime) checkTTL(ttl, Math.min(max, maxLifetime));
  const [expires, limit] = [now + ttl * 1000, key.createdAt + max * 1000];
  if (expires > limit && expires >= key.expiresAt) {
    const date = new Date(limit).toISOString().slice(0, 10);
    throw invalid(`the key may not outlive ${date}, its creation plus the maximum key lifetime; to go past that, create a new key`);
  }
  return expires;
}

// The key commands would disarm a canary, or make it show what it is, so it has commands of its own. Revoking is the one
// they share, and it retires a canary.
export function refuseCanary({ id, kind }: rows.VirtualKey): void {
  if (kind !== "canary") return;
  throw conflict(
    `key ${id} is a canary: manage it in the dashboard Canary Keys page or via /admin/v1/canaries, and retire it via POST /admin/v1/keys/${id}/revoke`,
  );
}

type Names = Map<string, { upstreamId: string; upstream: string; credential: string }>;

// What a key shows of each live credential, by the credential's id.
export function liveNames(tx: Tx): Names {
  const upstreams = new Map(listUpstreams(tx).map(({ id, name }) => [id, name]));
  const names: Names = new Map();
  for (const { id, name, upstreamId } of listCredentials(tx)) {
    const upstream = upstreams.get(upstreamId);
    if (upstream !== undefined) names.set(id, { upstreamId, upstream, credential: name });
  }
  return names;
}

// A key at a time, as the audit log records it.
export function shownKey(row: rows.VirtualKey, now: number, names: Names): Shown {
  const { upstreamId = "", upstream = "", credential = "" } = names.get(row.credentialId) ?? {};
  let tags: string[];
  try {
    tags = (JSON.parse(row.tagsJSON) as string[] | null) ?? [];
  } catch (err) {
    throw new Error(`admin: key ${row.id}: tags: ${(err as Error).message}`, { cause: err });
  }
  return {
    id: row.id, name: row.name, kind: row.kind, upstream_id: upstreamId, upstream, credential_id: row.credentialId, credential, status: row.status,
    expired: row.expiresAt !== 0 && now >= row.expiresAt, // only a canary has none
    note: row.note, tags, policy: row.policyJSON, policy_version: row.policyVersion, expires_at: row.expiresAt, created_at: row.createdAt, revision: "",
  };
}
