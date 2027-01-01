import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { StoreError } from "./errors.ts";
import { addEvents, firstUsageHour, hourMs, lastUsed } from "./events.ts";
import {
  countKnownSources, createKnownSource, deleteKnownSource, knownSourceById, knownSourcesFor, listKnownSources, names,
} from "./knownsources.ts";
import { learningStart, usualPlaces } from "./places.ts";
import { defaultLearningPeriodMs, learningPeriod, putSetting, settingLearningPeriod } from "./settings.ts";
import { Store } from "./store.ts";

const start = Date.UTC(2026, 10, 1, 9, 0, 0);

function open(t: TestContext) {
  const store = Store.open(tempDir(t), start);
  t.after(() => store.close());
  return store;
}

test("known sources CRUD, ordering, scoping, uniqueness, and names matching", (t) => {
  const store = open(t);
  store.do((tx) => {
    const wide = createKnownSource(tx, { scope: "", kind: "cidr", value: "203.0.113.0/24", label: "CI", createdBy: "owner", createdAt: start });
    const k1 = createKnownSource(tx, { scope: "keyA0001", kind: "asn", value: "3320", label: "DTAG", createdBy: "owner", createdAt: start + 1000 });
    const k2 = createKnownSource(tx, { scope: "keyB0002", kind: "country", value: "DE", label: "Berlin", createdBy: "owner", createdAt: start + 2000 });
    assert.ok(wide.id > 0 && wide.generation > 0);
    assert.deepEqual(knownSourceById(tx, wide.id), wide);
    assert.deepEqual(listKnownSources(tx).map((s) => s.id), [wide.id, k1.id, k2.id]);
    assert.deepEqual(knownSourcesFor(tx, "keyA0001").map((s) => s.id), [wide.id, k1.id]);
    assert.equal(countKnownSources(tx, ""), 1);
    assert.equal(countKnownSources(tx, "keyA0001"), 1);
    assert.equal(countKnownSources(tx, "missing"), 0);

    assert.throws(
      () => createKnownSource(tx, { scope: "", kind: "cidr", value: "203.0.113.0/24", label: "dup", createdBy: "owner", createdAt: start }),
      (err: unknown) => err instanceof StoreError && err.problem === "conflict",
    );

    assert.equal(names(wide, "network", "203.0.113.9"), true);
    assert.equal(names(wide, "network", "203.0.113.0/25"), true);
    assert.equal(names(wide, "network", "203.0.0.0/16"), false);
    assert.equal(names(wide, "network", ""), false);
    assert.equal(names(k1, "asn", "3320"), true);
    assert.equal(names(k2, "country", "DE"), true);

    deleteKnownSource(tx, wide.id);
    assert.throws(() => knownSourceById(tx, wide.id), (err: unknown) => err instanceof StoreError && err.problem === "not_found");
    assert.throws(() => deleteKnownSource(tx, wide.id), (err: unknown) => err instanceof StoreError && err.problem === "not_found");
  });
});

test("learningPeriod reads default, valid seconds, and rejects invalid stored JSON", (t) => {
  const store = open(t);
  assert.equal(store.do(learningPeriod), defaultLearningPeriodMs);
  store.do((tx) => putSetting(tx, settingLearningPeriod, "3600", start));
  assert.equal(store.do(learningPeriod), 3_600_000);
  store.do((tx) => putSetting(tx, settingLearningPeriod, "0", start));
  assert.equal(store.do(learningPeriod), 0);
  for (const bad of ["-1", '"3d"', "1.5", "1 2", "{}"]) {
    store.do((tx) => putSetting(tx, settingLearningPeriod, bad, start));
    assert.throws(() => store.do(learningPeriod), /learning_period setting holds/);
  }
});

test("usualPlaces, learningStart, firstUsageHour, and lastUsed reflect forwarded events", (t) => {
  const store = open(t);
  assert.equal(store.do(firstUsageHour), undefined);
  assert.equal(store.do(lastUsed).size, 0);
  assert.equal(store.do((tx) => learningStart(tx, "k1")), undefined);

  const base = {
    keyId: "k1", unproven: false, rotatedAt: 0, clientIP: "198.51.100.7", country: "US", asn: 64500, asOrg: "Ex", client: "curl/8",
    upstreamId: "up_1", model: "m", operation: "GET /v1/models", status: 200, blockedCode: "", latencyMs: 1, reqBytes: 1, respBytes: 1,
    tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0, costMicro: 0n, estimated: false, priority: false, canary: false,
  };
  store.do((tx) => {
    addEvents(tx, [
      { ...base, kind: "blocked", status: 403, blockedCode: "address_not_allowed", time: start, country: "ZZ" },
      { ...base, kind: "request", time: start + hourMs, country: "US" },
      { ...base, kind: "request", time: start + hourMs + 1, country: "US" },
      { ...base, kind: "request", time: start + hourMs + 2, country: "FR" },
      { ...base, kind: "request", time: start + 2 * hourMs, country: "DE" },
      { ...base, kind: "request", time: start + 3 * hourMs, country: "GB" },
    ]);
  });

  assert.equal(store.do((tx) => learningStart(tx, "k1")), start + hourMs);
  assert.equal(store.do(firstUsageHour), start);
  assert.equal(store.do(lastUsed).get("k1"), start + 3 * hourMs);

  const cut = store.do((tx) => usualPlaces(tx, "k1", "country", ["GB"], start + 2 * hourMs, 3));
  assert.equal(cut.total, 3);
  assert.deepEqual(cut.places.map((p) => [p.value, p.count]), [["US", 2], ["DE", 1], ["FR", 1]]);

  const limited = store.do((tx) => usualPlaces(tx, "k1", "country", [], 0, 2));
  assert.equal(limited.total, 4);
  assert.deepEqual(limited.places.map((p) => p.value), ["US", "GB"]);
});
