import assert from "node:assert/strict";
import { test } from "node:test";
import { bench, noAlerts, owner, start } from "../../testing/admin.ts";
import { putSetting } from "../store/settings.ts";
import { addCredential, updateCredential } from "./credentials.ts";
import { createKey } from "./keys.ts";
import { Secret } from "./schema.ts";
import { createAdminToken } from "./tokens.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";
import { AddCredentialRequest } from "./credentials.ts";

const upstream = { ...AddUpstreamRequest.codec.zero(), preset: "openai" };

test("a command commits its change with an audit entry that names who made it, and is published before it returns", async (t) => {
  const order: string[] = [];
  const b = await bench(t, {
    publish: async ({ change }) => {
      order.push(`publish ${change.generation}`);
      await Promise.resolve();
      order.push("applied");
    },
    alerts: {
      ...noAlerts,
      alertAudit: (tx, entry) => {
        assert.equal(tx.one<{ n: number }>("count", "SELECT count(*) AS n FROM audit_log WHERE id = ?", entry.id).n, 1);
        order.push(`alert ${entry.action} ${entry.actor}`);
      },
      wake: () => order.push("wake"),
    },
  });
  await createAdminToken(b.admin, owner, { name: "ci" });
  order.push("answered");
  assert.deepEqual(order, ["alert admin_token.create owner", "publish 1", "applied", "wake", "answered"]);
  const [entry] = b.audit();
  assert.deepEqual(
    [entry.ts, entry.actor, entry.action, entry.targetKind, entry.targetId, entry.clientIP, entry.beforeJSON],
    [start, "owner", "admin_token.create", "admin_token", "ci", "192.0.2.10", ""],
  );
});

test("a command that fails, or whose entry or alert can't be written, leaves nothing", async (t) => {
  let broken = true;
  const b = await bench(t, {
    alerts: {
      ...noAlerts,
      alertAudit: () => {
        if (broken) throw new Error("the outbox is broken");
      },
    },
  });
  await assert.rejects(createAdminToken(b.admin, owner, { name: "ci" }), /the outbox is broken/);
  assert.deepEqual([b.audit(), b.published], [[], []]);
  broken = false;
  await createAdminToken(b.admin, owner, { name: "ci" });
  assert.equal(b.published[0].change.generation, 1); // the failed one took none
  await assert.rejects(createAdminToken(b.admin, owner, { name: "ci" }), { code: "conflict", message: "admin token ci already exists" });
  assert.equal(b.published.length, 1);
});

test("a change that nobody audits is refused", async (t) => {
  const b = await bench(t);
  await assert.rejects(
    b.admin.command(owner, ({ tx, now }) => putSetting(tx, "retention", '"keep_everything"', now)),
    /a command changed the store with no audit entry/,
  );
  assert.equal(b.settings().retention, "default");
  await b.admin.command(owner, () => {});
  assert.deepEqual(b.published, []);
});

test("nobody can run a command, or read, without saying who they are", async (t) => {
  const { admin } = await bench(t);
  const nobody = { actor: "", clientIP: "" };
  const refused = { code: "unauthorized", message: "no caller: every admin command needs an actor" };
  await assert.rejects(createAdminToken(admin, nobody, { name: "ci" }), refused);
  assert.throws(() => admin.read(nobody, () => 1), refused);
});

test("changes are published in the order they committed in", async (t) => {
  const b = await bench(t);
  await Promise.all(Array.from({ length: 20 }, (_, i) => createAdminToken(b.admin, owner, { name: `t${i}` })));
  assert.deepEqual(
    b.published.map(({ change }) => change.generation),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
});

test("a secret that a failed command sealed is wiped, and never published", async (t) => {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...upstream, credential: { name: "", secret: new Secret("sk-first-secret-1234") } });
  await addCredential(b.admin, owner, { name: "other", upstream: "openai", secret: new Secret("sk-other-secret-1234") });
  const opened: Uint8Array[] = [];
  const open = b.vault.open.bind(b.vault);
  t.mock.method(b.vault, "open", (...args: Parameters<typeof open>) => {
    const secret = open(...args);
    opened.push(secret);
    return secret;
  });
  await assert.rejects(updateCredential(b.admin, owner, { ref: "other" }, { name: "openai", secret: new Secret("sk-new-secret-567890") }), { code: "conflict" });
  assert.equal(opened.length, 1);
  assert.ok(opened[0].every((byte) => byte === 0));
  assert.equal(b.published.length, 2);
});

test("no secret is in the audit log, whatever is done with it", async (t) => {
  const b = await bench(t);
  const secret = "sk-very-secret-value-9876";
  await addUpstream(b.admin, owner, { ...upstream, credential: { name: "", secret: new Secret(secret) } });
  await addCredential(b.admin, owner, { ...AddCredentialRequest.codec.zero(), name: "second", upstream: "openai", secret: new Secret(secret) });
  await updateCredential(b.admin, owner, { ref: "second" }, { secret: new Secret(`${secret}2`) });
  const key = await createKey(b.admin, owner, { name: "app", upstream: "openai", credential: "openai", note: "", tags: [], policy: "" });
  const token = await createAdminToken(b.admin, owner, { name: "ci" });
  const log = JSON.stringify(b.audit());
  for (const hidden of [secret, key.secret, token.secret]) assert.ok(!log.includes(hidden));
});
