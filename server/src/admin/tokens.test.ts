import assert from "node:assert/strict";
import { test } from "node:test";
import { bench, owner, start } from "../../testing/admin.ts";
import { parse } from "../token/token.ts";
import { authenticate, createAdminToken, listAdminTokens, revokeAdminToken, rotateAdminToken, whoami } from "./tokens.ts";

const refused = { code: "unauthorized", message: "the admin token is unknown or revoked" };

test("a new token authenticates as its name, and only its hash is kept", async (t) => {
  const b = await bench(t);
  const { token, secret } = await createAdminToken(b.admin, owner, { name: "ci" });
  assert.deepEqual(token, { name: "ci", created_at: start, last_used_at: undefined, revoked_at: undefined });
  assert.equal(parse(secret).kind, "admin token");
  assert.equal(authenticate(b.admin, secret), "ci");
  assert.ok(!JSON.stringify(b.store.do((tx) => tx.all("dump", "SELECT name, hex(token_hash) FROM admin_tokens"))).includes(secret));
  assert.deepEqual(whoami(b.admin, { actor: "ci", clientIP: "" }), { actor: "ci", dashboard_served: false });
});

test("whatever is no live admin token is refused, without saying why", async (t) => {
  const { admin } = await bench(t);
  const { secret } = await createAdminToken(admin, owner, { name: "ci" });
  const other = (await createAdminToken((await bench(t)).admin, owner, { name: "ci" })).secret;
  for (const bad of ["", "kma_", secret.slice(0, -1), other, "kmn_00000000_x"]) assert.throws(() => authenticate(admin, bad), refused, bad);
});

test("a rotated or revoked token is refused on the next request, and keeps its name", async (t) => {
  const { admin, audit } = await bench(t);
  const first = await createAdminToken(admin, owner, { name: "ci" });
  await createAdminToken(admin, owner, { name: "spare" });
  const second = await rotateAdminToken(admin, owner, { name: "ci" });
  assert.throws(() => authenticate(admin, first.secret), refused);
  assert.equal(authenticate(admin, second.secret), "ci");
  assert.equal((await revokeAdminToken(admin, owner, { name: "ci" })).revoked_at, start);
  assert.throws(() => authenticate(admin, second.secret), refused);
  for (const again of [rotateAdminToken, revokeAdminToken]) await assert.rejects(again(admin, owner, { name: "ci" }), { code: "not_found", message: "live admin token ci does not exist" });
  await assert.rejects(createAdminToken(admin, owner, { name: "ci" }), { code: "conflict", message: "admin token ci already exists" });
  assert.deepEqual(
    listAdminTokens(admin, owner).tokens.map(({ name, revoked_at }) => [name, revoked_at]),
    [
      ["ci", start],
      ["spare", undefined],
    ],
  );
  assert.deepEqual(
    audit().map(({ action, targetId }) => `${action} ${targetId}`),
    ["admin_token.create ci", "admin_token.create spare", "admin_token.rotate ci", "admin_token.revoke ci"],
  );
});

test("the last live token can't be revoked", async (t) => {
  const { admin } = await bench(t);
  await createAdminToken(admin, owner, { name: "ci" });
  await assert.rejects(revokeAdminToken(admin, owner, { name: "ci" }), { code: "conflict", message: "ci is the last live admin token: create another before revoking it" });
});

test("a token's name can't be mistaken for kman itself", async (t) => {
  const { admin } = await bench(t);
  for (const name of ["", "system:detect", "CI", "-a", "a".repeat(64), "a\n"]) {
    await assert.rejects(createAdminToken(admin, owner, { name }), { code: "invalid", message: /^admin token name ".*": use 1 to 63 of a-z/ }, name);
  }
});

test("a token's last use is recorded to the minute", async (t) => {
  const { admin, clock } = await bench(t);
  const { secret } = await createAdminToken(admin, owner, { name: "ci" });
  const lastUsed = () => listAdminTokens(admin, owner).tokens[0].last_used_at;
  authenticate(admin, secret);
  assert.equal(lastUsed(), start);
  clock.now += 59_999;
  authenticate(admin, secret);
  assert.equal(lastUsed(), start);
  clock.now += 1;
  authenticate(admin, secret);
  assert.equal(lastUsed(), start + 60_000);
});
