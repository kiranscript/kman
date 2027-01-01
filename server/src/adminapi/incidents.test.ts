import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { api } from "../../testing/adminapi.ts";
import { Engine } from "../detect/incidents.ts";

async function withIncident(t: TestContext) {
  const h = await api(t);
  assert.equal((await h.call("POST", "/admin/v1/upstreams", '{"name":"openai","preset":"openai"}', h.bearer)).status, 201);
  assert.equal((await h.call("POST", "/admin/v1/credentials", '{"name":"main","upstream":"openai","secret":"sk-real-secret-012345"}', h.bearer)).status, 201);
  const key = ((await h.call("POST", "/admin/v1/keys", '{"name":"my-app","upstream":"openai"}', h.bearer)).json() as { key: { id: string } }).key;
  const engine = new Engine({ store: h.store, now: () => Date.UTC(2026, 10, 24, 9, 30) });
  engine.raiseNow({ keyId: key.id, rule: "new_country", severity: "high", evidence: { address: "203.0.113.7", country: "DE", asn: 3320, client: "curl/8" } });
  return { ...h, key };
}

test("the API lists and shows incidents and withholds addresses unless enabled", async (t) => {
  const { call, bearer, key } = await withIncident(t);
  const list = (await call("GET", "/admin/v1/incidents?open=true", undefined, bearer)).json() as { incidents: { id: number; key_id: string; key_name: string; severity: string }[] };
  assert.equal(list.incidents.length, 1);
  assert.deepEqual([list.incidents[0].id, list.incidents[0].key_id, list.incidents[0].key_name, list.incidents[0].severity], [1, key.id, "my-app", "high"]);

  const detail = await call("GET", "/admin/v1/incidents/1", undefined, bearer);
  assert.equal(detail.status, 200);
  assert.ok(!detail.text.includes("203.0.113"));
  assert.equal((detail.json() as { addresses_withheld: boolean }).addresses_withheld, true);

  assert.equal((await call("PATCH", "/admin/v1/settings", '{"expose_client_addresses":true}', bearer)).status, 200);
  const exposed = await call("GET", "/admin/v1/incidents/1", undefined, bearer);
  assert.ok(exposed.text.includes("203.0.113.7"));

  for (const bad of ["/admin/v1/incidents/abc", "/admin/v1/incidents?limit=x", "/admin/v1/incidents?limit=9999"]) {
    assert.equal((await call("GET", bad, undefined, bearer)).status, 400, bad);
  }
  assert.equal((await call("GET", "/admin/v1/incidents/99", undefined, bearer)).status, 404);
  assert.equal((await call("GET", "/admin/v1/incidents")).status, 401);
});

test("the API acknowledges, resolves and links incidents on containment routes", async (t) => {
  const { call, bearer, key } = await withIncident(t);
  const ack = await call("POST", "/admin/v1/incidents/1/acknowledge", undefined, bearer);
  assert.equal(ack.status, 200);
  assert.equal((ack.json() as { state: string; acknowledged_by: string }).state, "acknowledged");
  assert.equal((await call("POST", "/admin/v1/incidents/1/resolve", '{"as":"expired"}', bearer)).status, 400);

  assert.equal((await call("POST", `/admin/v1/keys/${key.id}/disable`, '{"incident_id":99}', bearer)).status, 404);
  assert.equal((await call("POST", `/admin/v1/keys/${key.id}/disable`, '{"incident_id":1}', bearer)).status, 200);
  assert.equal((await call("POST", `/admin/v1/keys/${key.id}/enable`, undefined, bearer)).status, 200);
  assert.equal((await call("POST", `/admin/v1/keys/${key.id}/rotate`, '{"incident_id":1}', bearer)).status, 200);
  const detail = (await call("GET", "/admin/v1/incidents/1", undefined, bearer)).json() as { state: string; resolution: string };
  assert.deepEqual([detail.state, detail.resolution], ["resolved", "confirmed"]);
  assert.equal((await call("POST", "/admin/v1/incidents/1/resolve", '{"as":"false_positive"}', bearer)).status, 409);
});

test("the API handles this-was-me validation and adds known sources", async (t) => {
  const { call, bearer } = await withIncident(t);
  assert.equal((await call("POST", "/admin/v1/incidents/abc/this-was-me", "{}", bearer)).status, 400);
  assert.equal((await call("POST", "/admin/v1/incidents/1/this-was-me", '{"install_wide":true}', bearer)).status, 400);
  assert.equal((await call("POST", "/admin/v1/incidents/99/this-was-me", "{}", bearer)).status, 404);
  const res = await call("POST", "/admin/v1/incidents/1/this-was-me", '{"add_known_sources":true}', bearer);
  assert.equal(res.status, 200);
  const body = res.json() as { incident: { resolution: string }; added: { kind: string; value: string }[]; withheld_networks: number };
  assert.equal(body.incident.resolution, "false_positive");
  assert.equal(body.withheld_networks, 1);
  assert.deepEqual(body.added.map((s) => `${s.kind}:${s.value}`), ["country:DE", "asn:3320", "client:curl/8"]);
});
