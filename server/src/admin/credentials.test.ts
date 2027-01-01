import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { addCredential, Credential, removeCredential, updateCredential } from "./credentials.ts";
import { createKey, CreateKeyRequest } from "./keys.ts";
import { load } from "./load.ts";
import { encode, Secret } from "./schema.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const text = "sk-a-real-secret-1234";

async function withUpstream(t: TestContext, auth?: { header?: string; basic_username?: string }): Promise<Bench & { upstreamId: string }> {
  const b = await bench(t);
  const style = auth && !auth.header ? "basic" : "header";
  const { id } = await addUpstream(b.admin, owner, {
    ...AddUpstreamRequest.codec.zero(), name: "api", host: "api.example.com", path_allowlist: ["* /**"],
    auth: auth && { style, header: "", basic_username: "", ...auth },
  });
  return { ...b, upstreamId: id };
}
const add = ({ admin }: Bench, name: string, secret = text) => addCredential(admin, owner, { name, upstream: "api", secret: new Secret(secret) });

test("a secret is sealed, sent to the gateway thread, and never shown again", async (t) => {
  const b = await withUpstream(t);
  const credential = await add(b, "main");
  assert.match(credential.id, /^cr_[0-9A-Za-z]{12}$/);
  assert.equal(
    encode(Credential, credential),
    `{"id":"${credential.id}","name":"main","upstream_id":"${b.upstreamId}","upstream":"api","last4":"1234","created_at":"2026-11-24T09:30:00Z"}`,
  );
  const [[id, sent]] = b.published.at(-1)!.secrets;
  assert.deepEqual([id, Buffer.from(sent).toString()], [credential.id, text]);
  assert.equal(sent.byteLength, sent.buffer.byteLength); // so that it can be moved
  const { secrets } = load(b.store, b.vault);
  assert.deepEqual(secrets.map(([, secret]) => Buffer.from(secret).toString()), [text]);
  assert.deepEqual([b.audit().at(-1)!.action, b.audit().at(-1)!.afterJSON], ["credential.create", encode(Credential, credential)]);
});

test("a bad credential is refused, and the refusal does not quote the secret", async (t) => {
  const b = await withUpstream(t);
  const cases: [name: string, upstream: string, secret: string, code: string, message: string | RegExp][] = [
    ["Main", "api", text, "invalid", /^credential name "Main": use 1 to 63/],
    ["main", "nope", text, "not_found", "upstream nope does not exist"],
    ["main", "api", "", "invalid", "no secret given"],
    ["main", "api", "é".repeat(8193), "invalid", "the secret is over 16384 bytes"],
    ["main", "api", `${text}\n`, "invalid", "the secret holds a control character, such as a line break"],
    ["main", "api", `${text}\u0085`, "invalid", "the secret holds a control character, such as a line break"],
  ];
  for (const [name, upstream, secret, code, message] of cases) {
    await assert.rejects(addCredential(b.admin, owner, { name, upstream, secret: new Secret(secret) }), { code, message });
  }
  assert.equal(b.published.length, 1);
});

test("basic auth without a username takes user:password", async (t) => {
  const pair = await withUpstream(t, {});
  for (const secret of ["password", ":password"]) {
    await assert.rejects(add(pair, "main", secret), { message: "this upstream uses basic auth with no username, so the secret must be user:password" });
  }
  await add(pair, "main", "user:password");
  await add(await withUpstream(t, { basic_username: "api" }), "main", "password");
});

test("a short secret shows nothing of itself", async (t) => {
  const b = await withUpstream(t);
  assert.equal((await add(b, "short", "x".repeat(15))).last4, "");
  assert.equal((await add(b, "long", "x".repeat(12) + "tail")).last4, "tail");
});

test("a new secret replaces the old one under the same id", async (t) => {
  const b = await withUpstream(t);
  const before = await add(b, "main");
  b.clock.now += 5000;
  const after = await updateCredential(b.admin, owner, { ref: before.id }, { secret: new Secret("sk-a-new-secret-5678") });
  assert.deepEqual(after, { ...before, last4: "5678", rotated_at: start + 5000 });
  const { change, secrets } = b.published.at(-1)!;
  assert.deepEqual([change.credentials.map(({ id }) => id), Buffer.from(secrets[0][1]).toString()], [[before.id], "sk-a-new-secret-5678"]);
  assert.deepEqual(load(b.store, b.vault).secrets.map(([, secret]) => Buffer.from(secret).toString()), ["sk-a-new-secret-5678"]);
});

test("a rename leaves the secret, and an update that changes nothing records nothing", async (t) => {
  const b = await withUpstream(t);
  await add(b, "main");
  await add(b, "other");
  assert.equal((await updateCredential(b.admin, owner, { ref: "main" }, { name: "first" })).name, "first");
  assert.deepEqual([b.published.at(-1)!.secrets, b.audit().at(-1)!.action], [[], "credential.update"]);
  const count = b.audit().length;
  await updateCredential(b.admin, owner, { ref: "first" }, { name: "first" });
  await assert.rejects(updateCredential(b.admin, owner, { ref: "first" }, {}), { code: "invalid", message: "give a new name or a new secret" });
  await assert.rejects(updateCredential(b.admin, owner, { ref: "first" }, { name: "other" }), { code: "conflict", message: "credential other already exists" });
  await assert.rejects(updateCredential(b.admin, owner, { ref: "main" }, { name: "x" }), { code: "not_found", message: "credential main does not exist" });
  assert.equal(b.audit().length, count);
});

test("a deleted credential is gone from the gateway thread, and its name is free; one in use stays", async (t) => {
  const b = await withUpstream(t);
  const { id } = await add(b, "main");
  const { key } = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "api" });
  await assert.rejects(removeCredential(b.admin, owner, { ref: "main" }), {
    code: "conflict",
    message: `credential main cannot be deleted: 1 virtual keys depend on it (${key.id}). Revoke them first`,
  });
  b.store.do((tx) => tx.run("revoke", "UPDATE virtual_keys SET status = 'revoked', revoked_at = 1"));
  assert.equal((await removeCredential(b.admin, owner, { ref: "main" })).id, id);
  assert.deepEqual(b.published.at(-1)!.change.deletedCredentials, [id]);
  assert.notEqual((await add(b, "main")).id, id);
});
