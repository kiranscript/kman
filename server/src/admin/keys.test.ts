import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { addSpend } from "../store/spend.ts";
import { parse } from "../token/token.ts";
import { addCredential } from "./credentials.ts";
import { createKey, CreateKeyRequest, getKey, Key, KeyUpdate, listKeys, updateKey, type ReadSpend } from "./keys.ts";
import { load } from "./load.ts";
import { encode, Secret, type Infer } from "./schema.ts";
import type { Options } from "./service.ts";
import { updateSettings } from "./settings.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const day = 24 * 60 * 60;
const secret = new Secret("sk-a-real-secret-1234");

async function withUpstream(t: TestContext, options?: Partial<Options>): Promise<Bench> {
  const b = await bench(t, options);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "", secret } });
  return b;
}
const create = ({ admin }: Bench, change: Partial<Infer<typeof CreateKeyRequest>> = {}) => createKey(admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", ...change });
const update = ({ admin }: Bench, id: string, change: Partial<Infer<typeof KeyUpdate>>) => updateKey(admin, owner, { id }, { ...KeyUpdate.codec.zero(), ...change });
const all = async ({ admin }: Bench, name = "") => (await listKeys(admin, owner, { name })).keys;

test("a new key works for the default TTL with an empty policy, and its secret is shown once", async (t) => {
  const b = await withUpstream(t);
  const created = await create(b, { name: "app", note: "for the app", tags: ["team:ml"] });
  assert.deepEqual([created.proxy_url, created.sdk_env, created.sdk_base_path], ["http://127.0.0.1:8080", "OPENAI_API_KEY", "/v1"]);
  const { key } = created;
  assert.deepEqual(
    [key.name, key.kind, key.upstream, key.credential, key.status, key.expired, key.note, key.tags, key.policy, key.policy_version, key.expires_at],
    ["app", "standard", "openai", "openai", "active", false, "for the app", ["team:ml"], "{}", 1, start + 90 * day * 1000],
  );
  const token = parse(created.secret);
  assert.ok(token.kind === "virtual key" && token.id === key.id);
  const [published] = b.published.at(-1)!.change.keys;
  assert.deepEqual([published.id, published.secrets.map(({ hash }) => Buffer.from(hash))], [key.id, [Buffer.from(token.hash)]]);
  assert.ok(!("note" in published));
  assert.deepEqual(load(b.store, b.vault).change.keys, [published]);
  const read = JSON.stringify([await all(b), await getKey(b.admin, owner, { id: key.id }), b.audit()]);
  assert.ok(!read.includes(created.secret));
  assert.deepEqual([b.audit().at(-1)!.action, b.audit().at(-1)!.targetId, b.audit().at(-1)!.afterJSON], ["key.create", key.id, encode(Key, key)]);
});

test("a key lives at most the maximum key lifetime, from the settings", async (t) => {
  const b = await withUpstream(t);
  for (const [ttl_seconds, message] of [
    [0, `ttl_seconds must be above 0: every key expires, within the maximum key lifetime of ${365 * day} seconds`],
    [365 * day + 1, `a TTL of ${365 * day + 1} seconds is past the maximum key lifetime of ${365 * day} seconds`],
  ] as const) {
    await assert.rejects(create(b, { ttl_seconds }), { code: "invalid", message });
  }
  assert.equal((await create(b, { ttl_seconds: 1 })).key.expires_at, start + 1000);
  await updateSettings(b.admin, owner, { default_key_ttl_seconds: day, max_key_lifetime_seconds: 2 * day });
  assert.equal((await create(b)).key.expires_at, start + day * 1000);
  await assert.rejects(create(b, { ttl_seconds: 3 * day }), { code: "invalid" });
});

test("a key takes its upstream's only credential, or the one it names", async (t) => {
  const b = await withUpstream(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "anthropic" });
  await assert.rejects(create(b, { upstream: "anthropic" }), {
    code: "conflict",
    message: "upstream anthropic has no credential: add one in the dashboard Upstreams page or via POST /admin/v1/credentials",
  });
  await assert.rejects(create(b, { upstream: "anthropic", credential: "openai" }), { code: "invalid", message: "credential openai is not on upstream anthropic" });
  await addCredential(b.admin, owner, { name: "second", upstream: "openai", secret });
  await assert.rejects(create(b), { code: "invalid", message: "upstream openai has 2 credentials: name one of openai, second" });
  assert.equal((await create(b, { credential: "second" })).key.credential, "second");
  await assert.rejects(create(b, { credential: "third" }), { code: "not_found", message: "credential third does not exist" });
});

test("a bad key is refused and changes nothing", async (t) => {
  const b = await withUpstream(t);
  const cases: [Partial<Infer<typeof CreateKeyRequest>>, string, RegExp][] = [
    [{ upstream: "" }, "invalid", /^a key needs an upstream$/],
    [{ upstream: "nope" }, "not_found", /^upstream nope does not exist$/],
    [{ name: "App" }, "invalid", /^key name "App": use 1 to 63/],
    [{ note: "é".repeat(513) }, "invalid", /^the note is over 1024 bytes$/],
    [{ note: "a\tb" }, "invalid", /^the note holds a control character, such as a line break$/],
    [{ tags: Array.from({ length: 33 }, (_, i) => `t${i}`) }, "invalid", /^a key has at most 32 tags$/],
    [{ tags: ["A"] }, "invalid", /^tag "A": use 1 to 63/],
    [{ tags: ["a", "a"] }, "invalid", /^tag "a" is given twice$/],
    [{ policy: "null" }, "invalid", /^a policy is a JSON object$/],
    [{ policy: `{"nope":1}` }, "invalid", /^the policy: unknown field "nope"$/],
  ];
  for (const [change, code, message] of cases) await assert.rejects(create(b, change), { code, message });
  assert.deepEqual([await all(b), b.published.length], [[], 1]);
});

test("a policy is stored as policy writes it", async (t) => {
  const { key } = await create(await withUpstream(t), { policy: `{ "RPM_limit": 5, "allowed_cidrs": ["10.0.0.0/8"] }` });
  assert.equal(key.policy, `{"allowed_cidrs":["10.0.0.0/8"],"rpm_limit":5}`);
});

test("keys are listed oldest first, or by name, and canaries only by name", async (t) => {
  const b = await withUpstream(t);
  for (const name of ["b", "a", "trap"]) {
    await create(b, { name });
    b.clock.now += 1000;
  }
  b.store.do((tx) => tx.run("make a canary", "UPDATE virtual_keys SET kind = 'canary', credential_id = NULL, expires_at = NULL WHERE name = 'trap'"));
  const names = (keys: Infer<typeof Key>[]) => keys.map(({ name }) => name);
  assert.deepEqual([names(await all(b)), names(await all(b, "a")), names(await all(b, "nope"))], [["b", "a"], ["a"], []]);
  const [canary] = await all(b, "trap");
  assert.deepEqual([canary.kind, canary.expired, canary.upstream], ["canary", false, ""]);
  assert.match(encode(Key, canary), /"expires_at":"0001-01-01T00:00:00Z"/);
  await assert.rejects(update(b, canary.id, { note: "x" }), {
    code: "conflict",
    message: `key ${canary.id} is a canary: manage it in the dashboard Canary Keys page or via /admin/v1/canaries, and retire it via POST /admin/v1/keys/${canary.id}/revoke`,
  });
  await assert.rejects(getKey(b.admin, owner, { id: "00000000" }), { code: "not_found", message: "key 00000000 does not exist" });
});

test("a key that is read shows its expiry, last use and revision, and the audit log does not", async (t) => {
  const b = await withUpstream(t);
  const { id } = (await create(b, { ttl_seconds: 60 })).key;
  assert.equal((await getKey(b.admin, owner, { id })).last_seen, undefined);
  b.store.do((tx) => {
    const put = (kind: string, value: string, label: string | null, at: number) =>
      tx.run("put place", "INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)", id, kind, value, label, at, at);
    put("country", "DE", null, start + 1);
    put("country", "FR", null, start);
    put("asn", "64500", "Example", start + 1);
    put("client", "curl/8", null, start);
    put("client", "\u0001probe", null, start + 9);
  });
  b.clock.now += 60_000;
  const [key] = await all(b);
  assert.deepEqual([key.expired, key.last_seen, key.spend], [true, { at: start + 1, country: "DE", asn: "64500", as_org: "Example", client: "" }, undefined]);
  assert.deepEqual(await getKey(b.admin, owner, { id }), key);
  assert.equal(key.revision, crypto.hash("sha256", `1 ${start + 60_000}000000 {}`, "hex").slice(0, 16));
  assert.ok(!/revision|last_seen/.test(b.audit().at(-1)!.afterJSON));
});

// Stands for the meter: on 4 November, a key has spent $5 this month and is held to what its policy says.
const spent: ReadSpend = async (keys) =>
  keys.map(({ policy }) => {
    const none = { cost_micro: 0n, estimated_micro: 0n, reserved_micro: 0n, requests: 0, unmetered_requests: 0, cap_micro: 0n, projected_micro: 0n };
    const cap = policy.includes("5000000") ? 5_000_000n : 0n;
    return { today: { ...none, period: "2026-11-04", cost_micro: 1_500_000n, requests: 3, cap_micro: cap }, month: { ...none, period: "2026-11", cost_micro: 5_000_000n }, warn_percents: [] };
  });

test("keys that are read show what they have spent, beside their caps, and nothing records it", async (t) => {
  const b = await withUpstream(t, { spend: spent });
  const capped = (await create(b, { policy: '{"daily_cap_micro":5000000}' })).key;
  b.clock.now += 1000;
  const free = (await create(b)).key;
  assert.equal(capped.spend, undefined);
  const of = ({ spend }: Infer<typeof Key>) => [spend!.today.cost_micro, spend!.today.cap_micro, spend!.month.cost_micro, spend!.month.projected_micro, spend!.warn_percents];
  assert.deepEqual((await all(b)).map(of), [[1_500_000n, 5_000_000n, 5_000_000n, 0n, []], [1_500_000n, 0n, 5_000_000n, 0n, []]]);
  await update(b, free.id, { note: "x" });
  assert.ok(!/spend/.test(JSON.stringify(b.audit())));
});

test("a key read alone says where its month is heading, and what warns", async (t) => {
  const b = await withUpstream(t, { spend: spent });
  const [busy, idle] = [(await create(b)).key, (await create(b, { policy: '{"soft_budget_percents":[25,90]}' })).key];
  // $1 on each of the 7 days before today count, and an older day and today do not.
  const days = ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"];
  const rows = [...days.map((day) => ({ day, costMicro: 1_000_000n })), { day: "2026-10-27", costMicro: 100_000_000n }, { day: "2026-11-04", costMicro: 100_000_000n }];
  b.store.do((tx) => addSpend(tx, rows.map((row) => ({ ...row, keyId: busy.id, estimatedMicro: 0n, requests: 1, unmetered: 0 }))));
  const read = async (id: string) => (await getKey(b.admin, owner, { id })).spend!;
  const [first, second] = [await read(busy.id), await read(idle.id)];
  assert.deepEqual([first.month.projected_micro, first.today.projected_micro, first.warn_percents], [31_000_000n, 0n, [50, 80, 100]]); // 26 days are left
  assert.deepEqual([second.month.projected_micro, second.warn_percents], [5_000_000n, [25, 90]]);
  b.store.do((tx) => tx.run("make a canary", "UPDATE virtual_keys SET kind = 'canary', credential_id = NULL, expires_at = NULL WHERE key_id = ?", idle.id));
  const canary = await read(idle.id);
  assert.deepEqual([canary.today.cost_micro, canary.month.projected_micro, canary.warn_percents], [1_500_000n, 0n, []]);
});

test("an update changes what it is given, and records nothing when that is nothing", async (t) => {
  const b = await withUpstream(t);
  const { key } = await create(b, { name: "app", note: "n", tags: ["a"] });
  const changed = await update(b, key.id, { note: "", tags: ["b", "c"], policy: `{"rpm_limit":5}` });
  assert.deepEqual([changed.name, changed.note, changed.tags, changed.policy, changed.expires_at], ["app", "", ["b", "c"], `{"rpm_limit":5}`, key.expires_at]);
  const entry = b.audit().at(-1)!;
  assert.deepEqual([entry.action, entry.beforeJSON], ["key.update", encode(Key, key)]);
  assert.equal(b.published.at(-1)!.change.keys[0].policy, `{"rpm_limit":5}`);
  assert.deepEqual(await update(b, key.id, { note: "", policy: `{"rpm_limit":5}` }), changed);
  assert.equal(b.audit().at(-1)!.id, entry.id);
  assert.equal((await update(b, key.id, { name: "" })).name, "");
  await assert.rejects(update(b, key.id, {}), { code: "invalid", message: "the update changes nothing" });
  await assert.rejects(update(b, key.id, { if_revision: "x" }), { code: "invalid", message: "the update changes nothing" });
  await assert.rejects(update(b, "00000000", { note: "" }), { code: "not_found", message: "key 00000000 does not exist" });
  b.store.do((tx) => tx.run("revoke", "UPDATE virtual_keys SET status = 'revoked', revoked_at = 1"));
  await assert.rejects(update(b, key.id, { note: "x" }), { code: "conflict", message: `key ${key.id} is revoked` });
});

test("an update at an old revision is refused, which a change of policy or expiry makes and nothing else", async (t) => {
  const b = await withUpstream(t);
  const { id } = (await create(b)).key;
  const { revision } = await getKey(b.admin, owner, { id });
  assert.equal((await update(b, id, { note: "x", tags: ["a"], name: "app" })).revision, revision);
  const next = await update(b, id, { policy: `{"rpm_limit":5}`, if_revision: revision });
  assert.notEqual(next.revision, revision);
  await assert.rejects(update(b, id, { note: "y", if_revision: revision }), {
    code: "conflict",
    message:
      `nothing was changed: the policy or expiry of key ${id} changed since the revision given. ` +
      `Read the key again in the dashboard or via GET /admin/v1/keys/${id}, and make the update from what it holds now`,
  });
  assert.equal((await getKey(b.admin, owner, { id })).note, "x");
  assert.notEqual((await update(b, id, { ttl_seconds: 60 })).revision, next.revision);
});

test("a key can't be extended past its creation plus the maximum lifetime, only shortened", async (t) => {
  const b = await withUpstream(t);
  const { id } = (await create(b, { ttl_seconds: 300 * day })).key;
  b.clock.now += 100 * day * 1000;
  const refused = { code: "invalid", message: "the key may not outlive 2027-11-24, its creation plus the maximum key lifetime; to go past that, create a new key" };
  assert.equal((await update(b, id, { ttl_seconds: 265 * day })).expires_at, start + 365 * day * 1000);
  await assert.rejects(update(b, id, { ttl_seconds: 265 * day + 1 }), refused);
  await assert.rejects(update(b, id, { ttl_seconds: 0 }), { code: "invalid", message: /^ttl_seconds must be above 0/ });
  await updateSettings(b.admin, owner, { max_key_lifetime_seconds: 90 * day });
  await assert.rejects(update(b, id, { ttl_seconds: 265 * day }), { code: "invalid" }); // the same expiry is no shorter
  assert.equal((await update(b, id, { ttl_seconds: 10 * day })).expires_at, start + 110 * day * 1000);
});
