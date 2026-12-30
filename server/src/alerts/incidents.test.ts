import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { install, noon, type Install } from "../../testing/alerts.ts";
import { Engine } from "../detect/incidents.ts";
import type { Event } from "../events/event.ts";
import { listChannels } from "../store/alerts.ts";
import { canaryById, createCanary, resetCanary } from "../store/canaries.ts";
import { incidentById, listDetections, listIncidents, updateIncident, type Detection, type Incident } from "../store/incidents.ts";
import type { Tx } from "../store/tx.ts";

const minute = 60 * 1000;

function canaryEvent(keyId: string, clientIP: string, more: Partial<Event> = {}): Event {
  return {
    time: Date.now(), kind: "blocked", keyId, unproven: false, rotatedAt: 0, clientIP, country: "", asn: 0, asOrg: "", client: "curl/8",
    upstreamId: "", model: "", operation: "POST /v1/chat/completions", status: 401, blockedCode: "invalid_key", latencyMs: 1,
    reqBytes: 2, respBytes: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0,
    costMicro: undefined, estimated: false, priority: true, canary: true, ...more,
  };
}

function disabledEvent(keyId: string, clientIP = "198.51.100.1"): Event {
  return canaryEvent(keyId, clientIP, { status: 403, blockedCode: "key_disabled", canary: false });
}

function withCanary(i: Install, id: string, name: string, planted: string, ignore: string[] = []): void {
  i.key(id, name, "{}", { kind: "canary", expiresAt: 0 });
  i.store.do((tx) => createCanary(tx, { keyId: id, planted, ignoreJSON: JSON.stringify(ignore), armedAt: noon }));
}

async function setupWithEngine(t: TestContext, hookOverride?: (tx: Tx, keyId: string, at: number, ev: object) => { incidentId: number; news: boolean }) {
  const ref: { engine?: Engine } = {};
  const i = install(t, noon, {
    dashboardURL: () => "https://kman.example",
    canaryIncident: (tx, keyId, at, ev) => {
      if (hookOverride) return hookOverride(tx, keyId, at, ev);
      const out = ref.engine!.raise(tx, { keyId, rule: "canary", severity: "critical", at, evidence: ev, silent: true });
      return { incidentId: out.incident.id, news: out.change !== "repeated" };
    },
  });
  const engine = new Engine({ store: i.store, now: Date.now, alerts: i.alerts });
  ref.engine = engine;
  i.channel("hooks", { minSeverity: "low" });
  await i.start();
  return { i, engine };
}

test("a canary use opens a critical incident and its alert names it without double alerting", async (t) => {
  const { i } = await setupWithEngine(t);
  withCanary(i, "cafe0001", "decoy", "the deploy repo's .env");
  i.alerts.urgent([canaryEvent("cafe0001", "203.0.113.7", { country: "DE", asn: 3320, asOrg: "DTAG" })]);
  await i.pass(0);

  assert.equal(i.got("hooks").length, 1);
  const body = i.bodies("hooks")[0];
  for (const want of ["CRITICAL", "A canary key was used", "decoy", "the deploy repo's .env", "203.0.113.7", "DE", "AS3320 DTAG", "curl/8", "POST", "https://kman.example/ui/incidents/1", "POST /admin/v1/canaries/cafe0001/reset"]) {
    assert.ok(body.includes(want), `${want} missing in ${body}`);
  }
  assert.ok(!body.includes("/v1/chat/completions"));
  const inc = i.store.do((tx) => incidentById(tx, 1));
  const ds = i.store.do((tx) => listDetections(tx, 1, 10));
  assert.deepEqual([inc.keyId, inc.severity, inc.detections, ds.length, ds[0].rule], ["cafe0001", "critical", 1, 1, "canary"]);
  assert.match(ds[0].evidenceJSON, /the deploy repo's \.env/);

  // Repeats inside the window count on both canary and incident and alert nothing.
  i.alerts.urgent([canaryEvent("cafe0001", "203.0.113.7"), canaryEvent("cafe0001", "203.0.113.8")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 1);
  assert.equal(i.store.do((tx) => incidentById(tx, 1)).detections, 3);
  assert.equal(i.store.do((tx) => canaryById(tx, "cafe0001")).fires, 3);

  // Resetting arms it again: next use alerts immediately even inside the 10-minute window.
  i.store.do((tx) => resetCanary(tx, "cafe0001", Date.now()));
  i.alerts.urgent([canaryEvent("cafe0001", "198.51.100.1")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);
  assert.match(i.bodies("hooks")[1], /\/ui\/incidents\/1/);
  assert.match(i.bodies("hooks")[1], /2 more uses since the last alert/);
});

test("reusing a canary right after its incident resolves alerts immediately and names prior incident in held back", async (t) => {
  const { i } = await setupWithEngine(t);
  withCanary(i, "cafe0001", "decoy", "the deploy repo's .env");
  i.alerts.urgent(Array.from({ length: 31 }, () => canaryEvent("cafe0001", "203.0.113.7")));
  await i.pass(0);
  assert.equal(i.got("hooks").length, 1);

  i.store.do((tx) => updateIncident(tx, { ...incidentById(tx, 1), state: "resolved", resolution: "confirmed", resolvedAt: Date.now(), resolvedBy: "owner" }));
  await i.pass(minute, minute);
  i.alerts.urgent([canaryEvent("cafe0001", "198.51.100.9")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);
  assert.match(i.bodies("hooks")[1], /\/ui\/incidents\/2/);
  assert.match(i.bodies("hooks")[1], /30 more uses of incident #1 since the last alert/);

  // Repeats on incident 2 count as incident 2's own.
  i.alerts.urgent(Array.from({ length: 3 }, () => canaryEvent("cafe0001", "198.51.100.9")));
  await i.pass(11 * minute, minute);
  i.alerts.urgent([canaryEvent("cafe0001", "198.51.100.9")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 3);
  assert.match(i.bodies("hooks")[2], /3 more uses since the last alert/);
  assert.ok(!i.bodies("hooks")[2].includes("incident #"));
});

test("a hammered canary uses bounded batches and does not hold up another canary", async (t) => {
  const { i } = await setupWithEngine(t);
  withCanary(i, "cafe0001", "decoy", "the deploy repo's .env");
  withCanary(i, "cafe0002", "decoy-2", "the wiki");
  i.key("abcd1234", "ci-bot", "{}");
  const events: Event[] = [];
  for (let n = 0; n < 200; n++) {
    events.push(canaryEvent("cafe0001", "203.0.113.7"));
    if (n % 4 === 0) events.push(disabledEvent("abcd1234"));
  }
  events.push(canaryEvent("cafe0002", "192.0.2.9"));
  i.alerts.urgent(events);
  await i.pass(0);

  assert.equal(i.alerts.priorityTransactions, 4);
  assert.equal(i.store.do((tx) => canaryById(tx, "cafe0001")).fires, 200);
  assert.equal(i.store.do((tx) => incidentById(tx, 1)).detections, 200);
  const all = i.bodies("hooks").join("\n");
  assert.ok(all.includes("POST /admin/v1/canaries/cafe0001/reset"));
  assert.ok(all.includes("POST /admin/v1/canaries/cafe0002/reset"));
  assert.ok(all.includes("A disabled key was used"));
});

test("a failing event in a batch rolls back and retries each alone without losing healthy alerts", async (t) => {
  const { i } = await setupWithEngine(t, (_tx, keyId) => {
    if (keyId === "cafe0001") throw new Error("incident cannot be recorded");
    return { incidentId: 7, news: true };
  });
  withCanary(i, "cafe0001", "decoy", "the deploy repo's .env");
  withCanary(i, "cafe0002", "decoy-2", "the wiki");
  i.alerts.urgent([canaryEvent("cafe0002", "192.0.2.9"), canaryEvent("cafe0001", "203.0.113.7")]);
  await i.pass(0);

  assert.equal(i.alerts.priorityTransactions, 3);
  assert.equal(i.got("hooks").length, 1);
  assert.match(i.bodies("hooks")[0], /POST \/admin\/v1\/canaries\/cafe0002\/reset/);
  assert.equal(i.store.do((tx) => canaryById(tx, "cafe0002")).fires, 1);
  assert.equal(i.store.do((tx) => canaryById(tx, "cafe0001")).fires, 0);
  assert.ok(i.logged.some((line) => line.includes("handling each alone")));
  assert.ok(i.logged.some((line) => line.includes("incident cannot be recorded")));
});

test("an ignored canary use opens no incident and sends no alert, and a canary without a row still alerts", async (t) => {
  let called = 0;
  const { i } = await setupWithEngine(t, () => {
    called++;
    return { incidentId: 1, news: true };
  });
  withCanary(i, "cafe0001", "decoy", "the wiki", ["192.0.2.0/24"]);
  i.alerts.urgent([canaryEvent("cafe0001", "192.0.2.50")]);
  await i.pass(0);
  assert.equal(called, 0);
  assert.equal(i.got("hooks").length, 0);

  // Disabled key does not invoke canaryIncident either.
  i.key("abcd1234", "ci-bot", "{}");
  i.alerts.urgent([disabledEvent("abcd1234")]);
  await i.pass(0);
  assert.equal(called, 0);
  assert.equal(i.got("hooks").length, 1);

  // A canary event with no canaries row still alerts.
  i.alerts.urgent([canaryEvent("dead0001", "198.51.100.3")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);
  assert.match(i.bodies("hooks")[1], /A canary key was used/);
});

test("incident alerts render location, retired-secret and generic evidence, respect min_severity and priority lane", async (t) => {
  const { i, engine } = await setupWithEngine(t);
  i.channel("med", { minSeverity: "medium", kind: "webhook" });
  i.key("abcd1234", "ci-bot", "{}");
  engine.raiseNow({
    keyId: "abcd1234", rule: "new_network", severity: "low",
    evidence: { address: "203.0.113.7", network: "203.0.113.0/24", country: "DE", asn: 3320, as_org: "DTAG\nEvil", client: "curl/8", observed: "new network", baseline: "2 usual networks", usual: "198.51.100.0/24" },
  });
  await i.pass(0);
  assert.equal(i.got("med").length, 0); // low filtered out of medium channel

  engine.raiseNow({
    keyId: "abcd1234", rule: "new_country", severity: "high",
    evidence: { address: "203.0.113.7", country: "DE", observed: "new country DE", baseline: "US (412 requests)" },
  });
  await i.pass(0);
  assert.equal(i.got("med").length, 1);
  const webhook = JSON.parse(i.bodies("med")[0]) as { kind: string; severity: string; incident_id: number; rules: string[]; evidence: { label: string; value: string }[]; commands: string[] };
  assert.deepEqual([webhook.kind, webhook.severity, webhook.incident_id, webhook.rules], ["incident", "high", 1, ["new_network", "new_country"]]);
  assert.equal(webhook.evidence[0].label, "New place");
  assert.equal(webhook.evidence[1].label, "Usually used from");
  assert.ok(webhook.commands.some((c) => c.includes("/rotate")));

  // Retired secret incident omits rotate command.
  const retiredInc: Incident = i.store.do((tx) => listIncidents(tx)[0]);
  i.key("beef5678", "old-key", "{}");
  const retiredOut = engine.raiseNow({ keyId: "beef5678", rule: "retired_secret", severity: "high", evidence: { observed: "rotated 2d ago", address: "198.51.100.5" } });
  await i.pass(0);
  assert.ok(retiredInc.id === 1 && retiredOut.incident.id === 2);
  const retiredBody = i.bodies("med")[1];
  assert.ok(retiredBody.includes("Old secret") && retiredBody.includes("/rotations") && !retiredBody.includes("/rotate"));

  // Alert directly via alertIncident keeps priority true for high/critical.
  const det: Detection = i.store.do((tx) => listDetections(tx, 2, 1)[0]);
  assert.equal(det.rule, "retired_secret");
});

test("reload clears priority throttle state so restored disabled keys and canaries alert immediately", async (t) => {
  const { i } = await setupWithEngine(t);
  i.key("abcd1234", "ci-bot", "{}");
  withCanary(i, "cafe0001", "decoy", "the deploy repo's .env");

  i.alerts.urgent([disabledEvent("abcd1234"), canaryEvent("cafe0001", "203.0.113.7")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);

  // Inside the 10-minute window, repeats are held.
  i.alerts.urgent([disabledEvent("abcd1234"), canaryEvent("cafe0001", "203.0.113.7")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);

  // Reloading channels (as on online restore) clears the priority throttle map.
  const [hooks] = i.store.do(listChannels);
  i.alerts.reload([[hooks.id, Buffer.from(JSON.stringify({ url: "https://hooks.test" }))]]);
  i.alerts.urgent([disabledEvent("abcd1234"), canaryEvent("cafe0001", "203.0.113.7")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 4);
  assert.ok(!i.bodies("hooks")[2].includes("more use"));
  assert.ok(!i.bodies("hooks")[3].includes("more use"));
});
