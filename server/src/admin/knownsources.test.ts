import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner } from "../../testing/admin.ts";
import { clientOf } from "../events/client.ts";
import { createCanary } from "./canaries.ts";
import { AdminError } from "./errors.ts";
import { createKey, CreateKeyRequest } from "./keys.ts";
import { addKnownSource, listKnownSources, removeKnownSource } from "./knownsources.ts";
import { Secret } from "./schema.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run();
    return "";
  } catch (err) {
    return err instanceof AdminError ? err.code : String(err);
  }
}

async function setup(t: TestContext) {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "main", secret: new Secret("sk-real-secret-0123456789") } });
  const app = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "app", upstream: "openai", credential: "main" });
  const canary = await createCanary(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "decoy", planted: "the wiki", format: "", var: "", base_url: "", tags: [], ignore: [] });
  return { b, app, canary };
}

test("known sources are added, listed, normalized, audited, and removed", async (t) => {
  const { b, app } = await setup(t);
  const wide = await addKnownSource(b.admin, owner, { kind: "cidr", value: "203.0.113.77/24", label: " CI runners ", key: "" });
  assert.deepEqual([wide.scope, wide.kind, wide.value, wide.label, wide.created_by], ["", "cidr", "203.0.113.0/24", "CI runners", "owner"]);

  const perKey = await addKnownSource(b.admin, owner, { kind: "asn", value: "AS3320", label: "Telekom", key: app.key.id });
  assert.deepEqual([perKey.scope, perKey.key_name, perKey.value], [app.key.id, "app", "3320"]);

  const all = listKnownSources(b.admin, owner, { key: "" });
  assert.deepEqual(all.known_sources.map((s) => s.id), [wide.id, perKey.id]);
  assert.equal(await codeOf(() => listKnownSources(b.admin, owner, { key: "nokey000" })), "not_found");

  assert.equal(await codeOf(() => addKnownSource(b.admin, owner, { kind: "asn", value: "3320", label: "dup", key: app.key.id })), "conflict");

  const removed = await removeKnownSource(b.admin, owner, { id: wide.id });
  assert.equal(removed.id, wide.id);
  assert.equal(await codeOf(() => removeKnownSource(b.admin, owner, { id: wide.id })), "not_found");

  const actions = b.audit().map((e) => e.action);
  assert.ok(actions.includes("known_source.create") && actions.includes("known_source.delete"));
  const del = b.audit().find((e) => e.action === "known_source.delete")!;
  assert.ok(del.beforeJSON.includes("203.0.113.0/24"));
});

test("known sources validate bounds, client reduction, and refuse canaries", async (t) => {
  const { b, app, canary } = await setup(t);
  const bad = [
    { kind: "country", value: "DE", label: "", key: "" },
    { kind: "country", value: "DE", label: "x".repeat(65), key: "" },
    { kind: "country", value: "DE", label: "a\nb", key: "" },
    { kind: "planet", value: "DE", label: "x", key: "" },
    { kind: "cidr", value: "0.0.0.0/0", label: "x", key: "" },
    { kind: "cidr", value: "10.0.0.0/15", label: "x", key: "" },
    { kind: "cidr", value: "2001:db8::/31", label: "x", key: "" },
    { kind: "cidr", value: "::/0", label: "x", key: "" },
    { kind: "cidr", value: "::ffff:10.0.0.0/120", label: "x", key: "" },
    { kind: "cidr", value: "banana", label: "x", key: "" },
    { kind: "country", value: "DEU", label: "x", key: "" },
    { kind: "country", value: "de", label: "x", key: "" },
    { kind: "asn", value: "0", label: "x", key: "" },
    { kind: "asn", value: "4294967296", label: "x", key: "" },
    { kind: "asn", value: "ASx", label: "x", key: "" },
    { kind: "client", value: "none", label: "x", key: "" },
    { kind: "client", value: "unknown", label: "x", key: "" },
    { kind: "client", value: "my app/1", label: "x", key: "" },
    { kind: "client", value: "203.0.113.7", label: "x", key: "" },
    { kind: "client", value: "ip-10-0-3-7/1", label: "x", key: "" },
    { kind: "client", value: "x86_64", label: "x", key: "" },
    { kind: "client", value: "", label: "x", key: "" },
    { kind: "client", value: "c".repeat(33), label: "x", key: "" },
  ];
  for (const req of bad) assert.equal(await codeOf(() => addKnownSource(b.admin, owner, req)), "invalid", JSON.stringify(req));
  assert.equal(await codeOf(() => addKnownSource(b.admin, owner, { kind: "country", value: "DE", label: "x", key: "nokey000" })), "not_found");
  assert.equal(await codeOf(() => addKnownSource(b.admin, owner, { kind: "country", value: "DE", label: "x", key: canary.canary.id })), "conflict");

  for (const [input, want] of [
    ["10.1.0.0/16", "10.1.0.0/16"],
    ["203.0.113.77/24", "203.0.113.0/24"],
    ["2001:db8::/32", "2001:db8::/32"],
    ["203.0.113.9", "203.0.113.9/32"],
    ["2001:db8::1", "2001:db8::1/128"],
    ["::ffff:203.0.113.10", "203.0.113.10/32"],
  ]) {
    const got = await addKnownSource(b.admin, owner, { kind: "cidr", value: input, label: "x", key: "" });
    assert.equal(got.value, want, input);
  }
  for (const [input, want] of [["AS64496", "64496"], ["as64497", "64497"], ["64498", "64498"]]) {
    const got = await addKnownSource(b.admin, owner, { kind: "asn", value: input, label: "x", key: app.key.id });
    assert.equal(got.value, want, input);
  }
  for (const ua of ["OpenAI-Python/3", "a".repeat(40), `${"b".repeat(40)}/1234`, "Vendor/Language 1.2.3"]) {
    const client = clientOf(ua);
    const got = await addKnownSource(b.admin, owner, { kind: "client", value: client, label: "x", key: "" });
    assert.equal(got.value, client, ua);
  }
});

test("each scope holds at most 200 known sources", async (t) => {
  const { b } = await setup(t);
  for (let i = 1; i <= 200; i++) {
    await addKnownSource(b.admin, owner, { kind: "asn", value: String(i), label: "x", key: "" });
  }
  assert.equal(await codeOf(() => addKnownSource(b.admin, owner, { kind: "asn", value: "1000", label: "x", key: "" })), "conflict");
});
