import assert from "node:assert/strict";
import type { Schemas } from "./lib/admin.ts";
import { behindKman, wantCredential, wantError, type Proxied } from "./lib/proxied.ts";
import { group } from "./lib/suite.ts";
import { sleepPast } from "./lib/wait.ts";

/** Checks that the secret works, or that it is refused like any bad key. */
async function wantSecret(p: Proxied, secret: string, works: boolean, which: string): Promise<void> {
  const answer = await p.thing(secret);
  if (works) assert.equal(answer.status, 201, `${which}: ${answer.body}`);
  else wantError(answer, 401, "invalid_key");
}

group("rotation", (test) => {
  test("rotating with a grace keeps both secrets for the grace, and then only the new one", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json-thrice" });
    const { key, secret, previous_valid_until } = await p.api.rotateKey(p.keyId, { grace_seconds: 3 });
    assert.equal(key.id, p.keyId);
    assert.notEqual(secret, p.secret);
    assert.ok(secret.startsWith(`kmn_${p.keyId}_`), "the new secret is not for the key");
    assert.ok(previous_valid_until, "a rotation with a grace must say when the old secret ends");

    await wantSecret(p, p.secret, true, "the old secret in its grace");
    await wantSecret(p, secret, true, "the new secret in the grace");
    await sleepPast(previous_valid_until, 300);
    await wantSecret(p, p.secret, false, "the old secret after the grace");
    await wantSecret(p, secret, true, "the new secret after the grace");
    assert.equal(p.mock.requests.length, 3, "the upstream must get only the 3 requests made with a working secret");
    assert.equal((await p.api.getKey(p.keyId)).id, p.keyId);
  });

  test("rotating with no grace stops the old secret at the next request", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    const { secret, previous_valid_until } = await p.api.rotateKey(p.keyId, { grace_seconds: 0 });
    assert.equal(previous_valid_until, undefined);
    await wantSecret(p, p.secret, false, "the old secret");
    await wantSecret(p, secret, true, "the new secret");
  });

  // kman's predecessor made a new key, which reset the spend and the learning period.
  test("regression F4: rotation keeps the key, its spend and its policy", async (t) => {
    const p = await behindKman(t, { transcript: "openai-chat", profile: "openai" });
    await p.setPrices("gpt-4o-mini");
    await p.setPolicy({ daily_cap_micro: 5_000_000 });
    assert.equal((await p.chat()).status, 200);
    const before = await p.settled(1);
    assert.ok(before.spend.today.cost_micro > 0, "the request cost nothing");

    await p.api.rotateKey(p.keyId, { grace_seconds: 0 });

    const after = await p.key();
    assert.deepEqual(after.spend.today, before.spend.today);
    assert.deepEqual(after.spend.month, before.spend.month);
    assert.deepEqual(after.policy, before.policy);
    assert.equal(after.spend.today.cap_micro, 5_000_000);
    assert.equal(after.id, p.keyId);
    assert.equal((await p.api.listKeys()).keys.length, 1);
  });

  test("a credential compromise rotates every key on the credential", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json-twice" });
    const other = (await p.api.createKey({ name: "other-app", upstream: "mock" })).secret;
    const replacement = "sk-live-e2e-replacement-0123456789abcdefQRST";

    const answer = await p.api.raw("POST", "/credentials/mock/compromise", { body: { secret: replacement } });
    assert.equal(answer.status, 200, answer.body);
    assert.ok(!answer.body.includes(replacement), "the answer holds the credential");
    const { rotated_keys } = JSON.parse(answer.body) as Schemas["CompromisedCredential"];
    assert.equal(rotated_keys.length, 2);

    await wantSecret(p, p.secret, false, "my-app's old secret");
    await wantSecret(p, other, false, "other-app's old secret");
    assert.equal(p.mock.requests.length, 0);
    for (const { key, secret } of rotated_keys) await wantSecret(p, secret, true, `the new secret of ${key.name}`);
    for (const request of p.mock.requests) wantCredential(request, replacement);
  });
});
