import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { putIncident } from "../../testing/incidents.ts";
import { keyById } from "../store/keys.ts";
import { createKey, CreateKeyRequest, Key } from "./keys.ts";
import { disableKey, enableKey, revokeKey } from "./lifecycle.ts";
import { encode, Secret, type Infer } from "./schema.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const hour = 60 * 60 * 1000;

async function withKey(t: TestContext): Promise<Bench & { key: Infer<typeof Key> }> {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "", secret: new Secret("sk-a-real-secret-1234") } });
  const { key } = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", name: "app" });
  return { ...b, key };
}
const alone = { incident_id: 0 };
const sent = ({ published }: Bench) => published.at(-1)!.change.keys.map(({ id, status, expiresAt }) => ({ id, status, expiresAt }));

test("a key is disabled, enabled and revoked, each audited, dated and sent to the gateway thread", async (t) => {
  const b = await withKey(t);
  const { id, expires_at: expiresAt } = b.key;
  const steps = [
    ["key.disable", "disabled", () => disableKey(b.admin, owner, { id }, alone), { disabledAt: start + hour, revokedAt: 0 }],
    ["key.enable", "active", () => enableKey(b.admin, owner, { id }), { disabledAt: 0, revokedAt: 0 }],
    ["key.revoke", "revoked", () => revokeKey(b.admin, owner, { id }, alone), { disabledAt: 0, revokedAt: start + 3 * hour }],
  ] as const;
  let before = b.key;
  for (const [action, status, run, dates] of steps) {
    b.clock.now += hour;
    const after = await run();
    assert.deepEqual(after, { ...b.key, status });
    assert.deepEqual(sent(b), [{ id, status, expiresAt }]);
    const entry = b.audit().at(-1)!;
    assert.deepEqual([entry.actor, entry.action, entry.targetKind, entry.targetId, entry.incidentId], ["owner", action, "key", id, 0]);
    assert.deepEqual([entry.beforeJSON, entry.afterJSON], [encode(Key, before), encode(Key, after)]);
    const { disabledAt, revokedAt } = b.store.do((tx) => keyById(tx, id));
    assert.deepEqual({ disabledAt, revokedAt }, dates);
    before = after;
  }
  const again = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", name: "app" }); // its name is free
  assert.notEqual(again.key.id, id);
});

test("a command that changes nothing records and sends nothing, and a revoked key is over", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  const quiet = async (run: () => Promise<unknown>) => {
    const [audits, published] = [b.audit().length, b.published.length];
    const outcome = await run();
    assert.deepEqual([b.audit().length, b.published.length], [audits, published]);
    return outcome;
  };
  assert.deepEqual(await quiet(() => enableKey(b.admin, owner, { id })), b.key);
  await disableKey(b.admin, owner, { id }, alone);
  assert.deepEqual(await quiet(() => disableKey(b.admin, owner, { id }, alone)), { ...b.key, status: "disabled" });
  await revokeKey(b.admin, owner, { id }, alone);
  assert.deepEqual(await quiet(() => revokeKey(b.admin, owner, { id }, alone)), { ...b.key, status: "revoked" });
  const refused = (run: () => Promise<unknown>, code: string, message: string) => quiet(() => assert.rejects(run(), { code, message }));
  await refused(() => disableKey(b.admin, owner, { id }, alone), "conflict", `key ${id} is revoked, so it cannot be disabled`);
  await refused(() => enableKey(b.admin, owner, { id }), "conflict", `key ${id} is revoked, and a revoked key cannot be enabled: create a new key`);
  const [other, missing] = [{ id: "00000000" }, "key 00000000 does not exist"];
  await refused(() => disableKey(b.admin, owner, other, alone), "not_found", missing);
  await refused(() => enableKey(b.admin, owner, other), "not_found", missing);
  await refused(() => revokeKey(b.admin, owner, other, alone), "not_found", missing);
});

test("enabling an expired key does not extend it", async (t) => {
  const b = await withKey(t);
  await disableKey(b.admin, owner, { id: b.key.id }, alone);
  b.clock.now = b.key.expires_at + 1000;
  assert.deepEqual(await enableKey(b.admin, owner, { id: b.key.id }), { ...b.key, expired: true });
  assert.deepEqual(sent(b), [{ id: b.key.id, status: "active", expiresAt: b.key.expires_at }]);
});

test("a canary is only ever revoked", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  b.store.do((tx) => tx.run("make a canary", "UPDATE virtual_keys SET kind = 'canary', credential_id = NULL, expires_at = NULL"));
  const refused = { code: "conflict", message: /^key \w+ is a canary: manage it/ };
  await assert.rejects(disableKey(b.admin, owner, { id }, alone), refused);
  await assert.rejects(enableKey(b.admin, owner, { id }), refused);
  assert.equal((await revokeKey(b.admin, owner, { id }, alone)).status, "revoked");
});

test("for an incident, disabling leaves it open and revoking resolves it as confirmed", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  const incident_id = putIncident(b.store, id, start);
  await disableKey(b.admin, owner, { id }, { incident_id });
  assert.deepEqual([b.audit().at(-1)!.action, b.audit().at(-1)!.incidentId], ["key.disable", incident_id]);
  b.clock.now += hour;
  await revokeKey(b.admin, owner, { id }, { incident_id });
  const [revoked, resolved] = b.audit().slice(-2);
  assert.deepEqual([revoked.action, revoked.incidentId], ["key.revoke", incident_id]);
  assert.deepEqual([resolved.action, resolved.targetKind, resolved.targetId, resolved.incidentId], ["incident.resolve", "incident", String(incident_id), incident_id]);
  const shown = `{"id":${incident_id},"key_id":"${id}","key_name":"app","state":"STATE,"severity":"high","rules":["new_country"],"detection_count":2,"opened_at":"2026-11-24T09:30:00Z","last_fired_at":"2026-11-24T09:30:00Z"`;
  assert.equal(resolved.beforeJSON, `${shown.replace("STATE", `open","quiet":true`)}}`);
  assert.equal(resolved.afterJSON, `${shown.replace("STATE", `resolved"`)},"resolved_at":"2026-11-24T10:30:00Z","resolved_by":"owner","resolution":"confirmed"}`);
  await assert.rejects(revokeKey(b.admin, owner, { id }, { incident_id }), { code: "conflict", message: `incident ${incident_id} is already resolved (confirmed)` });
});

test("revoking a revoked key still resolves the incident it is done for", async (t) => {
  const b = await withKey(t);
  const { id } = b.key;
  await revokeKey(b.admin, owner, { id }, alone);
  await revokeKey(b.admin, owner, { id }, { incident_id: putIncident(b.store, id, start) });
  assert.deepEqual(b.audit().slice(-2).map(({ action }) => action), ["key.revoke", "incident.resolve"]);
});

test("an incident that is not the key's is refused before anything is done", async (t) => {
  const b = await withKey(t);
  const other = (await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai" })).key.id;
  const incident_id = putIncident(b.store, other, start);
  const { id } = b.key;
  await assert.rejects(disableKey(b.admin, owner, { id }, { incident_id }), { code: "conflict", message: `incident ${incident_id} is about key ${other}, not key ${id}` });
  await assert.rejects(disableKey(b.admin, owner, { id }, { incident_id: 99 }), { code: "not_found", message: "incident 99 does not exist" });
  assert.equal(b.store.do((tx) => keyById(tx, id)).status, "active");
});
