import assert from "node:assert/strict";
import { test } from "node:test";
import { bench, owner, priceTable, start, type Bench } from "../../testing/admin.ts";
import { addCredential } from "./credentials.ts";
import { createKey, CreateKeyRequest } from "./keys.ts";
import { listPresets } from "./presets.ts";
import { Secret, type Infer } from "./schema.ts";
import { addUpstream, AddUpstreamRequest, getUpstream, listUpstreams, removeUpstream, updateUpstream, type UpstreamUpdate } from "./upstreams.ts";

type Add = Infer<typeof AddUpstreamRequest>;
const add = ({ admin }: Bench, change: Partial<Add>) => addUpstream(admin, owner, { ...AddUpstreamRequest.codec.zero(), ...change });
const custom: Partial<Add> = { name: "things", host: "api.example.com", path_allowlist: ["GET /v1/things"] };
const secret = new Secret("sk-a-real-secret-1234");

test("an upstream from a preset is a copy of it, under its name unless it is given one", async (t) => {
  const b = await bench(t);
  const upstream = await add(b, { preset: "openai" });
  assert.match(upstream.id, /^up_[0-9A-Za-z]{12}$/);
  const preset = listPresets(b.admin).presets.find(({ name }) => name === "openai")!;
  assert.deepEqual([upstream.name, upstream.preset, upstream.preset_version, upstream.update_available], ["openai", "openai", preset.version, false]);
  assert.deepEqual([upstream.path_allowlist, upstream.auth, upstream.sdk_env, upstream.price_multiplier_ppm], [preset.path_allowlist, preset.auth, "OPENAI_API_KEY", 1_000_000]);
  assert.equal(preset.base_url, "https://api.openai.com/v1");
  const eu = await add(b, { preset: "openai", name: "eu", host: "eu.api.openai.com", price_multiplier_ppm: 1_100_000 });
  assert.deepEqual([eu.name, eu.host, eu.price_multiplier_ppm, eu.path_allowlist], ["eu", "eu.api.openai.com", 1_100_000, preset.path_allowlist]);
});

test("a custom upstream is built from its settings, with defaults for the rest", async (t) => {
  const b = await bench(t);
  const upstream = await add(b, custom);
  assert.deepEqual([upstream.profile, upstream.port, upstream.tls, upstream.auth.header], ["generic", 443, true, "Authorization: Bearer {key}"]);
  assert.equal((await add(b, { ...custom, name: "plain", tls: false })).port, 80);
  assert.equal((await add(b, { ...custom, name: "claude", profile: "anthropic" })).auth.header, "x-api-key: {key}");
  assert.equal((await add(b, { ...custom, name: "own", profile: "anthropic", auth: { style: "header", header: "x-k: {key}", basic_username: "" } })).auth.header, "x-k: {key}");
});

test("an upstream can be added with its credential, or not at all", async (t) => {
  const b = await bench(t);
  await assert.rejects(add(b, { preset: "openai", credential: { name: "", secret: new Secret("line\nbreak") } }), { code: "invalid", message: "the secret holds a control character, such as a line break" });
  assert.deepEqual([listUpstreams(b.admin, owner).upstreams, b.audit()], [[], []]);
  const upstream = await add(b, { preset: "openai", credential: { name: "", secret } });
  assert.deepEqual(
    upstream.credentials.map((c) => [c.name, c.upstream, c.last4]),
    [["openai", "openai", "1234"]],
  );
  assert.deepEqual(
    b.audit().map(({ action }) => action),
    ["upstream.create", "credential.create"],
  );
  const [{ change, secrets }] = b.published;
  assert.deepEqual([change.upstreams[0].id, change.credentials[0].upstreamId], [upstream.id, upstream.id]);
  assert.deepEqual([secrets[0][0], Buffer.from(secrets[0][1]).toString()], [change.credentials[0].id, secret.reveal()]);
});

test("a bad upstream is refused and changes nothing", async (t) => {
  const b = await bench(t);
  const cases: [Partial<Add>, RegExp][] = [
    [{ preset: "nope" }, /^no preset "nope"; the presets are anthropic, .*openai/],
    [{ ...custom, name: "" }, /^upstream name "": use 1 to 63/],
    [{ ...custom, name: "Things" }, /^upstream name "Things"/],
    [{ ...custom, host: undefined }, /^host "": use a host name/],
    [{ ...custom, path_allowlist: undefined }, /^path allowlist: give at least one rule/],
    [{ ...custom, price_multiplier_ppm: 0 }, /^price_multiplier_ppm 0 is out of range: it is above 0 and at most 100000000 \(x100\), and 1000000 is x1$/],
    [{ ...custom, credential: { name: "A", secret } }, /^credential name "A"/],
  ];
  for (const [change, message] of cases) await assert.rejects(add(b, change), { code: "invalid", message });
  assert.deepEqual([b.audit(), b.published], [[], []]);
});

test("a name is one live upstream's, and free again once it is deleted", async (t) => {
  const b = await bench(t);
  const first = await add(b, custom);
  await assert.rejects(add(b, custom), { code: "conflict", message: "upstream things already exists" });
  await removeUpstream(b.admin, owner, { ref: "things" });
  assert.notEqual((await add(b, custom)).id, first.id);
});

test("an upstream is read by name or id, with its credentials and the URL to give an app", async (t) => {
  let proxy = "";
  const b = await bench(t, { proxyURL: () => proxy });
  const { id } = await add(b, { preset: "openai", credential: { name: "main", secret } });
  await add(b, custom);
  for (const ref of [id, "openai"]) assert.deepEqual([getUpstream(b.admin, owner, { ref }).id, getUpstream(b.admin, owner, { ref }).base_url], [id, ""]);
  proxy = "http://127.0.0.1:8080";
  assert.equal(getUpstream(b.admin, owner, { ref: id }).base_url, "http://127.0.0.1:8080/v1");
  assert.deepEqual(
    listUpstreams(b.admin, owner).upstreams.map((u) => [u.name, u.base_url, u.credentials.map(({ name }) => name)]),
    [
      ["openai", "http://127.0.0.1:8080/v1", ["main"]],
      ["things", "http://127.0.0.1:8080", []],
    ],
  );
  assert.throws(() => getUpstream(b.admin, owner, { ref: "nope" }), { code: "not_found", message: "upstream nope does not exist" });
});

test("an update changes only what it is given, and keeps the preset's record", async (t) => {
  const b = await bench(t);
  const before = await add(b, { preset: "openai", credential: { name: "main", secret } });
  b.clock.now += 1000;
  const after = await updateUpstream(b.admin, owner, { ref: "openai" }, { name: "ai", host: "ai.example.com" });
  assert.deepEqual(after, { ...before, name: "ai", host: "ai.example.com", updated_at: start + 1000, credentials: [{ ...before.credentials[0], upstream: "ai" }] });
  assert.deepEqual([b.published.at(-1)!.change.upstreams[0].host, b.published.at(-1)!.secrets], ["ai.example.com", []]);
  const entry = b.audit().at(-1)!;
  assert.deepEqual([entry.action, entry.targetId], ["upstream.update", before.id]);
  const [was, is] = [JSON.parse(entry.beforeJSON), JSON.parse(entry.afterJSON)] as Record<string, unknown>[];
  assert.deepEqual([was["name"], is["name"], "credentials" in is, "base_url" in is], ["openai", "ai", false, false]);
});

test("an update that changes nothing records nothing, and a bad one is refused", async (t) => {
  const b = await bench(t);
  await add(b, custom);
  assert.equal((await updateUpstream(b.admin, owner, { ref: "things" }, { host: "api.example.com", port: 443 })).updated_at, start);
  const cases: [Infer<typeof UpstreamUpdate>, string][] = [
    [{ port: 0 }, "port 0: use 1 to 65535"],
    [{ inject_usage: true }, "inject usage: only the openai profile streams usage this way"],
    [{ price_multiplier_ppm: -1 }, "price_multiplier_ppm -1 is out of range: it is above 0 and at most 100000000 (x100), and 1000000 is x1"],
  ];
  for (const [update, message] of cases) await assert.rejects(updateUpstream(b.admin, owner, { ref: "things" }, update), { code: "invalid", message });
  await assert.rejects(updateUpstream(b.admin, owner, { ref: "nope" }, { port: 1 }), { code: "not_found" });
  assert.equal(b.published.length, 1);
});

test("deleting an upstream takes its credentials and price overrides with it", async (t) => {
  const b = await bench(t, { prices: () => priceTable(["", "gpt-x"], ["openai", "gpt-x"]) });
  const { id } = await add(b, { preset: "openai", credential: { name: "main", secret } });
  await addCredential(b.admin, owner, { name: "second", upstream: "openai", secret });
  b.store.do((tx) => {
    const row = (scope: string) =>
      tx.run("put override", `INSERT INTO price_overrides VALUES (?, 'gpt-x', 5, 6, 7, '{"cached_micro":0}', 'owner', ?, 1)`, scope, start);
    row(id);
    row("install");
  });
  const removed = await removeUpstream(b.admin, owner, { ref: "openai" });
  assert.deepEqual(
    removed.credentials.map(({ name }) => name),
    ["main", "second"],
  );
  const { change } = b.published.at(-1)!;
  assert.deepEqual([change.deletedUpstreams, change.deletedCredentials], [[id], removed.credentials.map((c) => c.id)]);
  assert.deepEqual(b.published.at(-1)!.overrides!.map(({ upstreamId, model }) => [upstreamId, model]), [["", "gpt-x"]]);
  const entries = b.audit().slice(-4);
  assert.deepEqual(
    entries.map(({ action }) => action),
    ["credential.delete", "credential.delete", "price_override.delete", "upstream.delete"],
  );
  assert.equal(entries[2].targetId, `${id}/gpt-x`);
  assert.deepEqual(JSON.parse(entries[2].beforeJSON), {
    upstream: "openai", upstream_id: id, model: "gpt-x", input_micro: 5, output_micro: 6, max_output: 7, cached_micro: 0, hides: ["openai"], actor: "owner",
    updated_at: "2026-11-24T09:30:00Z",
  });
  assert.equal(b.store.do((tx) => tx.all("overrides", "SELECT 1 FROM price_overrides")).length, 1);
});

test("an upstream that a key depends on is not deleted, and the refusal names the keys", async (t) => {
  const b = await bench(t);
  await add(b, { preset: "openai", credential: { name: "main", secret } });
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai" })).key.id);
  const some = ids.sort().slice(0, 5).join(", ");
  await assert.rejects(removeUpstream(b.admin, owner, { ref: "openai" }), {
    code: "conflict",
    message: `upstream openai cannot be deleted: 7 virtual keys depend on it (${some}, ...). Revoke them first`,
  });
  assert.equal(listUpstreams(b.admin, owner).upstreams[0].credentials.length, 1);
  b.store.do((tx) => tx.run("revoke", "UPDATE virtual_keys SET status = 'revoked', revoked_at = 1"));
  await removeUpstream(b.admin, owner, { ref: "openai" });
  assert.equal(b.published.at(-1)!.overrides, undefined); // it had none
});
