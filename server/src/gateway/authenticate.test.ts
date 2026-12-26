import assert from "node:assert/strict";
import { test } from "node:test";
import type { Key } from "../registry/registry.ts";
import { mint, newKeyId } from "../token/token.ts";
import { aKey, bearer, behind, credential, Mock, Proxy, t0, wantRefusal, type Answer } from "../../testing/gateway.ts";

const base64 = (pair: string) => `Basic ${Buffer.from(pair).toString("base64")}`;
const mistyped = (secret: string) => secret.slice(0, -1) + (secret.endsWith("0") ? "1" : "0");
const message = (answer: Answer) => (JSON.parse(answer.body) as { error: { message: string } }).error.message;

test("a bad checksum is refused without touching the registry", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  wantRefusal(await proxy.send({ headers: bearer(mistyped(secret)) }), 401, "invalid_key");
  assert.deepEqual([proxy.lookups, mock.got.length], [0, 0]);
});

// The answer never says whether a key id exists or a secret was rotated out.
test("only a request without a kman key is told more than that the key is not valid", async (t) => {
  const { proxy, mock, secret, key } = await behind(t);
  const usual = "This is not a valid kman virtual key.";
  const noKey = "No key was sent. Create a virtual key in the dashboard or via /admin/v1/keys and send its kmn_ secret as a Bearer token.";
  const notOurs = "This is not a kman key. kman takes a kmn_ virtual key created in the dashboard or via /admin/v1/keys, not the upstream credential.";
  const provider = "sk-not-a-kman-key";
  const cases: [what: string, headers: Record<string, string>, says: string][] = [
    ["no key at all", {}, noKey],
    ["an empty bearer", { Authorization: "Bearer " }, noKey],
    ["a provider key as a bearer", bearer(provider), notOurs],
    ["a provider key in x-api-key", { "X-Api-Key": provider }, notOurs],
    ["a provider key in api-key", { "Api-Key": provider }, notOurs],
    ["a provider key in Postmark's", { "X-Postmark-Server-Token": provider }, notOurs],
    ["a provider key as a Basic user", { Authorization: base64(`${provider}:`) }, notOurs],
    ["a Basic value that is not base64", { Authorization: "Basic !!!" }, notOurs],
    ["an admin token", bearer(mint("admin token", "").reveal()), notOurs],
    ["an unknown key id", bearer(mint("virtual key", newKeyId()).reveal()), usual],
    ["the right id, wrong secret", bearer(mint("virtual key", key.id).reveal()), usual],
    ["a mistyped key", bearer(mistyped(secret)), usual],
    ["a key cut short", bearer(secret.slice(0, 20)), usual],
    ["a key in quotes", bearer(`"${secret}"`), usual],
    ["a child key", bearer(mint("child key", key.id).reveal()), usual],
    ["a cut key in x-api-key", { "X-Api-Key": secret.slice(0, 20) }, usual],
  ];
  for (const [what, headers, says] of cases) {
    const answer = await proxy.send({ headers });
    wantRefusal(answer, 401, "invalid_key");
    assert.equal(message(answer), says, what);
  }
  assert.equal(mock.got.length, 0);
});

test("a key's state refuses it, and is told only to who holds its secret", async (t) => {
  const { proxy, mock } = await behind(t);
  const cases: [changes: Partial<Key>, status: number, code: string][] = [
    [{ status: "revoked" }, 401, "key_revoked"],
    [{ status: "disabled" }, 403, "key_disabled"],
    [{ expiresAt: t0 }, 401, "key_expired"],
    [{ expiresAt: t0, status: "revoked" }, 401, "key_revoked"],
    [{ expiresAt: t0, status: "disabled" }, 403, "key_disabled"],
    [{ status: "paused" as Key["status"] }, 401, "invalid_key"],
    [{ credentialId: "" }, 401, "invalid_key"], // a canary
    [{ credentialId: "cr_gone" }, 401, "invalid_key"],
  ];
  for (const [changes, status, code] of cases) {
    const { key, secret } = aKey(changes);
    proxy.publish(mock.upstream, key);
    const told = await proxy.send({ headers: bearer(secret) });
    wantRefusal(told, status, code);
    const stranger = await proxy.send({ headers: bearer(mint("virtual key", key.id).reveal()) });
    wantRefusal(stranger, 401, "invalid_key");
    assert.equal(message(stranger), "This is not a valid kman virtual key.");
    assert.deepEqual(proxy.ended.splice(0).map(({ keyId, refused }) => [keyId, refused]), [[key.id, code], ["", "invalid_key"]]);
  }
  assert.equal(mock.got.length, 0);
});

test("a key works until the moment it expires, and one that never does goes on", async (t) => {
  const { proxy, mock } = await behind(t);
  const [soon, never] = [aKey({ expiresAt: t0 + 1 }), aKey({ expiresAt: 0 })];
  proxy.publish(mock.upstream, soon.key, never.key);
  assert.equal((await proxy.send({ headers: bearer(soon.secret) })).status, 200);
  proxy.now = t0 + 1;
  wantRefusal(await proxy.send({ headers: bearer(soon.secret) }), 401, "key_expired");
  proxy.now = Date.UTC(2100, 0);
  assert.equal((await proxy.send({ headers: bearer(never.secret) })).status, 200);
});

test("a secret works until its validity ends", async (t) => {
  const { proxy, mock } = await behind(t);
  const { key, secret } = aKey();
  const old = mint("virtual key", key.id);
  proxy.publish(mock.upstream, { ...key, secrets: [...key.secrets, { hash: old.hash, validUntil: t0 + 60_000 }] });
  assert.equal((await proxy.send({ headers: bearer(old.reveal()) })).status, 200);
  proxy.now = t0 + 60_000;
  wantRefusal(await proxy.send({ headers: bearer(old.reveal()) }), 401, "invalid_key");
  assert.equal((await proxy.send({ headers: bearer(secret) })).status, 200);
});

// What it says of a wrong secret is for the event alone: the answer is the one for a key that does not exist.
test("a refused secret is known by the key it names, and by when a rotation replaced it", async (t) => {
  const { proxy, mock } = await behind(t);
  const { key } = aKey();
  const [old, forgotten, inGrace, wrong] = Array.from({ length: 4 }, () => mint("virtual key", key.id));
  const [hour, day] = [3_600_000, 86_400_000];
  const retired = [
    { hash: old.hash, replacedAt: t0 - hour, from: t0 - hour, until: t0 + 1 },
    { hash: forgotten.hash, replacedAt: t0 - 40 * day, from: t0 - 30 * day, until: t0 },
    { hash: inGrace.hash, replacedAt: t0 - hour, from: t0 + 1, until: t0 + 30 * day },
  ];
  const canary = aKey({ credentialId: "", retired }).key;
  proxy.publish(mock.upstream, { ...key, retired }, canary);
  const answerTo = async (secret: string) => {
    const { status, raw, body } = await proxy.send({ headers: bearer(secret) });
    const { keyId, unproven } = proxy.ended.pop()!;
    assert.equal(keyId, "");
    return { answer: [status, raw.filter((_, i, all) => all[i - (i % 2)] !== "Date"), body], unproven };
  };
  const stranger = await answerTo(mint("virtual key", newKeyId()).reveal());
  assert.equal(stranger.unproven, undefined);
  for (const [secret, replacedAt] of [[old, t0 - hour], [forgotten, 0], [inGrace, 0], [wrong, 0]] as const) {
    assert.deepEqual(await answerTo(secret.reveal()), { answer: stranger.answer, unproven: { keyId: key.id, replacedAt } });
  }
  assert.deepEqual(await answerTo(mint("virtual key", canary.id).reveal()), stranger); // whose use takes its secret
  assert.equal(mock.got.length, 0);
});

test("a key is accepted where apps send it, and goes no further", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  const cases: [what: string, headers: Record<string, string>][] = [
    ["a bearer token", bearer(secret)],
    ["a lower-case scheme", { Authorization: `bearer ${secret}` }],
    ["the token scheme", { Authorization: `token ${secret}` }],
    ["a bare Authorization", { Authorization: secret }],
    ["Basic, as the username", { Authorization: base64(`${secret}:`) }],
    ["Basic, as the password", { Authorization: base64(`AC123:${secret}`) }],
    ["x-api-key", { "X-Api-Key": secret }],
    ["a provider's own header", { "X-Postmark-Server-Token": secret }],
    ["a provider's own header with a bearer", { "X-Thing": `Bearer ${secret}` }],
    ["x-api-key beside a useless Authorization", { Authorization: "Bearer sk-from-the-sdk", "X-Api-Key": secret }],
    ["twice, with a space of Unicode's around it", { "X-A": secret, "X-B": `\xc2\xa0${secret}` }],
    ["the space Go trims and JavaScript doesn't", { Authorization: `Bearer ${secret}`, "X-B": `\xc2\x85bearer ${secret}` }],
  ];
  for (const [what, headers] of cases) {
    const answer = await proxy.send({ headers });
    assert.equal(answer.status, 200, `${what}: ${answer.body}`);
    const got = mock.got.pop()!;
    assert.ok(!JSON.stringify(got.headers).includes(secret), `${what}: the key reached the upstream`);
    assert.deepEqual(got.headers["authorization"], [`Bearer ${credential}`], what);
  }
});

test("with a key in several headers, x-api-key wins, and then the lowest name", async (t) => {
  const [proxy, mock] = await Promise.all([Proxy.open(t), Mock.open(t)]);
  const [a, b, c] = [aKey(), aKey(), aKey()];
  proxy.publish(mock.upstream, a.key, b.key, c.key);
  await proxy.send({ headers: { "X-Zed": a.secret, "X-Able": b.secret } });
  await proxy.send({ headers: { "X-Able": b.secret, "X-Api-Key": c.secret } });
  assert.deepEqual(proxy.ended.map(({ keyId }) => keyId), [b.key.id, c.key.id]);
});
