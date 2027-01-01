import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { auditEntriesForIncident } from "../store/audit.ts";
import { createCanary } from "../store/canaries.ts";
import { createCredential } from "../store/credentials.ts";
import { createDataKey } from "../store/datakeys.ts";
import {
  incidentById, listDetections, listIncidents, updateIncident,
  type Detection, type Incident, type Severity,
} from "../store/incidents.ts";
import { createKey } from "../store/keys.ts";
import type { KnownSource } from "../store/knownsources.ts";
import type { PlaceKind } from "../store/places.ts";
import { Store } from "../store/store.ts";
import { createUpstream } from "../store/upstreams.ts";
import { textLogger } from "../token/log.ts";
import {
  actor, defaultExpireAfterMs, Engine, isQuiet, matchKnownPlace, maxDetectionsPerIncident,
  type DetectionInput, type Origin,
} from "./incidents.ts";

const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const hash = new Uint8Array(32).fill(3);

function newRig(t: TestContext, options: { alerter?: boolean; failAlert?: Error; sweepEveryMs?: number } = {}) {
  const store = Store.open(tempDir(t), t0);
  t.after(() => store.close());
  store.do((tx) => {
    createDataKey(tx, { id: "dek_1", nonce: new Uint8Array(12), wrapped: new Uint8Array(32), fingerprint: "fp" }, t0);
    const up = createUpstream(tx, {
      name: "openai", preset: "openai", presetVersion: 1, profile: "openai", host: "api.openai.com", port: 443, tls: true,
      serverName: "", pathAllowlistJSON: "[]", injectUsage: true, authJSON: "{}", sdkEnv: "", sdkBasePath: "", priceMultiplierPPM: 1_000_000, createdAt: t0,
    });
    createCredential(tx, { id: "cr_1", upstreamId: up.id, name: "main", ciphertext: new Uint8Array(1), nonce: new Uint8Array(12), dataKeyId: "dek_1", last4: "1234", createdAt: t0 });
    createKey(tx, { id: "abcd1234", name: "app", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: t0 + day, createdAt: t0 }, hash);
    createKey(tx, { id: "beef5678", name: "batch", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: t0 + day, createdAt: t0 }, hash);
    createKey(tx, { id: "cafe0001", name: "decoy", credentialId: "", kind: "canary", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: 0, createdAt: t0 }, hash);
    createCanary(tx, { keyId: "cafe0001", planted: "the .env", ignoreJSON: "[]", armedAt: t0 });
  });
  let now = t0;
  let wakes = 0;
  const alerted: { change: string; inc: Incident; det: Detection }[] = [];
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), () => now);
  const alerts = options.alerter === false ? undefined : {
    alertIncident: (_tx: unknown, change: "opened" | "escalated", inc: Incident, det: Detection) => {
      if (options.failAlert) throw options.failAlert;
      alerted.push({ change, inc, det });
    },
    wake: () => {
      wakes++;
    },
  };
  const engine = new Engine({ store, now: () => now, alerts, log, sweepEveryMs: options.sweepEveryMs });
  return {
    store,
    engine,
    alerted,
    logged,
    get wakes() { return wakes; },
    get now() { return now; },
    set now(ms: number) { now = ms; },
    incident: (id: number) => store.do((tx) => incidentById(tx, id)),
    detections: (id: number) => store.do((tx) => listDetections(tx, id, 10_000)),
    audit: (id: number) => store.do((tx) => auditEntriesForIncident(tx, id)),
    update: (id: number, fn: (i: Incident) => Incident) => store.do((tx) => updateIncident(tx, fn(incidentById(tx, id)))),
  };
}

const det = (keyId: string, rule: string, severity: Severity, more: Partial<DetectionInput> = {}): DetectionInput => ({
  keyId, rule, severity, evidence: { address: "203.0.113.7", country: "DE", asn: 3320 }, ...more,
});

test("a detection opens an incident and alerts", (t) => {
  const r = newRig(t);
  const out = r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  assert.equal(out.change, "opened");
  assert.equal(out.incident.id, 1);
  assert.equal(out.incident.state, "open");
  assert.equal(out.incident.severity, "medium");
  assert.equal(out.incident.alertedSeverity, "medium");
  assert.equal(out.incident.detections, 1);
  assert.equal(out.incident.openedAt, t0);
  assert.equal(r.alerted.length, 1);
  assert.equal(r.alerted[0].change, "opened");
  assert.equal(r.alerted[0].inc.id, 1);
  assert.equal(r.alerted[0].det.rule, "new_country");
  assert.equal(r.wakes, 1);
  assert.equal(r.logged.length, 1);
  assert.match(r.logged[0], /msg="incident opened"/);
  assert.ok(!r.logged[0].includes("203.0.113.7"));
  const ds = r.detections(1);
  assert.equal(ds.length, 1);
  const ev = JSON.parse(ds[0].evidenceJSON) as { country: string; asn: number };
  assert.deepEqual([ev.country, ev.asn], ["DE", 3320]);
  const es = r.audit(1);
  assert.equal(es.length, 1);
  assert.deepEqual([es[0].action, es[0].actor, es[0].targetKind, es[0].targetId], ["incident.open", actor, "incident", "1"]);
});

test("a repeat of the same rule only counts and never alerts", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  r.now = t0 + 10 * minute;
  const out = r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  assert.equal(out.change, "repeated");
  assert.equal(out.incident.detections, 2);
  assert.equal(out.incident.lastFiredAt, r.now);
  assert.equal(r.alerted.length, 1);
  assert.equal(r.audit(1).length, 1);
  assert.equal(r.wakes, 1);
});

test("a higher severity escalates and alerts", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  r.now = t0 + minute;
  const out = r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  assert.equal(out.change, "escalated");
  assert.equal(out.incident.severity, "high");
  assert.equal(out.incident.alertedSeverity, "high");
  assert.equal(r.alerted.length, 2);
  assert.equal(r.alerted[1].change, "escalated");
  assert.deepEqual(r.audit(1).map((e) => e.action), ["incident.open", "incident.escalate"]);
});

test("a new rule escalates even at a lower severity", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  r.now = t0 + minute;
  const out = r.engine.raiseNow(det("abcd1234", "new_asn", "medium"));
  assert.equal(out.change, "escalated");
  assert.equal(out.incident.severity, "high");
  assert.deepEqual(JSON.parse(out.incident.rulesJSON), ["new_country", "new_asn"]);
  r.now = t0 + 2 * minute;
  assert.equal(r.engine.raiseNow(det("abcd1234", "new_asn", "low")).change, "repeated");
});

test("one incident per key and each key has its own", (t) => {
  const r = newRig(t);
  const a = r.engine.raiseNow(det("abcd1234", "r1", "low"));
  const b = r.engine.raiseNow(det("beef5678", "r1", "low"));
  const a2 = r.engine.raiseNow(det("abcd1234", "r2", "low"));
  assert.notEqual(a.incident.id, b.incident.id);
  assert.equal(a2.incident.id, a.incident.id);
});

test("a firing on a quiet incident counts as an escalation for open and acknowledged states", (t) => {
  for (const state of ["open", "acknowledged"] as const) {
    const r = newRig(t);
    r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
    if (state === "acknowledged") r.update(1, (i) => ({ ...i, state, acknowledgedAt: t0, acknowledgedBy: "owner" }));
    r.now = t0 + 59 * minute;
    assert.equal(r.engine.raiseNow(det("abcd1234", "new_country", "medium")).change, "repeated");
    r.now = r.now + hour;
    const out = r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
    assert.equal(out.change, "escalated");
    assert.equal(out.incident.state, state);
    assert.equal(r.alerted.length, 2);
  }
});

test("acknowledging stops repeats but escalations still alert", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  r.update(1, (i) => ({ ...i, state: "acknowledged", acknowledgedAt: t0, acknowledgedBy: "owner" }));
  r.now = t0 + minute;
  assert.equal(r.engine.raiseNow(det("abcd1234", "new_country", "medium")).change, "repeated");
  const esc = r.engine.raiseNow(det("abcd1234", "new_asn", "medium"));
  assert.equal(esc.change, "escalated");
  assert.equal(esc.incident.state, "acknowledged");
  assert.equal(r.alerted.length, 2);
});

test("a resolved incident is not reopened", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  r.update(1, (i) => ({ ...i, state: "resolved", resolution: "confirmed", resolvedAt: t0, resolvedBy: "owner" }));
  r.now = t0 + minute;
  const out = r.engine.raiseNow(det("abcd1234", "new_country", "medium"));
  assert.equal(out.change, "opened");
  assert.equal(out.incident.id, 2);
  assert.equal(r.incident(1).state, "resolved");
  assert.equal(r.incident(1).detections, 1);
});

test("a silent detection records, audits and logs without alerting", (t) => {
  const r = newRig(t);
  const out = r.engine.raiseNow(det("cafe0001", "canary", "critical", { silent: true }));
  assert.equal(out.change, "opened");
  assert.equal(out.incident.severity, "critical");
  assert.equal(out.incident.alertedSeverity, "");
  assert.equal(r.alerted.length, 0);
  assert.equal(r.wakes, 0);
  assert.equal(r.audit(1).length, 1);
  assert.equal(r.logged.length, 1);
  assert.match(r.logged[0], /level=ERROR msg="incident opened"/);
});

test("raiseGroup alerts once for the highest-severity change with final incident state", (t) => {
  const r = newRig(t);
  const outs = r.store.do((tx) =>
    r.engine.raiseGroup(tx, [det("abcd1234", "new_asn", "medium"), det("abcd1234", "new_country", "high")]),
  );
  r.engine.wakeGroup(outs);
  assert.equal(r.alerted.length, 1);
  assert.equal(r.alerted[0].det.rule, "new_country");
  assert.deepEqual(JSON.parse(r.alerted[0].inc.rulesJSON), ["new_asn", "new_country"]);
  assert.equal(r.alerted[0].inc.detections, 2);
  assert.equal(r.logged.length, 1);
  assert.equal(r.wakes, 1);
  assert.throws(() => r.store.do((tx) => r.engine.raiseGroup(tx, [det("abcd1234", "r1", "low"), det("beef5678", "r2", "low")])));
});

test("detections are recorded up to a bound, escalations always recorded", (t) => {
  const r = newRig(t);
  for (let i = 0; i < maxDetectionsPerIncident + 25; i++) r.engine.raiseNow(det("abcd1234", "new_country", "low"));
  assert.equal(r.incident(1).detections, maxDetectionsPerIncident + 25);
  assert.equal(r.detections(1).length, maxDetectionsPerIncident);
  r.engine.raiseNow(det("abcd1234", "new_asn", "high"));
  assert.equal(r.detections(1).at(-1)?.rule, "new_asn");
});

test("raise refuses invalid detections", (t) => {
  const r = newRig(t);
  assert.throws(() => r.engine.raiseNow(det("abcd1234", "", "low")));
  assert.throws(() => r.engine.raiseNow(det("", "r", "low")));
  assert.throws(() => r.engine.raiseNow(det("abcd1234", "r", "urgent" as Severity)));
  assert.throws(() => r.engine.raiseNow(det("nokey000", "r", "low")));
});

test("a failed alert rolls back the detection and suppresses the log line", (t) => {
  const r = newRig(t, { failAlert: new Error("outbox full") });
  assert.throws(() => r.engine.raiseNow(det("abcd1234", "r", "low")), /outbox full/);
  assert.deepEqual(r.store.do((tx) => listIncidents(tx)), []);
  assert.deepEqual(r.logged, []);
});

test("sweep expires only unacknowledged non-critical incidents quiet for seven days", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  r.now = t0 + defaultExpireAfterMs - 1000;
  assert.equal(r.engine.sweep(), 0);
  r.now = t0 + defaultExpireAfterMs;
  assert.equal(r.engine.sweep(), 1);
  const expired = r.incident(1);
  assert.deepEqual([expired.state, expired.resolution, expired.resolvedBy, expired.resolvedAt], ["resolved", "expired", actor, r.now]);
  assert.deepEqual(r.audit(1).map((e) => [e.action, e.actor]), [["incident.open", actor], ["incident.expire", actor]]);
  assert.equal(r.alerted.length, 1);

  const reopened = r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  assert.deepEqual([reopened.change, reopened.incident.id], ["opened", 2]);

  r.update(2, (i) => ({ ...i, state: "acknowledged", acknowledgedAt: r.now, acknowledgedBy: "owner" }));
  r.engine.raiseNow(det("cafe0001", "canary", "critical", { silent: true }));
  r.now += 400 * day;
  assert.equal(r.engine.sweep(), 0);
  assert.equal(r.incident(2).state, "acknowledged");
  assert.equal(r.incident(3).state, "open");
});

test("a repeat keeps an incident from expiring", (t) => {
  const r = newRig(t);
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  r.now = t0 + 6 * day;
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  r.now = t0 + 8 * day;
  assert.equal(r.engine.sweep(), 0);
});

test("startSweep expires on its timer and stopSweep cancels it", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"], now: t0 });
  const r = newRig(t, { sweepEveryMs: hour });
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  r.engine.startSweep();
  t.after(() => r.engine.stopSweep());
  r.now = t0 + 7 * day - minute;
  t.mock.timers.tick(7 * day - minute);
  assert.equal(r.incident(1).state, "open");
  r.now = t0 + 7 * day + hour;
  t.mock.timers.tick(2 * hour);
  assert.equal(r.incident(1).state, "resolved");
  assert.equal(r.incident(1).resolution, "expired");
});

test("pause stops sweeping, clears pending wakes, and resumes only if it was running", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"], now: t0 });
  const r = newRig(t, { sweepEveryMs: hour });
  r.engine.raiseNow(det("abcd1234", "new_country", "high"));
  const before = r.wakes;

  // Pausing when not started clears pending wake and does not start sweeping on resume.
  r.engine.markWakePending();
  const resumeStopped = r.engine.pause();
  r.engine.afterCommit();
  assert.equal(r.wakes, before);
  r.now = t0 + 8 * day;
  resumeStopped();
  assert.equal(r.incident(1).state, "open");

  // Pausing while running stops interval sweeps, clears pending wake, and sweeps immediately on resume.
  r.now = t0;
  r.engine.startSweep();
  t.after(() => r.engine.stopSweep());
  r.engine.markWakePending();
  const resumeRunning = r.engine.pause();
  r.engine.afterCommit();
  assert.equal(r.wakes, before);
  r.now = t0 + 8 * day;
  t.mock.timers.tick(2 * hour);
  assert.equal(r.incident(1).state, "open");
  resumeRunning();
  assert.equal(r.incident(1).state, "resolved");
  assert.equal(r.incident(1).resolution, "expired");
});

test("quiet is one hour from the last firing, never for resolved incidents", () => {
  assert.equal(isQuiet({ state: "open", lastFiredAt: t0 }, t0 + hour - 1), false);
  assert.equal(isQuiet({ state: "open", lastFiredAt: t0 }, t0 + hour), true);
  assert.equal(isQuiet({ state: "resolved", lastFiredAt: t0 }, t0 + 48 * hour), false);
});

test("known sources match by kind, CIDRs silence all kinds, and canaries are never silenced", () => {
  const sources: Pick<KnownSource, "id" | "scope" | "kind" | "value" | "label">[] = [
    { id: 1, scope: "", kind: "cidr", value: "203.0.113.0/24", label: "runners" },
    { id: 2, scope: "", kind: "country", value: "DE", label: "office" },
    { id: 3, scope: "", kind: "asn", value: "3320", label: "telekom" },
    { id: 4, scope: "", kind: "client", value: "curl/8", label: "ci" },
    { id: 5, scope: "beef5678", kind: "country", value: "FR", label: "other" },
    { id: 6, scope: "", kind: "cidr", value: "2001:db8::/32", label: "v6" },
  ];
  const originIn: Origin = { address: "203.0.113.77", country: "DE", asn: 3320, client: "curl/8" };
  const originOut: Origin = { address: "198.51.100.1", country: "DE", asn: 3320, client: "curl/8" };
  for (const kind of ["country", "asn", "network", "client"] as PlaceKind[]) {
    assert.equal(matchKnownPlace(sources.slice(0, 1), "abcd1234", false, kind, originIn)?.id, 1);
    assert.equal(matchKnownPlace(sources, "cafe0001", true, kind, originIn), undefined);
  }
  assert.equal(matchKnownPlace(sources, "abcd1234", false, "network", { address: "::ffff:203.0.113.77", country: "", asn: 0, client: "" })?.id, 1);
  assert.equal(matchKnownPlace(sources, "abcd1234", false, "network", { address: "2001:db8:1::1", country: "", asn: 0, client: "" })?.id, 6);
  assert.equal(matchKnownPlace(sources.slice(1, 2), "abcd1234", false, "country", originOut)?.id, 2);
  assert.equal(matchKnownPlace(sources.slice(1, 2), "abcd1234", false, "asn", originOut), undefined);
  assert.equal(matchKnownPlace(sources.slice(2, 3), "abcd1234", false, "asn", originOut)?.id, 3);
  assert.equal(matchKnownPlace(sources.slice(2, 3), "abcd1234", false, "network", originOut), undefined);
  assert.equal(matchKnownPlace(sources.slice(3, 4), "abcd1234", false, "client", originOut)?.id, 4);
  assert.equal(matchKnownPlace(sources.slice(3, 4), "abcd1234", false, "country", originOut), undefined);
  assert.equal(matchKnownPlace(sources, "abcd1234", false, "country", { address: "", country: "FR", asn: 0, client: "" }), undefined);
  assert.equal(matchKnownPlace(sources, "beef5678", false, "country", { address: "", country: "FR", asn: 0, client: "" })?.id, 5);
});

test("an engine never needs an alerter", (t) => {
  const r = newRig(t, { alerter: false });
  const out = r.engine.raiseNow(det("abcd1234", "r", "low"));
  assert.equal(out.change, "opened");
  assert.equal(out.incident.alertedSeverity, "");
});
