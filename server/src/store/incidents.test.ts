import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { appendAudit, auditEntriesForIncident } from "./audit.ts";
import { createCanary } from "./canaries.ts";
import { createCredential } from "./credentials.ts";
import { createDataKey } from "./datakeys.ts";
import { StoreError } from "./errors.ts";
import {
  addDetection, countDetections, createIncident, encodeEvidence, expirableIncidents, incidentById, incidentRules,
  listDetections, listIncidents, newestDetections, severityRank, unresolvedIncident, updateIncident, type Incident, type Severity,
} from "./incidents.ts";
import { createKey } from "./keys.ts";
import { Store } from "./store.ts";
import { createUpstream } from "./upstreams.ts";

const now = Date.UTC(2026, 11, 1);
const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const hash = new Uint8Array(32).fill(5);

function withKeys(t: TestContext): Store {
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
    createKey(tx, { id: "cafe0001", name: "decoy", credentialId: "", kind: "canary", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: 0, createdAt: now }, hash);
    createCanary(tx, { keyId: "cafe0001", planted: "the .env", ignoreJSON: "[]", armedAt: now });
    createKey(tx, { id: "abcd1234", name: "app", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: now + day, createdAt: now }, hash);
    createKey(tx, { id: "beef5678", name: "batch", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: now + day, createdAt: now }, hash);
  });
  return store;
}

const newIncident = (keyId: string, severity: Severity, rule: string, at: number) => ({
  keyId, severity, rulesJSON: `["${rule}"]`, detections: 1, openedAt: at, lastFiredAt: at,
});

test("an incident opens open and reads back", (t) => {
  const store = withKeys(t);
  store.do((tx) => {
    const created = createIncident(tx, newIncident("abcd1234", "high", "new_country", now));
    assert.equal(created.id, 1);
    assert.equal(created.state, "open");
    assert.equal(created.severity, "high");
    assert.equal(created.alertedSeverity, "");
    assert.ok(created.generation > 0);
    assert.equal(created.openedAt, now);
    assert.equal(created.lastFiredAt, now);
    assert.equal(created.detections, 1);
    assert.equal(created.resolvedAt, 0);
    assert.equal(created.resolution, "");
    assert.deepEqual(incidentById(tx, created.id), created);
    assert.deepEqual(incidentRules(created), ["new_country"]);
    assert.equal(unresolvedIncident(tx, "abcd1234").id, created.id);
    assert.throws(() => unresolvedIncident(tx, "beef5678"), (err: unknown) => err instanceof StoreError && err.problem === "not_found");
    assert.throws(() => incidentById(tx, 99), (err: unknown) => err instanceof StoreError && err.problem === "not_found");
  });
});

test("a key has one unresolved incident", (t) => {
  const store = withKeys(t);
  store.do((tx) => {
    let first = createIncident(tx, newIncident("abcd1234", "low", "r", now));
    assert.throws(() => createIncident(tx, newIncident("abcd1234", "high", "r2", now)), (err: unknown) => err instanceof StoreError && err.problem === "conflict");
    createIncident(tx, newIncident("beef5678", "low", "r", now));

    first = updateIncident(tx, { ...first, state: "acknowledged", acknowledgedAt: now, acknowledgedBy: "owner" });
    assert.throws(() => createIncident(tx, newIncident("abcd1234", "high", "r2", now)), (err: unknown) => err instanceof StoreError && err.problem === "conflict");

    updateIncident(tx, { ...first, state: "resolved", resolution: "confirmed", resolvedAt: now, resolvedBy: "owner" });
    const next = createIncident(tx, newIncident("abcd1234", "high", "r2", now));
    assert.notEqual(next.id, first.id);
  });
});

test("incidents list newest first and filter", (t) => {
  const store = withKeys(t);
  const ids: number[] = [];
  store.do((tx) => {
    const a = createIncident(tx, newIncident("abcd1234", "low", "r", now));
    updateIncident(tx, { ...a, state: "resolved", resolution: "expired", resolvedAt: now, resolvedBy: "system:detect" });
    const b = createIncident(tx, newIncident("abcd1234", "high", "r", now + minute));
    const c = createIncident(tx, newIncident("beef5678", "medium", "r", now + 2 * minute));
    ids.push(a.id, b.id, c.id);
  });
  store.do((tx) => {
    const all = listIncidents(tx);
    assert.deepEqual(all.map((i) => i.id), [ids[2], ids[1], ids[0]]);
    assert.deepEqual(listIncidents(tx, { unresolvedOnly: true }).map((i) => i.id), [ids[2], ids[1]]);
    assert.deepEqual(listIncidents(tx, { keyId: "abcd1234" }).map((i) => i.id), [ids[1], ids[0]]);
    assert.deepEqual(listIncidents(tx, { before: ids[2], limit: 1 }).map((i) => i.id), [ids[1]]);
  });
});

test("only an unacknowledged quiet incident below critical can expire", (t) => {
  const store = withKeys(t);
  const old = now - 8 * day;
  store.do((tx) => {
    const mk = (keyId: string, severity: Severity, mutate?: (i: Incident) => Incident) => {
      const i = createIncident(tx, newIncident(keyId, severity, "r", old));
      return mutate ? updateIncident(tx, mutate(i)).id : i.id;
    };
    const plain = mk("abcd1234", "high");
    mk("beef5678", "high", (i) => ({ ...i, state: "acknowledged", acknowledgedAt: old, acknowledgedBy: "owner" }));
    mk("cafe0001", "critical");
    assert.deepEqual(expirableIncidents(tx, now - 7 * day, 10).map((i) => i.id), [plain]);
    assert.deepEqual(expirableIncidents(tx, old - hour, 10), []);
  });
});

test("detections are recorded in order and require an incident", (t) => {
  const store = withKeys(t);
  store.do((tx) => {
    const inc = createIncident(tx, newIncident("abcd1234", "medium", "new_asn", now));
    const a = addDetection(tx, { incidentId: inc.id, keyId: "abcd1234", at: now, rule: "new_asn", severity: "medium", evidenceJSON: '{"country":"DE"}' });
    const b = addDetection(tx, { incidentId: inc.id, keyId: "abcd1234", at: now + minute, rule: "new_country", severity: "high", evidenceJSON: "{}" });
    assert.ok(a.id > 0 && b.id > a.id);
    assert.deepEqual(listDetections(tx, inc.id, 10), [a, b]);
    assert.deepEqual(listDetections(tx, inc.id, 1), [a]);
    assert.deepEqual(newestDetections(tx, inc.id, 1), [b]);
    assert.equal(countDetections(tx, inc.id, 10), 2);
    assert.equal(countDetections(tx, inc.id, 1), 1);
    assert.throws(() => addDetection(tx, { incidentId: 99, keyId: "abcd1234", at: now, rule: "r", severity: "low", evidenceJSON: "{}" }));
  });
});

test("audit entries of an incident are its timeline", (t) => {
  const store = withKeys(t);
  store.do((tx) => {
    const entries = [
      { ts: now, actor: "system:detect", action: "incident.open", targetKind: "incident", targetId: "1", incidentId: 1, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" },
      { ts: now, actor: "owner", action: "key.disable", targetKind: "key", targetId: "abcd1234", incidentId: 1, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" },
      { ts: now, actor: "owner", action: "key.disable", targetKind: "key", targetId: "beef5678", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" },
      { ts: now, actor: "owner", action: "incident.resolve", targetKind: "incident", targetId: "2", incidentId: 2, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" },
    ];
    for (const entry of entries) appendAudit(tx, entry);
    assert.deepEqual(auditEntriesForIncident(tx, 1).map((e) => e.action), ["incident.open", "key.disable"]);
  });
});

test("severities rank low to critical and evidence omits empty values", () => {
  const order: Severity[] = ["low", "medium", "high", "critical"];
  for (let i = 1; i < order.length; i++) assert.ok(severityRank(order[i - 1]) < severityRank(order[i]));
  assert.equal(severityRank("urgent"), 0);
  assert.equal(severityRank(""), 0);
  assert.equal(severityRank("toString"), 0);
  assert.equal(encodeEvidence({ address: "203.0.113.7", country: "DE", asn: 0, client: "" }), '{"address":"203.0.113.7","country":"DE"}');
});
