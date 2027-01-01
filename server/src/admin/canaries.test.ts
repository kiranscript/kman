import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start } from "../../testing/admin.ts";
import { recordCanaryUse } from "../store/canaries.ts";
import { parse } from "../token/token.ts";
import {
  createCanary, getCanary, keyLabel, listCanaries, resetCanary, updateCanary,
} from "./canaries.ts";
import { AdminError } from "./errors.ts";
import { createKey, CreateKeyRequest, getKey, KeyUpdate, listKeys, updateKey } from "./keys.ts";
import { disableKey, enableKey, revokeKey } from "./lifecycle.ts";
import { rotateKey } from "./rotation.ts";
import { Secret } from "./schema.ts";
import { updateSettings } from "./settings.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const hour = 60 * 60 * 1000;

async function codeOf(promise: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof promise === "function" ? promise() : promise);
    return "";
  } catch (err) {
    return err instanceof AdminError ? err.code : String(err);
  }
}

const canaryReq = (more: Partial<Parameters<typeof createCanary>[2]> = {}) => ({
  name: "", planted: "the deploy repo's .env", format: "", var: "", base_url: "", tags: [], ignore: [], ...more,
});

async function withUpstream(t: TestContext) {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "main", secret: new Secret("sk-real-secret-0123456789") } });
  return b;
}

test("a canary is a standard-format key with no credential and no expiry", async (t) => {
  const b = await bench(t);
  const created = await createCanary(b.admin, owner, canaryReq({ name: "decoy", tags: ["prod"], ignore: ["192.0.2.0/24"] }));
  const parsed = parse(created.secret);
  assert.equal(parsed.kind, "virtual key");
  if (parsed.kind === "virtual key") assert.equal(parsed.id, created.canary.id);
  assert.equal(created.canary.state, "armed");
  assert.equal(created.canary.fires, 0);
  assert.deepEqual(created.canary.ignore, ["192.0.2.0/24"]);
  assert.equal(b.published.at(-1)?.change.keys[0]?.credentialId, "");
  assert.equal(b.published.at(-1)?.change.keys[0]?.expiresAt, 0);

  const key = await getKey(b.admin, owner, { id: created.canary.id });
  assert.equal(key.kind, "canary");
  assert.equal(key.expires_at, 0);
  assert.equal(key.expired, false);
});

test("canary creation validates planted, format, var, base_url, name, tags and ignore list", async (t) => {
  const b = await bench(t);
  const bad: [string, Partial<Parameters<typeof createCanary>[2]>][] = [
    ["no place", { planted: "" }],
    ["blank place", { planted: "   " }],
    ["control char", { planted: "the .env\nsecond line" }],
    ["too long", { planted: "x".repeat(201) }],
    ["bad name", { name: "Not A Name" }],
    ["bad tag", { tags: ["Bad Tag"] }],
    ["bad format", { format: "yaml" }],
    ["bad var", { var: "open ai key" }],
    ["bad base url scheme", { base_url: "ftp://kman.example" }],
    ["base url without //", { base_url: "https:kman.example" }],
    ["base url cred", { base_url: "https://user:pw@kman.example/v1" }],
    ["base url empty @", { base_url: "https://@kman.example/v1" }],
    ["base url shell char", { base_url: "https://kman.example/$(id)" }],
    ["bad ignore", { ignore: ["not an address"] }],
    ["dup ignore", { ignore: ["192.0.2.1", "192.0.2.1"] }],
    ["v4 too wide", { ignore: ["10.0.0.0/8"] }],
    ["v6 too wide", { ignore: ["2001:db8::/16"] }],
    ["v4-in-v6 prefix", { ignore: ["::ffff:192.0.2.0/120"] }],
    ["too many ignore", { ignore: Array.from({ length: 101 }, (_, i) => `192.0.2.${i}`) }],
  ];
  for (const [label, more] of bad) {
    assert.equal(await codeOf(createCanary(b.admin, owner, canaryReq(more))), "invalid", label);
  }
  await createCanary(b.admin, owner, canaryReq({ name: "decoy" }));
  assert.equal(await codeOf(createCanary(b.admin, owner, canaryReq({ name: "decoy", planted: "y" }))), "conflict");
});

test("all four plant formats work, support var and base_url, and reveal nothing about the canary", async (t) => {
  const b = await bench(t);
  const cases: [format: string, base: string, check: (snippet: string, secret: string) => void][] = [
    ["env", "", (s, secret) => assert.equal(s, `OPENAI_API_KEY=${secret}\n`)],
    ["", "", (s, secret) => assert.equal(s, `OPENAI_API_KEY=${secret}\n`)],
    ["env", "https://kman.example/v1", (s, secret) => assert.equal(s, `OPENAI_BASE_URL=https://kman.example/v1\nOPENAI_API_KEY=${secret}\n`)],
    ["shell", "", (s, secret) => assert.equal(s, `export OPENAI_API_KEY=${secret}\n`)],
    ["shell", "https://kman.example/v1", (s, secret) => assert.equal(s, `export OPENAI_BASE_URL='https://kman.example/v1'\nexport OPENAI_API_KEY=${secret}\n`)],
    ["ci", "", (s, secret) => assert.equal(s, `gh secret set OPENAI_API_KEY --body ${secret}\n`)],
    ["ci", "https://kman.example/v1", (s, secret) => assert.equal(s, `gh variable set OPENAI_BASE_URL --body 'https://kman.example/v1'\ngh secret set OPENAI_API_KEY --body ${secret}\n`)],
    ["mcp", "https://kman.example/v1", (s, secret) => {
      assert.equal(s, JSON.stringify({ mcpServers: { openai: { env: { OPENAI_API_KEY: secret, OPENAI_BASE_URL: "https://kman.example/v1" } } } }, null, 2) + "\n");
    }],
    ["mcp", "", (s, secret) => {
      assert.ok(s.includes(`"OPENAI_API_KEY": "${secret}"`) && !s.includes("BASE_URL"));
    }],
  ];
  for (const [format, base_url, check] of cases) {
    const created = await createCanary(b.admin, owner, canaryReq({ planted: "the deploy repo", format, base_url, tags: ["honey"] }));
    check(created.snippet, created.secret);
    assert.equal(created.format, format || "env");
    for (const leak of ["canary", "decoy", "honey", "deploy", "planted"]) {
      assert.ok(!created.snippet.toLowerCase().includes(leak), `${format} leaked ${leak}: ${created.snippet}`);
    }
  }
  const anthropic = await createCanary(b.admin, owner, canaryReq({ var: "ANTHROPIC_API_KEY", format: "shell", base_url: "https://kman.example" }));
  assert.equal(anthropic.snippet, `export ANTHROPIC_BASE_URL='https://kman.example'\nexport ANTHROPIC_API_KEY=${anthropic.secret}\n`);
  const custom = await createCanary(b.admin, owner, canaryReq({ var: "MY_TOKEN", format: "env", base_url: "https://kman.example" }));
  assert.ok(custom.snippet.startsWith("MY_TOKEN_BASE_URL=https://kman.example\n"));
});

test("the canary secret never appears in lists, gets or the audit log", async (t) => {
  const b = await bench(t);
  const created = await createCanary(b.admin, owner, canaryReq({ name: "decoy" }));
  const leaks = (value: unknown) => {
    const text = JSON.stringify(value);
    return text.includes(created.secret) || text.includes(created.secret.slice(-12));
  };
  assert.equal(leaks(listCanaries(b.admin, owner)), false);
  assert.equal(leaks(getCanary(b.admin, owner, { id: created.canary.id })), false);
  assert.equal(leaks(b.audit()), false);
});

test("create, reset and update are audited; no-op reset and update write nothing; revoked canaries conflict", async (t) => {
  const b = await bench(t);
  const c = (await createCanary(b.admin, owner, canaryReq({ name: "decoy", planted: "the wiki" }))).canary;
  assert.equal((await resetCanary(b.admin, owner, { id: c.id })).state, "armed");
  assert.equal(b.audit().length, 1); // no-op reset wrote no audit entry

  b.store.do((tx) => recordCanaryUse(tx, c.id, start + hour, { address: "203.0.113.7", country: "DE", asn: 3320, asOrg: "DTAG", client: "curl/8" }));
  b.clock.now = start + 2 * hour;
  const reset = await resetCanary(b.admin, owner, { id: c.id });
  assert.equal(reset.state, "armed");
  assert.equal(reset.armed_at, start + 2 * hour);
  assert.equal(reset.fired_at, undefined);
  assert.equal(reset.last_fired_at, start + hour);
  assert.equal(reset.fires, 1);
  assert.equal(reset.last_use?.address_withheld, true);
  assert.equal(reset.last_use?.address, "");

  // Audit never includes the client IP even when expose_client_addresses is on.
  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  assert.equal(getCanary(b.admin, owner, { id: c.id }).last_use?.address, "203.0.113.7");
  const updated = await updateCanary(b.admin, owner, { id: c.id }, { planted: "the shared drive", tags: ["sec"], ignore: ["198.51.100.77/24", "::ffff:192.0.2.5"] });
  assert.deepEqual(updated.ignore, ["198.51.100.0/24", "192.0.2.5"]);
  assert.deepEqual(b.published.at(-1)?.change.keys[0]?.id, c.id);
  const auditCount = b.audit().length;
  await updateCanary(b.admin, owner, { id: c.id }, { planted: "the shared drive" });
  assert.equal(b.audit().length, auditCount);
  assert.ok(!JSON.stringify(b.audit()).includes("203.0.113.7"));
  assert.deepEqual(b.audit().filter((e) => e.targetKind === "canary").map((e) => e.action), ["canary.create", "canary.reset", "canary.update"]);
  assert.equal(await codeOf(updateCanary(b.admin, owner, { id: c.id }, {})), "invalid");

  await revokeKey(b.admin, owner, { id: c.id }, { incident_id: 0 });
  assert.equal(getCanary(b.admin, owner, { id: c.id }).state, "revoked");
  assert.equal(await codeOf(resetCanary(b.admin, owner, { id: c.id })), "conflict");
  assert.equal(await codeOf(updateCanary(b.admin, owner, { id: c.id }, { planted: "elsewhere" })), "conflict");
});

test("listKeys excludes canaries and key commands refuse them except revoke", async (t) => {
  const b = await withUpstream(t);
  await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "app", upstream: "openai", credential: "main" });
  const c = (await createCanary(b.admin, owner, canaryReq({ name: "decoy" }))).canary;

  assert.deepEqual((await listKeys(b.admin, owner, { name: "" })).keys.map((k) => k.name), ["app"]);
  assert.deepEqual((await listKeys(b.admin, owner, { name: "decoy" })).keys.map((k) => k.kind), ["canary"]);
  assert.equal(await codeOf(disableKey(b.admin, owner, { id: c.id }, { incident_id: 0 })), "conflict");
  assert.equal(await codeOf(enableKey(b.admin, owner, { id: c.id })), "conflict");
  assert.equal(await codeOf(rotateKey(b.admin, owner, { id: c.id }, { grace_seconds: 0, incident_id: 0 })), "conflict");
  assert.equal(await codeOf(updateKey(b.admin, owner, { id: c.id }, { ...KeyUpdate.codec.zero(), note: "hi" })), "conflict");
  await revokeKey(b.admin, owner, { id: c.id }, { incident_id: 0 });
  assert.equal(getCanary(b.admin, owner, { id: c.id }).state, "revoked");
});

test("keyLabel prefers name, truncates unnamed canary planted text at 60 runes, else id", () => {
  assert.equal(keyLabel("decoy", "the wiki", "cafe0001"), "decoy");
  assert.equal(keyLabel("", "the wiki", "cafe0001"), "the wiki");
  assert.equal(keyLabel("", "", "abcd1234"), "abcd1234");
  const long = "é".repeat(65);
  assert.equal(keyLabel("", long, "cafe0001"), `${"é".repeat(60)}…`);
});
