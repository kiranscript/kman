import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { putIncident } from "../../testing/incidents.ts";
import { Registry, type Change } from "../registry/registry.ts";
import { listKeySecrets } from "../store/keys.ts";
import { parse } from "../token/token.ts";
import { createKey, CreateKeyRequest, getKey, Key, listKeys, updateKey } from "./keys.ts";
import { disableKey, revokeKey } from "./lifecycle.ts";
import { load } from "./load.ts";
import { listKeyRotations, rotateKey } from "./rotation.ts";
import { encode, Secret, type Infer } from "./schema.ts";
import type { Caller, Options } from "./service.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const [minute, hour, day] = [60_000, 3_600_000, 86_400_000];
const kept = 30 * day;

async function withKey(t: TestContext, options?: Partial<Options>): Promise<Bench & { key: Infer<typeof Key>; secret: string }> {
  const b = await bench(t, options);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "", secret: new Secret("sk-a-real-secret-1234") } });
  const { key, secret } = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", name: "app" });
  return { ...b, key, secret };
}
const rotate = ({ admin }: Bench, id: string, graceMs = 0, caller: Caller = owner, incident_id = 0) => rotateKey(admin, caller, { id }, { grace_seconds: graceMs / 1000, incident_id });
const hashOf = (secret: string) => (parse(secret) as { hash: Buffer }).hash.toString("hex");
const hex = (hash: Uint8Array) => Buffer.from(hash).toString("hex");

// What the gateway thread was last sent of the key, with each secret by the name it has here.
function sent({ published }: Bench, secrets: Record<string, string>) {
  const names = new Map(Object.entries(secrets).map(([name, secret]) => [hashOf(secret), name]));
  const [key] = published.at(-1)!.change.keys;
  return {
    works: Object.fromEntries(key.secrets.map(({ hash, validUntil }) => [names.get(hex(hash)), validUntil])),
    retired: Object.fromEntries(key.retired.map(({ hash, ...times }) => [names.get(hex(hash)), times])),
  };
}
const states = ({ store }: Bench, secrets: Record<string, string>) =>
  Object.fromEntries(store.do((tx) => listKeySecrets(tx)).map(({ hash, state }) => [Object.keys(secrets).find((name) => hashOf(secrets[name]) === hex(hash)), state]));

test("rotating gives the same key a new secret, and with no grace ends the old one at once", async (t) => {
  const b = await withKey(t);
  b.clock.now += hour;
  const { key, secret, previous_valid_until, sdk_env } = await rotate(b, b.key.id);
  assert.deepEqual(key, b.key);
  assert.deepEqual([previous_valid_until, sdk_env], [undefined, "OPENAI_API_KEY"]);
  const token = parse(secret);
  assert.ok(token.kind === "virtual key" && token.id === b.key.id && secret !== b.secret);
  const at = start + hour;
  assert.deepEqual(sent(b, { old: b.secret, new: secret }), { works: { new: 0 }, retired: { old: { replacedAt: at, from: at, until: at + kept } } });
  assert.deepEqual(load(b.store, b.vault).change.keys, b.published.at(-1)!.change.keys);
});

test("during a grace both secrets work, and a second rotation ends the older one at once", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  const second = await rotate(b, id, day);
  assert.equal(second.previous_valid_until, start + day);
  const secrets = { first: b.secret, second: second.secret };
  assert.deepEqual(sent(b, secrets), { works: { first: start + day, second: 0 }, retired: { first: { replacedAt: start, from: start + day, until: start + day + kept } } });
  b.clock.now += hour;
  const third = await rotate(b, id, 2 * day);
  const at = start + hour;
  assert.deepEqual(sent(b, { ...secrets, third: third.secret }), {
    works: { second: at + 2 * day, third: 0 },
    retired: { first: { replacedAt: start, from: at, until: at + kept }, second: { replacedAt: at, from: at + 2 * day, until: at + 2 * day + kept } },
  });
  assert.deepEqual(states(b, { ...secrets, third: third.secret }), { first: "retired", second: "previous", third: "current" });
});

test("a grace that ended before the next rotation is not counted again from it", async (t) => {
  const b = await withKey(t);
  await rotate(b, b.key.id, hour);
  b.clock.now += day;
  await rotate(b, b.key.id);
  assert.deepEqual(sent(b, { first: b.secret }).retired["first"], { replacedAt: start, from: start + hour, until: start + hour + kept });
});

test("a rotation is audited with its grace, and no answer but its own holds a secret", async (t) => {
  const b = await withKey(t);
  const { secret } = await rotate(b, b.key.id, 3 * hour);
  const entry = b.audit().at(-1)!;
  assert.deepEqual([entry.actor, entry.action, entry.targetKind, entry.targetId, entry.incidentId], ["owner", "key.rotate", "key", b.key.id, 0]);
  assert.equal(entry.beforeJSON, encode(Key, b.key));
  assert.equal(entry.afterJSON, `{"key":${encode(Key, b.key)},"grace_seconds":10800,"previous_valid_until":"2026-11-24T12:30:00Z"}`);
  await rotate(b, b.key.id);
  assert.equal(b.audit().at(-1)!.afterJSON, `{"key":${encode(Key, b.key)},"grace_seconds":0}`);
  const said = JSON.stringify([b.audit(), await getKey(b.admin, owner, { id: b.key.id }), listKeyRotations(b.admin, owner, { id: b.key.id })]);
  for (const hidden of [b.secret, secret]) assert.ok(!said.includes(hidden) && !said.includes(hidden.split("_")[2]) && !said.includes(hashOf(hidden)));
});

test("a disabled key stays disabled, and what can't be rotated is refused", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  await disableKey(b.admin, owner, { id }, { incident_id: 0 });
  assert.equal((await rotate(b, id)).key.status, "disabled");
  assert.equal(b.published.at(-1)!.change.keys[0].status, "disabled");
  const [published, audits] = [b.published.length, b.audit().length];
  for (const ms of [-1000, kept + 1000]) {
    await assert.rejects(rotate(b, id, ms), { code: "invalid", message: `grace_seconds must be from 0 to 2592000 (30 days): got ${ms / 1000}` });
  }
  await assert.rejects(rotate(b, "00000000"), { code: "not_found", message: "key 00000000 does not exist" });
  await assert.rejects(rotate(b, id, 0, owner, 7), { code: "not_found", message: "incident 7 does not exist" });
  assert.deepEqual([b.published.length, b.audit().length], [published, audits]);
  b.store.do((tx) => tx.run("make a canary", "UPDATE virtual_keys SET kind = 'canary', credential_id = NULL, expires_at = NULL"));
  await assert.rejects(rotate(b, id), { code: "conflict", message: /is a canary: manage it/ });
  await revokeKey(b.admin, owner, { id }, { incident_id: 0 });
  await assert.rejects(rotate(b, id), { code: "conflict", message: `key ${id} is revoked, so it cannot be rotated: create a new key` });
});

test("a rotation for an incident resolves it as confirmed", async (t) => {
  const b = await withKey(t);
  const incident = putIncident(b.store, b.key.id, start);
  await rotate(b, b.key.id, 0, owner, incident);
  assert.deepEqual(b.audit().slice(-2).map(({ action, incidentId }) => [action, incidentId]), [["key.rotate", incident], ["incident.resolve", incident]]);
});

// The same randomness again gives the secret that the key has, which the store refuses after it has moved the old ones.
test("a rotation is answered with what the key has spent, which the audit log does not record", async (t) => {
  const spent = { period: "2026-11-24", cost_micro: 5n, estimated_micro: 0n, reserved_micro: 0n, requests: 1, unmetered_requests: 0, cap_micro: 0n, projected_micro: 0n };
  const spend = { today: spent, month: spent, warn_percents: [] };
  const b = await withKey(t, { spend: async (keys) => keys.map(() => spend) });
  assert.deepEqual((await rotate(b, b.key.id)).key.spend, spend);
  assert.ok(!b.audit().at(-1)!.afterJSON.includes("spend"));
});

test("a rotation that the store refuses halfway leaves the key exactly as it was", async (t) => {
  const b = await withKey(t, { random: (size) => new Uint8Array(size).fill(7) });
  const before = [states(b, { old: b.secret }), b.published.length, b.audit(), load(b.store, b.vault).change];
  await assert.rejects(rotate(b, b.key.id, hour), { code: "conflict" });
  assert.deepEqual([states(b, { old: b.secret }), b.published.length, b.audit(), load(b.store, b.vault).change], before);
  assert.deepEqual(before[0], { old: "current" });
});

test("a rotation that the gateway could not put into effect leaves the key exactly as it was, there as in the store", async (t) => {
  const gateway = new Registry();
  let broken = false;
  const check = (change: Change) => {
    new Registry().apply(change);
    if (broken) throw new Error("the gateway can't take this");
  };
  const b = await withKey(t, { check, publish: async ({ change }) => gateway.apply(change) });
  await rotate(b, b.key.id, hour);
  const now = () => [gateway.snapshot, listKeyRotations(b.admin, owner, { id: b.key.id }), b.audit(), load(b.store, b.vault).change];
  const before = now();
  broken = true;
  await assert.rejects(rotate(b, b.key.id), { message: "the gateway can't take this" });
  assert.deepEqual(now(), before);
  assert.equal(gateway.snapshot, before[0]);
  broken = false;
  await rotate(b, b.key.id);
  assert.notDeepEqual(gateway.snapshot, before[0]);
});

test("a grace ends on time with no one asking, and 30 days later its secret is forgotten", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const b = await withKey(t);
  // As both clocks go: in steps no longer than the timer that waits, so that each sees its time.
  const pass = (ms: number) => {
    for (; ms > 0; ms -= minute) {
      b.clock.now += minute;
      mock.timers.tick(minute);
    }
  };
  let changes = 0;
  b.store.watch(() => changes++);
  b.admin.settling.start();
  pass(2 * hour);
  assert.equal(changes, 0); // so no open page reads again for it
  const secrets = { old: b.secret, new: (await rotate(b, b.key.id, 10 * minute)).secret };
  pass(9 * minute);
  assert.deepEqual(states(b, secrets), { old: "previous", new: "current" });
  pass(minute);
  assert.deepEqual(states(b, secrets), { old: "retired", new: "current" });
  pass(kept - hour);
  assert.deepEqual(states(b, secrets), { old: "retired", new: "current" });
  pass(2 * hour);
  assert.deepEqual(states(b, secrets), { new: "current" });
  b.admin.settling.stop();
  await rotate(b, b.key.id, minute);
  pass(hour);
  assert.equal(Object.values(states(b, {})).length, 1); // both under the name undefined
  assert.deepEqual(b.store.do((tx) => listKeySecrets(tx)).map(({ state }) => state), ["current", "previous"]);
});

test("a key's rotations say who made each, and when each old secret stopped working", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  assert.deepEqual(listKeyRotations(b.admin, owner, { id }), { key_id: id, rotations: [], total: 0 });
  const other = (await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai" })).key.id;
  await rotate(b, other);
  b.clock.now = start + day;
  await rotate(b, id, 7 * day);
  b.clock.now = start + 2 * day;
  await rotate(b, id, hour, { actor: "deployer", clientIP: "" });
  b.clock.now = start + 3 * day;
  const incident_id = putIncident(b.store, id, start);
  await rotate(b, id, 7 * day, owner, incident_id);
  const at = (days: number, more = 0) => start + days * day + more;
  const want = [
    { at: at(3), actor: "owner", grace_seconds: 604800, incident_id, old_secret_until: at(10), old_secret_kept_until: at(40) },
    { at: at(2), actor: "deployer", grace_seconds: 3600, incident_id: 0, old_secret_until: at(2, hour), old_secret_kept_until: at(32, hour) },
    { at: at(1), actor: "owner", grace_seconds: 604800, incident_id: 0, old_secret_until: at(2), old_secret_kept_until: at(32) },
  ];
  assert.deepEqual(listKeyRotations(b.admin, owner, { id }), { key_id: id, rotations: want, total: 3 });
  b.clock.now = at(4);
  await revokeKey(b.admin, owner, { id }, { incident_id: 0 });
  assert.deepEqual(listKeyRotations(b.admin, owner, { id }).rotations[0], { ...want[0], old_secret_until: at(4) });
  assert.throws(() => listKeyRotations(b.admin, owner, { id: "nokey" }), { code: "not_found", message: "key nokey does not exist" });
});

test("only the newest 50 rotations are listed, and all are counted", async (t) => {
  const b = await withKey(t);
  for (let i = 0; i < 52; i++) {
    b.clock.now += 1000;
    await rotate(b, b.key.id);
  }
  const { rotations, total } = listKeyRotations(b.admin, owner, { id: b.key.id });
  assert.deepEqual([rotations.length, total, rotations[0].at, rotations[49].at], [50, 52, start + 52_000, start + 3000]);
});

test("regression F4: rotation keeps the key, its spend, its policy and its history", async (t) => {
  const spent = { period: "2026-11-24", cost_micro: 1234n, estimated_micro: 0n, reserved_micro: 0n, requests: 7, unmetered_requests: 0, cap_micro: 5_000_000n, projected_micro: 0n };
  const spend = { today: spent, month: spent, warn_percents: [] };
  const b = await withKey(t, { spend: async (keys) => keys.map(() => spend) });
  await updateKey(b.admin, owner, { id: b.key.id }, { policy: JSON.stringify({ daily_cap_micro: 5_000_000 }), note: "billing", if_revision: b.key.revision });
  b.clock.now += hour;
  const beforeAudit = b.audit();

  await rotate(b, b.key.id, 0);

  const got = await getKey(b.admin, owner, { id: b.key.id });
  assert.deepEqual(got.spend, { ...spend, month: { ...spent, projected_micro: 1234n }, warn_percents: [50, 80, 100] });
  assert.equal(got.id, b.key.id);
  assert.equal(got.created_at, b.key.created_at);
  assert.equal(got.note, "billing");
  assert.equal(got.policy, '{"daily_cap_micro":5000000}');
  const afterAudit = b.audit();
  assert.equal(afterAudit.length, beforeAudit.length + 1);
  assert.deepEqual([afterAudit.at(-1)!.action, afterAudit.at(-1)!.targetId], ["key.rotate", b.key.id]);
  for (const entry of beforeAudit) if (entry.targetKind === "key") assert.equal(entry.targetId, b.key.id);
  assert.equal((await listKeys(b.admin, owner, { name: "" })).keys.length, 1);
});
