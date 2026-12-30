import assert from "node:assert/strict";
import { test } from "node:test";
import { appendAudit } from "../store/audit.ts";
import { createIncident, listDetections, unresolvedIncident, updateIncident } from "../store/incidents.ts";
import { keyById, updateKey } from "../store/keys.ts";
import { createKnownSource } from "../store/knownsources.ts";
import { maxPlacesPerKind, placesOf } from "../store/places.ts";
import { detectEvent as event, detectRig as newRig, detectStart as t0 } from "../../testing/detect.ts";
import { ruleRetiredSecret } from "./incidents.ts";
import { maxRetiredPerKeyPerBatch } from "./retired.ts";

const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const afterLearning = t0 + 7 * day + minute;

const elsewhere = (at: number, overrides = {}) =>
  event(at, {
    kind: "blocked", status: 401, blockedCode: "invalid_key", unproven: true,
    country: "DE", asn: 64999, asOrg: "Elsewhere Net", client: "curl/8", clientIP: "203.0.113.9",
    ...overrides,
  });

test("unproven request without working secret neither raises a location rule nor teaches a place", (t) => {
  const r = newRig(t);
  r.learned();
  r.write(elsewhere(afterLearning), elsewhere(afterLearning + 1000));
  assert.equal(r.alerts.queued.length, 0);
  const de = r.store.do((tx) => placesOf(tx, "abcd1234", "country")).find((p) => p.value === "DE")!;
  assert.deepEqual([de.count, de.blocked, de.unproven], [0, 2, 2]);

  r.write(elsewhere(afterLearning + minute, { kind: "request", status: 200, blockedCode: "", unproven: false }));
  assert.equal(r.alerts.queued.length, 1);
  const rules = JSON.parse(r.alerts.queued[0].incident.rulesJSON) as string[];
  for (const want of ["new_country", "new_asn", "new_network", "new_client"]) assert.ok(rules.includes(want), rules.join(","));
});

test("unproven flood does not exhaust the key's place limit", (t) => {
  const r = newRig(t);
  r.learned();
  const flood = Array.from({ length: maxPlacesPerKind + 5 }, (_, i) =>
    elsewhere(afterLearning, { clientIP: `10.${(i >> 8) & 255}.${i & 255}.1`, client: `c${i}/1` }),
  );
  r.write(...flood);
  assert.ok(r.store.do((tx) => placesOf(tx, "abcd1234", "client")).length <= maxPlacesPerKind + 2);
  r.write(event(afterLearning + hour, { client: "thief/1" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.queued[0].det.rule, "new_client");
});

test("rotated-out secret raises high retired_secret even during learning and is never silenced by known sources", (t) => {
  const r = newRig(t);
  r.store.do((tx) => {
    createKnownSource(tx, { scope: "", kind: "cidr", value: "203.0.113.0/24", label: "net", createdBy: "owner", createdAt: t0 });
    createKnownSource(tx, { scope: "", kind: "country", value: "DE", label: "country", createdBy: "owner", createdAt: t0 });
    createKnownSource(tx, { scope: "", kind: "asn", value: "64999", label: "asn", createdBy: "owner", createdAt: t0 });
    createKnownSource(tx, { scope: "", kind: "client", value: "curl/8", label: "client", createdBy: "owner", createdAt: t0 });
  });
  const rotated = t0 - hour;
  r.write(elsewhere(t0, { rotatedAt: rotated }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.queued[0].det.rule, ruleRetiredSecret);
  assert.equal(r.alerts.queued[0].det.severity, "high");
  const ev = r.alerts.queued[0].det.evidenceJSON;
  for (const want of ['"country":"DE"', '"client":"curl/8"', '"address":"203.0.113.9"', "rotated out on 2026-", "invalid_key"]) {
    assert.ok(ev.includes(want), `${ev} lacks ${want}`);
  }
  r.write(elsewhere(t0 + minute, { rotatedAt: rotated }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.wakes, 1);
});

test("retired secret of a rotation that answered an incident escalates to critical", (t) => {
  const r = newRig(t);
  const answered = t0 - 2 * hour;
  const routine = t0 - hour;
  r.store.do((tx) => {
    const inc = createIncident(tx, { keyId: "abcd1234", severity: "high", rulesJSON: '["new_country"]', detections: 1, openedAt: answered, lastFiredAt: answered });
    updateIncident(tx, { ...inc, state: "resolved", resolution: "confirmed", resolvedAt: answered, resolvedBy: "owner" });
    appendAudit(tx, { ts: answered, actor: "owner", action: "key.rotate", targetKind: "key", targetId: "abcd1234", incidentId: inc.id, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" });
    appendAudit(tx, { ts: routine, actor: "owner", action: "key.rotate", targetKind: "key", targetId: "abcd1234", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" });
  });
  r.write(elsewhere(t0, { rotatedAt: routine }));
  r.write(elsewhere(t0 + 1000, { rotatedAt: answered }));
  assert.equal(r.alerts.queued.length, 2);
  assert.equal(r.alerts.queued[0].det.severity, "high");
  assert.equal(r.alerts.queued[1].det.severity, "critical");
  assert.equal(r.alerts.queued[1].change, "escalated");
  assert.ok(r.alerts.queued[1].det.evidenceJSON.includes("answered incident 1"));
});

test("retired secret burst is bounded per batch and can be disabled in policy", (t) => {
  const r = newRig(t);
  const burst = Array.from({ length: 500 }, (_, i) => elsewhere(t0 + i, { rotatedAt: t0 - hour, clientIP: `10.${(i >> 8) & 255}.${i & 255}.1` }));
  r.write(...burst);
  assert.equal(r.alerts.queued.length, 1);
  const inc = r.store.do((tx) => unresolvedIncident(tx, "abcd1234"));
  assert.equal(inc.detections, 500);
  assert.equal(inc.lastFiredAt, t0 + 499);
  assert.ok(r.store.do((tx) => listDetections(tx, inc.id, 1000)).length <= maxRetiredPerKeyPerBatch);

  const off = newRig(t);
  off.store.do((tx) => {
    const k = keyById(tx, "abcd1234");
    updateKey(tx, { ...k, policyJSON: '{"detect":{"retired_secret":false}}' });
  });
  off.write(elsewhere(t0, { rotatedAt: t0 - hour }));
  assert.equal(off.alerts.queued.length, 0);
});
