import assert from "node:assert/strict";
import { bearer, send } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { geoipConfig } from "./lib/mmdb.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";

group("location", (test) => {
  // #89. The requests come from 127.0.0.1, a trusted proxy, and name the address
  // they came from in X-Forwarded-For.
  test("a new country after the learning period opens an incident", async (t) => {
    const home = await installed(t);
    const countries = { "127.0.0.0/8": "US", "198.51.100.0/24": "DE", "203.0.113.0/24": "FR", "192.0.2.0/24": "NL" };
    const ranges = Object.entries(countries).map(([network, country]) => ({ network, country, asn: 64500, asOrg: "Example Net" }));
    await home.appendConfig(`${await geoipConfig(t, ranges)}trusted_proxies:\n  - 127.0.0.1\n`);
    const p = await behindKman(t, { transcript: "generic-json-thrice", home });
    const { api, keyId } = p;
    const pager = await Sink.start(t, 200);
    await api.addWebhook("pager", pager);
    const from = (addr: string) =>
      send(p.server.proxy, "/v1/things", { method: "POST", headers: { ...bearer(p.secret), "X-Forwarded-For": addr }, body: `{"name":"x"}` });
    const used = async (addr: string, country: string) => {
      const answer = await from(addr);
      assert.equal(answer.status, 201, answer.body);
      await api.waitPlace(keyId, "country", country);
    };
    const open = async () => (await api.listIncidents({ open: true })).incidents;

    await used("127.0.0.1", "US");
    // Germany, during the learning period of 7 days: recorded, and nothing more.
    await used("198.51.100.9", "DE");
    assert.deepEqual(await open(), [], "a new country during the learning period");

    // The key's own policy ends the learning period; France is then a detection.
    await p.setPolicy({ learning_period: "0s" });
    await used("203.0.113.9", "FR");
    const incidents = await open();
    assert.equal(incidents.length, 1, JSON.stringify(incidents));
    const { id, severity, state, rules } = incidents[0]!;
    assert.deepEqual([id, severity, state, rules.length, rules[0]], [1, "high", "open", 2, "new_country"], JSON.stringify(rules));
    const alert = await pager.waitFor(
      ...[`"kind":"incident"`, "new_country", "new country FR", "US (1 request)", "203.0.113.9", "/ui/incidents/1"],
      ...[`POST /admin/v1/keys/${keyId}/disable`, `POST /admin/v1/keys/${keyId}/rotate`, "POST /admin/v1/incidents/1/this-was-me"],
    );
    assert.ok(!alert.body.includes(p.secret), `the alert holds the secret:\n${alert.body}`);
    const detail = await api.getIncident(1);
    const france = detail.detections.find((d) => d.rule === "new_country" && d.evidence.observed === "new country FR");
    assert.equal(france?.severity, "high", JSON.stringify(detail.detections));
    assert.match(france.evidence.baseline ?? "", /US \(1 request\)/);
    assert.ok(!JSON.stringify(detail).includes("203.0.113.9") && detail.addresses_withheld, `it gives out an address: ${JSON.stringify(detail)}`);

    // An address lock that stops a leak still tells the operator: a refused request
    // from a fourth country counts on the incident.
    await p.setPolicy({ learning_period: "0s", allowed_countries: ["US"] });
    wantError(await from("192.0.2.7"), 403, "address_not_allowed");
    await api.waitPlace(keyId, "country", "NL");
    const { detections } = await api.getIncident(1);
    const refused = detections.find((d) => d.rule === "new_country" && d.evidence.country === "NL")?.evidence.detail ?? "";
    assert.ok(refused.includes("refused") && refused.includes("address_not_allowed"), JSON.stringify(detections));
  });
});
