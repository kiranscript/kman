import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { putIncident } from "../../testing/incidents.ts";
import { parse } from "../token/token.ts";
import { compromiseCredential } from "./compromise.ts";
import { addCredential } from "./credentials.ts";
import { createKey, CreateKeyRequest, type CreatedKey } from "./keys.ts";
import { disableKey, revokeKey } from "./lifecycle.ts";
import { load } from "./load.ts";
import { Secret, type Infer } from "./schema.ts";
import type { Options } from "./service.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

type Created = Infer<typeof CreatedKey>;
const [leaked, replacement] = ["sk-a-leaked-secret-1234", "sk-live-replacement-0123456789abcdefQRST"];
const none = { incident_id: 0 };

// Two credentials: main with the keys app, other, paused (disabled) and gone (revoked), and spare with the key safe.
async function install(t: TestContext, options?: Partial<Options>): Promise<Bench & { keys: Record<string, Created>; main: string }> {
  const b = await bench(t, options);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "main", secret: new Secret(leaked) } });
  await addCredential(b.admin, owner, { name: "spare", upstream: "openai", secret: new Secret(leaked) });
  const keys: Record<string, Created> = {};
  for (const [name, credential] of [["app", "main"], ["other", "main"], ["paused", "main"], ["gone", "main"], ["safe", "spare"]]) {
    b.clock.now += 60_000;
    keys[name] = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", credential, name });
  }
  await disableKey(b.admin, owner, { id: keys["paused"].key.id }, none);
  await revokeKey(b.admin, owner, { id: keys["gone"].key.id }, none);
  return { ...b, keys, main: keys["app"].key.credential_id };
}
const compromise = ({ admin }: Bench, secret = replacement, ref = "main", incident_id = 0) => compromiseCredential(admin, owner, { ref }, { secret: new Secret(secret), incident_id });
const hashOf = (secret: string) => (parse(secret) as { hash: Buffer }).hash.toString("hex");

// The hashes that work for each key by what is stored, and each credential's secret.
function held(b: Bench) {
  const { change, secrets } = load(b.store, b.vault);
  return {
    works: Object.fromEntries(change.keys.map((key) => [key.name || "gone", key.secrets.map(({ hash }) => Buffer.from(hash).toString("hex"))])),
    credentials: Object.fromEntries(secrets.map(([id, secret]) => [change.credentials.find((c) => c.id === id)!.name, Buffer.from(secret).toString()])),
  };
}

test("a compromised credential is replaced, and each key on it that is not revoked gets a new secret at once", async (t) => {
  const b = await install(t);
  b.clock.now += 3_600_000;
  const { credential, rotated_keys } = await compromise(b);
  assert.deepEqual([credential.id, credential.last4, credential.rotated_at], [b.main, "QRST", b.clock.now]);
  assert.deepEqual(
    rotated_keys.map(({ key, previous_valid_until, sdk_env }) => [key.name, key.status, previous_valid_until, sdk_env]),
    [["app", "active", undefined, "OPENAI_API_KEY"], ["other", "active", undefined, "OPENAI_API_KEY"], ["paused", "disabled", undefined, "OPENAI_API_KEY"]],
  );
  const now = held(b);
  for (const { key, secret } of rotated_keys) assert.deepEqual(now.works[key.name], [hashOf(secret)]);
  for (const name of ["safe", "gone"]) assert.deepEqual(now.works[name], [hashOf(b.keys[name].secret)]);
  assert.deepEqual(now.credentials, { main: replacement, spare: leaked });

  // All of it is one change for the gateway thread.
  const { change, secrets } = b.published.at(-1)!;
  assert.deepEqual([change.credentials.map(({ id }) => id), change.keys.map(({ name }) => name)], [[b.main], ["app", "other", "paused"]]);
  assert.deepEqual(secrets.map(([id, secret]) => [id, Buffer.from(secret).toString()]), [[b.main, replacement]]);
});

test("each part of a compromise has its audit entry, and none holds a secret", async (t) => {
  const b = await install(t);
  const { rotated_keys } = await compromise(b);
  const entries = b.audit().slice(-4);
  const id = (name: string) => b.keys[name].key.id;
  assert.deepEqual(
    entries.map(({ action, targetKind, targetId }) => [action, targetKind, targetId]),
    [["credential.compromise", "credential", b.main], ["key.rotate", "key", id("app")], ["key.rotate", "key", id("other")], ["key.rotate", "key", id("paused")]],
  );
  const log = JSON.stringify(entries);
  for (const hidden of [leaked, replacement, ...rotated_keys.map(({ secret }) => secret.split("_")[2])]) assert.ok(!log.includes(hidden));
});

test("a compromise that fails halfway changes nothing, and wipes the secret it was given", async (t) => {
  let left = Infinity;
  const b = await install(t, {
    random: (size) => {
      if (left-- <= 0) throw new Error("no more randomness");
      return crypto.getRandomValues(new Uint8Array(size));
    },
  });
  const before = [held(b), b.audit(), b.published.length];
  const opened: Uint8Array[] = [];
  const open = b.vault.open.bind(b.vault);
  const opens = t.mock.method(b.vault, "open", (...args: Parameters<typeof open>) => {
    const secret = open(...args);
    opened.push(secret);
    return secret;
  });
  left = 1; // enough for the first key
  await assert.rejects(compromise(b), /no more randomness/);
  opens.mock.restore();
  assert.deepEqual([held(b), b.audit(), b.published.length], before);
  assert.deepEqual(opened.map((secret) => secret.some((byte) => byte !== 0)), [false]);
});

test("a credential with no key is only replaced, and a bad secret or name is refused", async (t) => {
  const b = await install(t);
  const before = [held(b), b.audit().length];
  await assert.rejects(compromise(b, ""), { code: "invalid", message: "no secret given" });
  await assert.rejects(compromise(b, "two\nlines"), { code: "invalid" });
  await assert.rejects(compromise(b, replacement, "nope"), { code: "not_found", message: "credential nope does not exist" });
  assert.deepEqual([held(b), b.audit().length], before);
  await revokeKey(b.admin, owner, { id: b.keys["safe"].key.id }, none);
  const { credential, rotated_keys } = await compromise(b, replacement, "spare");
  assert.deepEqual([credential.name, rotated_keys], ["spare", []]);
  assert.equal(held(b).credentials["spare"], replacement);
});

test("a compromise done for an incident resolves it, and marks the entry of its key", async (t) => {
  const b = await install(t);
  const [other, safe] = [b.keys["other"].key.id, b.keys["safe"].key.id];
  const elsewhere = putIncident(b.store, safe, start);
  await assert.rejects(compromise(b, replacement, "main", elsewhere), { code: "conflict", message: `incident ${elsewhere} is about key ${safe}, which is not on this credential` });
  const incident = putIncident(b.store, other, start);
  await compromise(b, replacement, "main", incident);
  assert.deepEqual(
    b.audit().slice(-5).map(({ action, incidentId }) => [action, incidentId]),
    [["credential.compromise", incident], ["key.rotate", 0], ["key.rotate", incident], ["key.rotate", 0], ["incident.resolve", incident]],
  );
});
