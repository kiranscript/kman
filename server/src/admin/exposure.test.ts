import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start } from "../../testing/admin.ts";
import { addEvents, dayMs } from "../store/events.ts";
import { createCanary } from "./canaries.ts";
import { getExposure } from "./exposure.ts";
import { createKey, CreateKeyRequest, updateKey } from "./keys.ts";
import { disableKey, revokeKey } from "./lifecycle.ts";
import { Secret } from "./schema.ts";
import { updateSettings } from "./settings.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

async function setup(t: TestContext) {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "main", secret: new Secret("sk-real-secret-0123456789") } });
  return b;
}

const makeEvent = (keyId: string, time: number, kind: "request" | "blocked", clientIP = "", unproven = false) => ({
  time, kind, keyId, unproven, rotatedAt: 0, clientIP, country: "", asn: 0, asOrg: "", client: "",
  upstreamId: "up_1", model: "", operation: "POST /v1/chat/completions", status: kind === "blocked" ? 403 : 200,
  blockedCode: kind === "blocked" ? "address_not_allowed" : "", latencyMs: 0, reqBytes: 0, respBytes: 0,
  tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0,
  costMicro: 0n, estimated: false, priority: false, canary: false,
});

test("open keys are reported with placeholder or forwarded networks when exposed", async (t) => {
  const b = await setup(t);
  const open = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "my-app", upstream: "openai", credential: "main" });
  await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "by-net", upstream: "openai", credential: "main", policy: '{"allowed_cidrs":["203.0.113.0/24"]}' });
  await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "by-country", upstream: "openai", credential: "main", policy: '{"allowed_countries":["DE"]}' });

  b.store.do((tx) => {
    addEvents(tx, [
      makeEvent(open.key.id, start, "request", "203.0.113.7"),
      makeEvent(open.key.id, start, "request", "198.51.100.9"),
      makeEvent(open.key.id, start, "request", "2001:db8:1:2::3"),
      makeEvent(open.key.id, start, "blocked", "192.0.2.44"),
      makeEvent(open.key.id, start, "blocked", "100.64.0.1", true),
    ]);
  });

  const hidden = getExposure(b.admin, owner);
  assert.equal(hidden.keys_checked, 3);
  assert.equal(hidden.findings.length, 1);
  assert.equal(hidden.findings[0].fix, 'Update key my-app policy in the dashboard or via PATCH /admin/v1/keys/my-app with policy {"allowed_cidrs":["<network/bits>"]}');

  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  const shown = getExposure(b.admin, owner);
  assert.equal(
    shown.findings[0].fix,
    'Update key my-app policy in the dashboard or via PATCH /admin/v1/keys/my-app with policy {"allowed_cidrs":["198.51.100.0/24","2001:db8:1:2::/64","203.0.113.0/24"]}',
  );
  assert.ok(shown.findings[0].message.includes("check that each is yours"));

  // >16 networks reverts to placeholder.
  b.store.do((tx) => {
    for (let i = 0; i < 17; i++) addEvents(tx, [makeEvent(open.key.id, start, "request", `10.0.${i}.1`)]);
  });
  assert.ok(getExposure(b.admin, owner).findings[0].fix.includes('["<network/bits>"]'));
});

test("never_expires, unused, and active non-canary filtering match Go", async (t) => {
  const b = await setup(t);
  const ttl = 300 * 86400;
  const old = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "old", upstream: "openai", credential: "main", policy: '{"allowed_cidrs":["203.0.113.0/24"]}' });
  b.store.do((tx) => tx.run("clear expiry", "UPDATE virtual_keys SET expires_at = NULL WHERE key_id = ?", old.key.id));
  assert.equal(getExposure(b.admin, owner).findings[0].fix, "Set an expiry (90d) for key old in the dashboard or via PATCH /admin/v1/keys/old");

  b.clock.now = start + 350 * dayMs;
  assert.equal(getExposure(b.admin, owner).findings[0].fix, "Set an expiry (15d) for key old in the dashboard or via PATCH /admin/v1/keys/old");
  b.clock.now = start + 400 * dayMs;
  assert.ok(getExposure(b.admin, owner).findings[0].fix.startsWith("Revoke key old"));

  await revokeKey(b.admin, owner, { id: old.key.id }, { incident_id: 0 });
  b.clock.now = start;
  const never = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "never-used", upstream: "openai", credential: "main", ttl_seconds: ttl, policy: '{"allowed_cidrs":["203.0.113.0/24"]}' });
  const stale = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "stale", upstream: "openai", credential: "main", ttl_seconds: ttl, policy: '{"allowed_cidrs":["203.0.113.0/24"]}' });
  const busy = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "busy", upstream: "openai", credential: "main", ttl_seconds: ttl, policy: '{"allowed_cidrs":["203.0.113.0/24"]}' });
  const disabled = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "down", upstream: "openai", credential: "main", ttl_seconds: ttl });
  await disableKey(b.admin, owner, { id: disabled.key.id }, { incident_id: 0 });
  await createCanary(b.admin, owner, { name: "decoy", planted: "wiki", format: "", var: "", base_url: "", tags: [], ignore: [] });

  const { hourMs } = await import("../store/events.ts");
  b.clock.now = start + 45 * dayMs;
  // No usage_hourly yet -> never-used key is not reported unused.
  assert.deepEqual(getExposure(b.admin, owner).findings, []);
  b.store.do((tx) => {
    addEvents(tx, [
      makeEvent(stale.key.id, start + 5 * dayMs, "request"),
      makeEvent(stale.key.id, start + 44 * dayMs, "blocked"),
      makeEvent(busy.key.id, start + 40 * dayMs, "request"),
    ]);
  });
  const got = getExposure(b.admin, owner);
  assert.equal(got.keys_checked, 3);
  const rules = new Map(got.findings.map((f) => [f.key_id, f]));
  assert.equal(rules.get(never.key.id)?.rule, "unused");
  assert.equal(rules.get(never.key.id)?.last_used_at, undefined);
  assert.equal(rules.get(stale.key.id)?.rule, "unused");
  assert.equal(rules.get(stale.key.id)?.last_used_at, Math.floor((start + 5 * dayMs) / hourMs) * hourMs);
  assert.equal(rules.has(busy.key.id), false);

  await updateKey(b.admin, owner, { id: never.key.id }, { policy: '{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":5000000}', if_revision: never.key.revision });
  assert.equal(getExposure(b.admin, owner).keys_checked, 3);
});

test("open key fix preserves existing policy fields sorted and unescaped", async (t) => {
  const b = await setup(t);
  const k = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), upstream: "openai", credential: "main", policy: '{"daily_cap_micro":5000000}' });
  const fix = getExposure(b.admin, owner).findings[0].fix;
  assert.equal(
    fix,
    `Update key ${k.key.id} policy in the dashboard or via PATCH /admin/v1/keys/${k.key.id} with policy {"allowed_cidrs":["<network/bits>"],"daily_cap_micro":5000000}`,
  );
});
