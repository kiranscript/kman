import assert from "node:assert/strict";
import { test } from "node:test";
import { Registry, type Change, type Credential, type Key, type Upstream } from "./registry.ts";

const upstream = (id: string, name = id) => ({ id, name }) as Upstream;
const credential = (id: string, upstreamId: string): Credential => ({ id, upstreamId, name: id, generation: 1 });
const key = (id: string, credentialId: string) => ({ id, credentialId, status: "active" }) as Key;
const change = (generation: number, rest: Partial<Change> = {}): Change => ({
  generation,
  reset: false,
  upstreams: [],
  credentials: [],
  keys: [],
  deletedUpstreams: [],
  deletedCredentials: [],
  deletedKeys: [],
  ...rest,
});
const all = { upstreams: [upstream("u")], credentials: [credential("c", "u")], keys: [key("k", "c"), key("canary", "")] };

test("a key is found with its credential and its upstream, and a canary without", () => {
  const registry = new Registry();
  assert.equal(registry.lookup("k"), undefined);
  registry.apply(change(1, all));
  const { key: found, credential: its, upstream: from } = registry.lookup("k")!;
  assert.deepEqual([found.id, its, from?.id], ["k", all.credentials[0], "u"]);
  const canary = registry.lookup("canary")!;
  assert.deepEqual([canary.key.id, canary.credential, canary.upstream], ["canary", undefined, undefined]);
});

test("policies and path lists are ready to use, and one that can't be read allows nothing", () => {
  const registry = new Registry();
  const keys = [
    { ...key("k", "c"), policy: '{"rpm_limit":3}', policyVersion: 1 },
    { ...key("newer", "c"), policy: "{}", policyVersion: 99 },
  ];
  registry.apply(change(1, { ...all, upstreams: [{ ...upstream("u"), paths: ["GET /v1/models"] }, { ...upstream("bad"), paths: ["GET"] }], keys }));
  assert.deepEqual([registry.lookup("k")!.key.compiled.rpm, registry.lookup("k")!.upstream!.rules!.match("GET", "/v1/models")], [3, true]);
  assert.match(registry.lookup("newer")!.key.compiled.error!.message, /version 99/);
  assert.equal(registry.snapshot.upstreams.get("bad")!.rules, undefined);
});

test("a change replaces and deletes rows, and leaves an earlier snapshot as it was", () => {
  const registry = new Registry();
  registry.apply(change(1, all));
  const before = registry.snapshot;
  registry.apply(change(2, { upstreams: [upstream("u", "renamed")], deletedKeys: ["k"] }));
  assert.equal(registry.lookup("k"), undefined);
  assert.equal(registry.snapshot.upstreams.get("u")?.name, "renamed");
  assert.equal(registry.snapshot.credentials, before.credentials, "rows that did not change are copied");
  assert.deepEqual([before.generation, before.keys.size, before.upstreams.get("u")?.name], [1, 2, "u"]);
});

test("a change that is late is ignored, and a reset is not", () => {
  const registry = new Registry();
  registry.apply(change(5, all));
  for (const generation of [4, 5]) registry.apply(change(generation, { deletedKeys: ["k"] }));
  assert.ok(registry.lookup("k"));
  registry.apply(change(2, { reset: true, upstreams: [upstream("other")] }));
  assert.deepEqual([registry.snapshot.generation, [...registry.snapshot.upstreams.keys()], registry.snapshot.keys.size], [2, ["other"], 0]);
});
