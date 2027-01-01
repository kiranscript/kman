import assert from "node:assert/strict";
import { test } from "node:test";
import { detectEvent as event, detectRig as newRig, detectStart as t0 } from "../../testing/detect.ts";
import { golden } from "../../testing/golden.ts";
import { tempDir } from "../../testing/files.ts";
import type { Event } from "../events/event.ts";
import { parsePeriod } from "../policy/period.ts";
import { createCredential } from "../store/credentials.ts";
import { createDataKey } from "../store/datakeys.ts";
import { addEvents } from "../store/events.ts";
import {
  incidentRules, listDetections, listIncidents, unresolvedIncident, type Incident,
} from "../store/incidents.ts";
import { createKey, keyById, updateKey } from "../store/keys.ts";
import { createKnownSource, type KnownSourceKind } from "../store/knownsources.ts";
import { networkOf, placesOf } from "../store/places.ts";
import { putSetting, settingLearningPeriod } from "../store/settings.ts";
import { Store } from "../store/store.ts";
import { createUpstream } from "../store/upstreams.ts";
import { Engine, matchKnownPlace, maxDetectionGroupsPerKeyPerBatch, type IncidentAlerter } from "./incidents.ts";

const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const afterLearning = t0 + 7 * day + minute;

type GoldenDetections = {
  replays: {
    name: string;
    scenario: {
      start: string;
      keys: { name: string; canary?: boolean; policy?: string }[];
      learning_period?: string;
      known_sources?: { key?: string; kind: KnownSourceKind; value: string; label: string }[];
      steps: GoldenStep[];
    };
    key_ids: string[];
    steps: {
      detections: { id: number; incident: number; key: string; at: string; rule: string; severity: string; evidence_json: string }[];
      alerts: { change: string; incident: GoldenIncident; about_detection: number }[];
    }[];
    incidents: GoldenIncident[];
  }[];
  known_sources: {
    name: string;
    sources: { id: number; key: string; kind: KnownSourceKind; value: string }[];
    key: string;
    canary: boolean;
    kind: "country" | "asn" | "network" | "client";
    address: string;
    country: string;
    asn: number;
    client: string;
    want: number | null;
  }[];
  networks: { address: string; want: string }[];
};

type GoldenStep = {
  batch?: GoldenStep[];
  at?: string;
  key?: string;
  kind?: "request" | "blocked" | "session";
  ip?: string;
  country?: string;
  asn?: number;
  as_org?: string;
  client?: string;
  code?: string;
  repeat?: number;
};

type GoldenIncident = {
  id: number; key: string; state: string; severity: string; rules: string[]; detections: number; opened_at: string; last_fired_at: string;
};

const stamp = (ms: number) => new Date(ms).toISOString();

function offsetMs(text: string): number {
  let ms = 0;
  let rest = text;
  const d = rest.indexOf("d");
  if (d >= 0) {
    ms += Number(rest.slice(0, d)) * day;
    rest = rest.slice(d + 1);
  }
  if (rest !== "") ms += Number(parsePeriod(rest) / 1_000_000n);
  return ms;
}

const goldenIncident = (i: Incident): GoldenIncident => ({
  id: i.id, key: i.keyId, state: i.state, severity: i.severity, rules: incidentRules(i), detections: i.detections,
  opened_at: stamp(i.openedAt), last_fired_at: stamp(i.lastFiredAt),
});

test("recorded detection replays match Go byte-for-byte", (t) => {
  const data = golden<GoldenDetections>("detections");
  assert.ok(data.replays.length > 0);
  for (const rc of data.replays) {
    const store = Store.open(tempDir(t), Date.parse(rc.scenario.start));
    const startMs = Date.parse(rc.scenario.start);
    let now = 0;
    const queued: { change: string; incident: GoldenIncident; about_detection: number }[] = [];
    const alerts: IncidentAlerter = {
      alertIncident: (_tx, change, inc, det) => queued.push({ change, incident: goldenIncident(inc), about_detection: det.id }),
      wake: () => {},
    };
    const engine = new Engine({ store, now: () => now, alerts });
    const idOf = new Map<string, string>([["", ""]]);
    const ids: string[] = [];
    store.do((tx) => {
      createDataKey(tx, { id: "dek_1", wrapped: Buffer.from("w"), nonce: Buffer.from("n"), fingerprint: "mkf_1" }, startMs);
      const u = createUpstream(tx, {
        name: "openai", preset: "openai", presetVersion: 1, profile: "openai", host: "api.openai.com", port: 443,
        tls: true, serverName: "", pathAllowlistJSON: '["/v1/"]', injectUsage: false, authJSON: "{}", sdkEnv: "", sdkBasePath: "",
        priceMultiplierPPM: 1_000_000, createdAt: startMs,
      });
      createCredential(tx, { id: "cr_1", upstreamId: u.id, name: "main", ciphertext: Buffer.from("c"), nonce: Buffer.from("n"), dataKeyId: "dek_1", last4: "abcd", createdAt: startMs });
      for (const [i, k] of rc.scenario.keys.entries()) {
        const id = (0xa0000001 + i).toString(16).padStart(8, "0");
        createKey(tx, {
          id, name: k.name, credentialId: k.canary ? "" : "cr_1", kind: k.canary ? "canary" : "standard",
          note: "", tagsJSON: "[]", policyJSON: k.policy || "{}", policyVersion: 1, expiresAt: 0, createdAt: startMs,
        }, new Uint8Array(32).fill(i));
        idOf.set(k.name, id);
        ids.push(id);
      }
      if (rc.scenario.learning_period) {
        const secs = parsePeriod(rc.scenario.learning_period) / 1_000_000_000n;
        putSetting(tx, settingLearningPeriod, String(secs), startMs);
      }
      for (const ks of rc.scenario.known_sources ?? []) {
        createKnownSource(tx, { scope: idOf.get(ks.key ?? "") ?? "", kind: ks.kind, value: ks.value, label: ks.label, createdBy: "owner", createdAt: startMs });
      }
    });
    assert.deepEqual(ids, rc.key_ids, rc.name);

    const makeEvent = (s: GoldenStep, atOffset: number): Event => {
      const keyId = idOf.get(s.key ?? "") ?? "";
      assert.ok(keyId !== "", `${rc.name}: missing key ${s.key}`);
      const kind = s.kind || "request";
      return event(startMs + atOffset, {
        keyId, kind, clientIP: s.ip ?? "", country: s.country ?? "", asn: s.asn ?? 0, asOrg: s.as_org ?? "",
        client: s.client ?? "", blockedCode: s.code ?? "", status: kind === "blocked" ? 403 : 200,
      });
    };
    const write = (evs: Event[]) => {
      for (const e of evs) if (e.time > now) now = e.time;
      store.do((tx) => {
        const fresh = addEvents(tx, evs);
        engine.observePlaces(tx, evs, fresh);
      });
      engine.afterCommit();
    };

    let lastDetection = 0;
    const gotSteps = [];
    for (const s of rc.scenario.steps) {
      const base = offsetMs(s.at ?? "0s");
      if (s.batch && s.batch.length > 0) {
        write(s.batch.map((b) => makeEvent(b, b.at ? offsetMs(b.at) : base)));
      } else {
        const repeats = Math.max(s.repeat ?? 1, 1);
        for (let i = 0; i < repeats; i++) {
          const one: GoldenStep = { ...s, client: (s.client ?? "").replaceAll("{i}", String(i)) };
          write([makeEvent(one, Math.floor(base / 1000) * 1000 + i * 1000)]);
        }
      }
      const detections = store.do((tx) => {
        const out: { id: number; incident: number; key: string; at: string; rule: string; severity: string; evidence_json: string }[] = [];
        for (const inc of listIncidents(tx, { keyId: "", unresolvedOnly: false, before: 0, limit: 1000 })) {
          for (const d of listDetections(tx, inc.id, 1000)) {
            if (d.id > lastDetection) out.push({ id: d.id, incident: d.incidentId, key: d.keyId, at: stamp(d.at), rule: d.rule, severity: d.severity, evidence_json: d.evidenceJSON });
          }
        }
        return out.sort((a, b) => a.id - b.id);
      });
      for (const d of detections) lastDetection = Math.max(lastDetection, d.id);
      gotSteps.push({ detections, alerts: queued.splice(0) });
    }
    const gotIncidents = store.do((tx) => listIncidents(tx, { keyId: "", unresolvedOnly: false, before: 0, limit: 1000 }).sort((a, b) => a.id - b.id).map(goldenIncident));
    store.close();
    assert.deepEqual(gotSteps, rc.steps, rc.name);
    assert.deepEqual(gotIncidents, rc.incidents, rc.name);
  }

  for (const kc of data.known_sources) {
    const sources = kc.sources.map((s) => ({ id: s.id, scope: s.key, kind: s.kind, value: s.value, label: "" }));
    const got = matchKnownPlace(sources, kc.key, kc.canary, kc.kind, { address: kc.address, country: kc.country, asn: kc.asn, client: kc.client });
    assert.equal(got?.id ?? null, kc.want, kc.name);
  }
  for (const nc of data.networks) {
    assert.equal(networkOf(nc.address), nc.want, nc.address);
  }
});

test("detection commits atomically with its place and rolls back cleanly including wakePending", (t) => {
  const r = newRig(t);
  r.learned();

  r.alerts.fail = new Error("outbox full");
  assert.throws(() => r.write(event(afterLearning, { country: "DE" })), /outbox full/);
  assert.deepEqual(r.store.do((tx) => placesOf(tx, "abcd1234", "country")).map((p) => p.value), ["US"]);
  assert.equal(r.alerts.wakes, 0);
  r.alerts.fail = undefined;

  // Key 1 queues an alert; key 2 fails during the same transaction -> zero wakes after rollback.
  let seen = 0;
  r.alerts.alertIncident = (_tx, change, inc, det) => {
    seen++;
    if (seen === 2) throw new Error("boom on second key");
    r.alerts.queued.push({ change, incident: inc, det });
  };
  r.write(event(t0, { keyId: "beef5678" }));
  r.write(event(t0 + hour, { keyId: "beef5678" }));
  r.alerts.queued = [];
  r.alerts.wakes = 0;
  assert.throws(() => r.write(event(afterLearning, { country: "DE" }), event(afterLearning, { keyId: "beef5678", country: "FR" })), /boom on second key/);
  assert.equal(r.alerts.wakes, 0);
  assert.deepEqual(r.store.do((tx) => placesOf(tx, "abcd1234", "country")).map((p) => p.value), ["US"]);
  assert.deepEqual(r.store.do((tx) => placesOf(tx, "beef5678", "country")).map((p) => p.value), ["US"]);

  // Retry succeeds once and wakes once; repeating the place alerts nothing more.
  r.alerts.alertIncident = (_tx, change, inc, det) => void r.alerts.queued.push({ change, incident: inc, det });
  r.alerts.queued = [];
  r.alerts.wakes = 0;
  r.write(event(afterLearning, { country: "DE" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.queued[0].det.rule, "new_country");
  assert.equal(r.alerts.wakes, 1);
  r.write(event(afterLearning + minute, { country: "DE" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.wakes, 1);
});

test("only the three busiest usual places are named, plus overflow count", (t) => {
  const r = newRig(t);
  const countries = ["US", "US", "US", "US", "FR", "FR", "FR", "DE", "DE", "NL", "BE"];
  for (const [i, country] of countries.entries()) r.write(event(t0 + i * minute, { country }));
  r.write(event(afterLearning, { country: "CN" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(JSON.parse(r.alerts.queued[0].det.evidenceJSON).baseline, "US (4 requests), FR (3 requests), DE (2 requests), and 2 more");
});

test("unreadable policy JSON and learning_period fall back to defaults without dropping events", (t) => {
  const r = newRig(t);
  r.learned();
  r.store.do((tx) => {
    const k = keyById(tx, "abcd1234");
    updateKey(tx, { ...k, policyJSON: "{not json" });
    putSetting(tx, settingLearningPeriod, '"broken"', t0);
  });
  r.write(event(afterLearning, { country: "DE" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.queued[0].det.rule, "new_country");
});

test("batch cap counts overflow repeats on the incident without dropping new rules", (t) => {
  const r = newRig(t, { maxBatchGroups: maxDetectionGroupsPerKeyPerBatch });
  r.learned();
  const burst: Event[] = [];
  for (let i = 0; i < maxDetectionGroupsPerKeyPerBatch + 5; i++) {
    burst.push(event(afterLearning + i, { client: `bot-${i}/1` }));
  }
  r.write(...burst);
  const inc = r.store.do((tx) => unresolvedIncident(tx, "abcd1234"));
  assert.equal(inc.detections, maxDetectionGroupsPerKeyPerBatch + 5);
  assert.equal(r.store.do((tx) => listDetections(tx, inc.id, 1000)).length, maxDetectionGroupsPerKeyPerBatch);
  assert.equal(r.alerts.queued.length, 1);
});

test("first country and ASN after learning are raised for private-IP keys", (t) => {
  const r = newRig(t);
  r.write(event(t0, { country: "", asn: 0, asOrg: "" }));
  r.write(event(afterLearning, { country: "DE", asn: 3320, asOrg: "DTAG" }));
  assert.equal(r.alerts.queued.length, 1);
  assert.equal(r.alerts.queued[0].det.rule, "new_country");
  assert.equal(JSON.parse(r.alerts.queued[0].det.evidenceJSON).baseline, "no usual places recorded");
  assert.deepEqual(incidentRules(r.alerts.queued[0].incident), ["new_country", "new_asn"]);
});
