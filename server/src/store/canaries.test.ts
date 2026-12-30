import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { canaryById, createCanary, isIgnored, listCanaries, recordCanaryUse, resetCanary, updateCanary } from "./canaries.ts";
import { createCredential } from "./credentials.ts";
import { createDataKey } from "./datakeys.ts";
import { StoreError } from "./errors.ts";
import { createKey } from "./keys.ts";
import { Store } from "./store.ts";
import { createUpstream } from "./upstreams.ts";

const now = Date.UTC(2026, 11, 1);
const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
const hash = new Uint8Array(32).fill(7);

function withCanary(t: TestContext): Store {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  store.do((tx) => {
    createDataKey(tx, { id: "dk_1", nonce: new Uint8Array(12), wrapped: new Uint8Array(32), fingerprint: "fp" }, now);
    const upstream = createUpstream(tx, {
      name: "openai", preset: "openai", presetVersion: 1, profile: "openai", host: "api.openai.com", port: 443, tls: true,
      serverName: "", pathAllowlistJSON: "[]", injectUsage: true, authJSON: "{}", sdkEnv: "", sdkBasePath: "", priceMultiplierPPM: 1_000_000, createdAt: now,
    });
    createCredential(tx, {
      id: "cr_1", upstreamId: upstream.id, name: "main", ciphertext: new Uint8Array(1), nonce: new Uint8Array(12), dataKeyId: "dk_1", last4: "6789", createdAt: now,
    });
    createKey(tx, {
      id: "cafe0001", name: "decoy", credentialId: "", kind: "canary", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: 0, createdAt: now,
    }, hash);
    createCanary(tx, { keyId: "cafe0001", planted: "the deploy repo's .env", ignoreJSON: '["192.0.2.0/24"]', armedAt: now });
  });
  return store;
}

test("a canary reads back armed", (t) => {
  const store = withCanary(t);
  store.do((tx) => {
    const got = canaryById(tx, "cafe0001");
    assert.deepEqual(got, {
      keyId: "cafe0001", planted: "the deploy repo's .env", ignoreJSON: '["192.0.2.0/24"]', armedAt: now, firedAt: 0, lastFiredAt: 0, fires: 0,
      last: { address: "", country: "", asn: 0, asOrg: "", client: "" },
    });
    assert.deepEqual(listCanaries(tx), [got]);
  });
});

test("a canary needs a canary key", (t) => {
  const store = withCanary(t);
  store.do((tx) => {
    createKey(tx, {
      id: "abcd1234", name: "app", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: now + hour, createdAt: now,
    }, hash);
    assert.throws(
      () => createCanary(tx, { keyId: "abcd1234", planted: "x", ignoreJSON: "[]", armedAt: now }),
      (err: unknown) => err instanceof StoreError && err.problem === "conflict",
    );
    assert.throws(
      () => canaryById(tx, "abcd1234"),
      (err: unknown) => err instanceof StoreError && err.problem === "not_found",
    );
  });
});

test("the first use of an armed canary fires it", (t) => {
  const store = withCanary(t);
  const use = { address: "203.0.113.7", country: "DE", asn: 3320, asOrg: "Deutsche Telekom", client: "curl/8" };
  const t1 = now + hour;
  store.do((tx) => {
    const first = recordCanaryUse(tx, "cafe0001", t1, use);
    assert.equal(first.first, true);
    assert.equal(first.canary.firedAt, t1);
    assert.equal(first.canary.lastFiredAt, t1);
    assert.equal(first.canary.fires, 1);
    assert.deepEqual(first.canary.last, use);

    const later = { address: "2001:db8::1", country: "FR", asn: 12322, asOrg: "Free", client: "none" };
    const t2 = t1 + minute;
    const second = recordCanaryUse(tx, "cafe0001", t2, later);
    assert.equal(second.first, false);
    assert.equal(second.canary.firedAt, t1);
    assert.equal(second.canary.lastFiredAt, t2);
    assert.equal(second.canary.fires, 2);
    assert.deepEqual(second.canary.last, later);

    const mapped = recordCanaryUse(tx, "cafe0001", t2 + minute, { address: "::ffff:198.51.100.2", country: "", asn: 0, asOrg: "", client: "" });
    assert.equal(mapped.canary.last.address, "198.51.100.2");
  });
});

test("resetting a canary arms it again and keeps its history", (t) => {
  const store = withCanary(t);
  const [t1, t2] = [now + hour, now + 2 * hour];
  store.do((tx) => {
    assert.equal(resetCanary(tx, "cafe0001", t1).changed, false);
    recordCanaryUse(tx, "cafe0001", t1, { address: "", country: "DE", asn: 0, asOrg: "", client: "" });
    const { changed, canary } = resetCanary(tx, "cafe0001", t2);
    assert.equal(changed, true);
    assert.equal(canary.firedAt, 0);
    assert.equal(canary.armedAt, t2);
    assert.equal(canary.lastFiredAt, t1);
    assert.equal(canary.fires, 1);
    assert.equal(canary.last.country, "DE");

    const refired = recordCanaryUse(tx, "cafe0001", t2 + 1000, { address: "", country: "", asn: 0, asOrg: "", client: "" });
    assert.equal(refired.first, true);
  });
});

test("updating a canary changes where it was planted and its ignore list", (t) => {
  const store = withCanary(t);
  store.do((tx) => {
    const updated = updateCanary(tx, "cafe0001", "the wiki", '["198.51.100.7"]');
    assert.equal(updated.planted, "the wiki");
    assert.equal(updated.ignoreJSON, '["198.51.100.7"]');
    assert.throws(
      () => updateCanary(tx, "nokey000", "x", "[]"),
      (err: unknown) => err instanceof StoreError && err.problem === "not_found",
    );
  });
});

test("a canary ignores the addresses on its list and fails loud on unreadable lists", () => {
  const canary = { ignoreJSON: '["192.0.2.0/24", "198.51.100.7", "2001:db8::/32"]' };
  const cases: [string, boolean][] = [
    ["192.0.2.99", true],
    ["192.0.3.1", false],
    ["198.51.100.7", true],
    ["198.51.100.8", false],
    ["2001:db8:abcd::1", true],
    ["2001:db9::1", false],
    ["::ffff:192.0.2.5", true],
    ["::ffff:203.0.113.5", false],
    ["", false],
    ["fe80::1%eth0", false],
  ];
  for (const [addr, want] of cases) assert.equal(isIgnored(canary, addr), want, addr);
  assert.equal(isIgnored({ ignoreJSON: "[]" }, "192.0.2.1"), false);
  assert.equal(isIgnored({ ignoreJSON: "not json" }, "192.0.2.1"), false);
  assert.equal(isIgnored({ ignoreJSON: "{}" }, "192.0.2.1"), false);
});
