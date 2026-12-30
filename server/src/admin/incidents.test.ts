import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start } from "../../testing/admin.ts";
import { Engine } from "../detect/incidents.ts";
import { incidentById, type Detection, type Evidence, type Severity } from "../store/incidents.ts";
import { createCanary } from "./canaries.ts";
import { AdminError } from "./errors.ts";
import { acknowledgeIncident, getIncident, listIncidents, resolveIncident, shownDetections, thisWasMe, ThisWasMeRequest } from "./incidents.ts";
import { addKnownSource, listKnownSources } from "./knownsources.ts";
import { createKey, CreateKeyRequest } from "./keys.ts";
import { disableKey, revokeKey } from "./lifecycle.ts";
import { rotateKey } from "./rotation.ts";
import { Secret } from "./schema.ts";
import { updateSettings } from "./settings.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

const minute = 60 * 1000;
const hour = 60 * minute;

async function codeOf(promise: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof promise === "function" ? promise() : promise);
    return "";
  } catch (err) {
    return err instanceof AdminError ? err.code : String(err);
  }
}

async function withIncident(t: TestContext) {
  const b = await bench(t);
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "openai", credential: { name: "main", secret: new Secret("sk-real-secret-0123456789") } });
  const app = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "app", upstream: "openai", credential: "main" });
  const batch = await createKey(b.admin, owner, { ...CreateKeyRequest.codec.zero(), name: "batch", upstream: "openai", credential: "main" });
  const engine = new Engine({ store: b.store, now: () => b.clock.now });
  const detect = (keyId: string, rule: string, severity: Severity, evidence: Evidence) => engine.raiseNow({ keyId, rule, severity, evidence });
  detect(app.key.id, "new_country", "medium", { address: "203.0.113.7", country: "DE", asn: 3320, as_org: "Deutsche Telekom AG", client: "curl/8", observed: "DE", baseline: "US" });
  return { b, app, batch, detect };
}

test("incidents are listed and shown with detections, timeline and candidates", async (t) => {
  const { b, app, detect } = await withIncident(t);
  b.clock.now += 5 * minute;
  detect(app.key.id, "new_asn", "high", { asn: 3320 });
  b.clock.now += 5 * minute;
  await acknowledgeIncident(b.admin, owner, { id: 1 });

  const list = listIncidents(b.admin, owner, { open: false, key: "", before: 0, limit: 0 });
  assert.equal(list.more, false);
  assert.equal(list.incidents.length, 1);
  assert.deepEqual([list.incidents[0].id, list.incidents[0].key_name, list.incidents[0].state, list.incidents[0].severity, list.incidents[0].quiet], [1, "app", "acknowledged", "high", false]);
  assert.deepEqual(list.incidents[0].rules, ["new_country", "new_asn"]);

  const detail = getIncident(b.admin, owner, { id: 1 });
  assert.equal(detail.detections.length, 2);
  assert.equal(detail.addresses_withheld, true);
  assert.equal(detail.detections[0].evidence.address, "");
  assert.equal(detail.detections[0].evidence.address_withheld, true);
  assert.equal(detail.detections[0].evidence.country, "DE");
  assert.deepEqual(detail.known_source_candidates.find((c) => c.kind === "cidr"), { kind: "cidr", value: "", label: "", withheld: true });
  assert.deepEqual(detail.actions.map((a) => `${a.actor} ${a.action}`), ["system:detect incident.open", "system:detect incident.escalate", "owner incident.acknowledge"]);

  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  const exposed = getIncident(b.admin, owner, { id: 1 });
  assert.equal(exposed.addresses_withheld, false);
  assert.equal(exposed.detections[0].evidence.address, "203.0.113.7");
  assert.deepEqual(exposed.known_source_candidates.find((c) => c.kind === "cidr"), { kind: "cidr", value: "203.0.113.0/24", label: "", withheld: false });
  assert.equal(await codeOf(() => getIncident(b.admin, owner, { id: 99 })), "not_found");
  assert.equal(await codeOf(() => getIncident(b.admin, owner, { id: 0 })), "not_found");
});

test("incidents filter by open, key and page cursor and validate limits", async (t) => {
  const { b, app, batch, detect } = await withIncident(t);
  b.clock.now += minute;
  detect(batch.key.id, "new_asn", "low", { asn: 1 });
  await resolveIncident(b.admin, owner, { id: 1 }, { as: "" });

  assert.equal(listIncidents(b.admin, owner, { open: false, key: "", before: 0, limit: 0 }).incidents.length, 2);
  assert.deepEqual(listIncidents(b.admin, owner, { open: true, key: "", before: 0, limit: 0 }).incidents.map((i) => i.id), [2]);
  assert.deepEqual(listIncidents(b.admin, owner, { open: false, key: app.key.id, before: 0, limit: 0 }).incidents.map((i) => i.id), [1]);
  const first = listIncidents(b.admin, owner, { open: false, key: "", before: 0, limit: 1 });
  assert.deepEqual([first.incidents.map((i) => i.id), first.more], [[2], true]);
  const second = listIncidents(b.admin, owner, { open: false, key: "", before: 2, limit: 5 });
  assert.deepEqual([second.incidents.map((i) => i.id), second.more], [[1], false]);
  assert.equal(await codeOf(() => listIncidents(b.admin, owner, { open: false, key: "", before: 0, limit: 5000 })), "invalid");
  assert.equal(await codeOf(() => listIncidents(b.admin, owner, { open: false, key: "", before: -1, limit: 10 })), "invalid");
  assert.equal(await codeOf(() => listIncidents(b.admin, owner, { open: false, key: "nokey000", before: 0, limit: 10 })), "not_found");
});

test("quiet is one hour from last_fired_at; acknowledge and resolve are idempotent and audited", async (t) => {
  const { b, app, detect } = await withIncident(t);
  b.clock.now = start + 59 * minute;
  assert.equal(getIncident(b.admin, owner, { id: 1 }).quiet, false);
  b.clock.now = start + hour;
  assert.equal(getIncident(b.admin, owner, { id: 1 }).quiet, true);

  const ack = await acknowledgeIncident(b.admin, owner, { id: 1 });
  assert.deepEqual([ack.state, ack.acknowledged_by, ack.acknowledged_at], ["acknowledged", "owner", b.clock.now]);
  const count = b.audit().length;
  await acknowledgeIncident(b.admin, owner, { id: 1 });
  assert.equal(b.audit().length, count);

  assert.equal(await codeOf(resolveIncident(b.admin, owner, { id: 1 }, { as: "expired" })), "invalid");
  const resolved = await resolveIncident(b.admin, owner, { id: 1 }, { as: "false-positive" });
  assert.deepEqual([resolved.state, resolved.resolution], ["resolved", "false_positive"]);
  const afterResolve = b.audit().length;
  await resolveIncident(b.admin, owner, { id: 1 }, { as: "false_positive" });
  assert.equal(b.audit().length, afterResolve);
  assert.equal(await codeOf(resolveIncident(b.admin, owner, { id: 1 }, { as: "confirmed" })), "conflict");
  assert.equal(await codeOf(acknowledgeIncident(b.admin, owner, { id: 1 })), "conflict");
  assert.equal(detect(app.key.id, "new_country", "medium", {}).incident.id, 2);
});

test("containment commands work with an incident and revoking a canary resolves its incident", async (t) => {
  const { b, app, detect } = await withIncident(t);
  assert.equal(await codeOf(disableKey(b.admin, owner, { id: app.key.id }, { incident_id: 99 })), "not_found");
  await disableKey(b.admin, owner, { id: app.key.id }, { incident_id: 1 });
  assert.equal(getIncident(b.admin, owner, { id: 1 }).state, "open");
  await rotateKey(b.admin, owner, { id: app.key.id }, { grace_seconds: 0, incident_id: 1 });
  assert.deepEqual([getIncident(b.admin, owner, { id: 1 }).state, getIncident(b.admin, owner, { id: 1 }).resolution], ["resolved", "confirmed"]);

  const canary = (await createCanary(b.admin, owner, { name: "decoy", planted: "the wiki", format: "", var: "", base_url: "", tags: [], ignore: [] })).canary;
  const inc = detect(canary.id, "canary", "critical", { address: "198.51.100.5", country: "US", asn: 64500 }).incident;
  const detail = getIncident(b.admin, owner, { id: inc.id });
  assert.equal(detail.planted, "the wiki");
  assert.deepEqual(detail.known_source_candidates, []);
  await revokeKey(b.admin, owner, { id: canary.id }, { incident_id: inc.id });
  assert.equal(b.store.do((tx) => incidentById(tx, inc.id)).resolution, "confirmed");
});

test("usual networks are withheld like addresses and retired_secret adds no candidates", async (t) => {
  const { b, app, detect } = await withIncident(t);
  detect(app.key.id, "new_network", "low", { address: "198.51.100.9", network: "198.51.100.0/24", usual: "203.0.113.0/24" });
  detect(app.key.id, "retired_secret", "high", { address: "192.0.2.5", country: "FR", asn: 999, client: "evil/1" });
  const hidden = getIncident(b.admin, owner, { id: 1 });
  assert.equal(hidden.detections[1].evidence.usual, "");
  assert.equal(hidden.detections[1].evidence.address_withheld, true);
  assert.ok(!hidden.known_source_candidates.some((c) => c.value === "FR" || c.value === "evil/1"));
  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  assert.equal(getIncident(b.admin, owner, { id: 1 }).detections[1].evidence.usual, "203.0.113.0/24");
});

test("shownDetections keeps every escalation then oldest and newest repeats", () => {
  const base: Detection[] = Array.from({ length: 120 }, (_, i) => ({
    id: i + 1, incidentId: 1, keyId: "k", at: start + i * 1000,
    rule: i === 50 || i >= 100 ? `esc_${i}` : "new_country",
    severity: i === 50 || i >= 100 ? "high" : "low",
    evidenceJSON: "{}",
  }));
  const shown = shownDetections(base, 100);
  assert.equal(shown.length, 100);
  assert.equal(shown[0].id, 1);
  assert.ok(shown.some((d) => d.id === 51)); // escalation at index 50
  assert.ok(shown.some((d) => d.id === 120)); // escalation past index 100
});

test("thisWasMe resolves as false_positive and optionally adds known sources with checks", async (t) => {
  const { b, app, detect } = await withIncident(t);
  const base = ThisWasMeRequest.codec.zero();

  // Options requiring add_known_sources or invalid kinds are rejected without resolving.
  for (const req of [
    { ...base, install_wide: true },
    { ...base, kinds: ["country"] },
    { ...base, label: "x" },
    { ...base, selected_candidates: [{ kind: "country", value: "DE" }] },
    { ...base, add_known_sources: true, kinds: ["planet"] },
    { ...base, add_known_sources: true, label: "a\nb" },
  ]) {
    assert.equal(await codeOf(() => thisWasMe(b.admin, owner, { id: 1 }, req)), "invalid");
  }
  assert.equal(b.store.do((tx) => incidentById(tx, 1)).state, "open");

  // With addresses off, network is withheld; already_known counts pre-existing sources.
  await addKnownSource(b.admin, owner, { kind: "country", value: "DE", label: "office", key: "" });
  const got = await thisWasMe(b.admin, owner, { id: 1 }, { ...base, add_known_sources: true });
  assert.deepEqual([got.incident.state, got.incident.resolution, got.already_known, got.withheld_networks], ["resolved", "false_positive", 1, 1]);
  assert.deepEqual(got.added.map((k) => `${k.kind}:${k.value}`), ["asn:3320", "client:curl/8"]);
  assert.ok(got.added[0].label.includes("incident 1") && got.added[0].label.includes("Deutsche Telekom AG"));

  // Exposing addresses and calling again adds the network; expected_candidates mismatch fails with conflict.
  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  assert.equal(
    await codeOf(() => thisWasMe(b.admin, owner, { id: 1 }, { ...base, add_known_sources: true, expected_candidates: [{ kind: "country", value: "DE" }] })),
    "conflict",
  );
  const again = await thisWasMe(b.admin, owner, { id: 1 }, { ...base, add_known_sources: true, selected_candidates: [{ kind: "cidr", value: "203.0.113.0/24" }], install_wide: true, label: "Berlin" });
  assert.deepEqual(again.added.map((k) => [k.scope, k.kind, k.value, k.label]), [["", "cidr", "203.0.113.0/24", "Berlin"]]);
  assert.equal(listKnownSources(b.admin, owner, { key: "" }).known_sources.length, 4);

  // Canary incident refuses add_known_sources, allows plain thisWasMe.
  const canary = await createCanary(b.admin, owner, { name: "decoy", planted: "wiki", format: "", var: "", base_url: "", tags: [], ignore: [] });
  detect(canary.canary.id, "canary", "critical", { country: "DE" });
  assert.equal(await codeOf(() => thisWasMe(b.admin, owner, { id: 2 }, { ...base, add_known_sources: true })), "conflict");
  assert.equal(b.store.do((tx) => incidentById(tx, 2)).state, "open");
  const canaryDone = await thisWasMe(b.admin, owner, { id: 2 }, base);
  assert.equal(canaryDone.incident.resolution, "false_positive");

  // Conflict when already resolved as confirmed.
  detect(app.key.id, "new_country", "high", { country: "FR" });
  await resolveIncident(b.admin, owner, { id: 3 }, { as: "confirmed" });
  assert.equal(await codeOf(() => thisWasMe(b.admin, owner, { id: 3 }, base)), "conflict");
});

test("thisWasMe sees late escalations past row 100", async (t) => {
  const { b, app, detect } = await withIncident(t);
  await updateSettings(b.admin, owner, { expose_client_addresses: true });
  for (let i = 0; i < 120; i++) detect(app.key.id, "new_country", "medium", { address: "203.0.113.7", country: "DE", asn: 3320, client: "curl/8" });
  detect(app.key.id, "new_asn", "high", { address: "198.51.100.9", country: "BR", asn: 28573, as_org: "Claro", client: "evil/1" });
  const got = await thisWasMe(b.admin, owner, { id: 1 }, { ...ThisWasMeRequest.codec.zero(), add_known_sources: true });
  const added = got.added.map((k) => `${k.kind}:${k.value}`);
  for (const want of ["country:DE", "country:BR", "asn:28573", "client:evil/1", "cidr:198.51.100.0/24"]) assert.ok(added.includes(want), added.join(","));
});
