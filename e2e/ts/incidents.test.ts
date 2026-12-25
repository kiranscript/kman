import assert from "node:assert/strict";
import { wantAdminError, type Schemas } from "./lib/admin.ts";
import { bearer, send } from "./lib/http.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";

group("incidents", (test) => {
  // #88: repeats count on the one incident; once it is resolved, the next use opens
  // a new one, which revoking the canary for it resolves as confirmed.
  test("a canary's use opens an incident that is acknowledged, resolved and audited", async (t) => {
    const p = await behindKman(t);
    const { api } = p;
    const pager = await Sink.start(t, 200);
    await api.addWebhook("pager", pager);
    const planted = "the deploy repo's .env";
    const { secret, canary } = await api.createCanary({ name: "decoy", planted });
    const use = async () =>
      wantError(await send(p.server.proxy, "/v1/chat/completions", { method: "POST", headers: bearer(secret), body: "{}" }), 401, "invalid_key");
    const open = async () => (await api.listIncidents({ open: true })).incidents;

    assert.deepEqual(await open(), [], "incidents before any use");
    await use();
    const first = await api.waitIncident("the use opened no incident", () => true);
    assert.deepEqual([first.id, first.severity, first.state, first.rules], [1, "critical", "open", ["canary"]]);
    // The canary's alert names the incident and how to respond.
    const alert = await pager.waitFor(`"kind":"canary"`, `"incident_id":1`, "/ui/incidents/1", `POST /admin/v1/canaries/${canary.id}/reset`);
    assert.ok(!alert.body.includes(secret), `the alert holds the secret:\n${alert.body}`);

    // kman's own log tells of the leak (#219), once, with no address.
    const opened = `level=ERROR msg="incident opened" id=1 severity=critical rule=canary key=decoy dashboard=/ui/incidents/1`;
    await p.server.waitLog(/msg="incident opened"/);
    const lines = p.server.logs.split(/\r?\n/).filter((line) => line.includes("incident opened"));
    assert.equal(lines.length, 1, p.server.logs);
    assert.ok(lines[0]!.includes(opened), lines[0]);
    assert.ok(!lines[0]!.includes("127.0.0.1"), `the line gives out the client address: ${lines[0]}`);

    // More uses are counted on the one incident; none of them is a second incident.
    await use();
    await use();
    await api.waitIncident("repeats were not counted", (i) => i.detection_count >= 3);
    assert.equal((await open()).length, 1);
    assert.equal(pager.count(`"kind":"incident"`), 0, "the incident alerted beside the canary's own alert");

    const listed = (await api.listIncidents()).incidents;
    assert.deepEqual(listed.map((i) => [i.key_name, i.severity, i.rules]), [["decoy", "critical", ["canary"]]]);
    const detail = await api.getIncident(1);
    assert.deepEqual([detail.key_name, detail.severity, detail.planted], ["decoy", "critical", planted]);
    assert.ok(detail.detections.some((d) => d.rule === "canary"), JSON.stringify(detail));
    assert.ok(detail.actions.some((a) => a.actor === "system:detect" && a.action === "incident.open"), JSON.stringify(detail));
    assert.ok(!JSON.stringify(detail).includes("127.0.0.1") && detail.addresses_withheld, `it gives out an address: ${JSON.stringify(detail)}`);

    await api.acknowledgeIncident(1);
    assert.deepEqual((await open()).map((i) => i.state), ["acknowledged"]);
    await api.resolveIncident(1, { as: "false_positive" });
    assert.deepEqual(await open(), [], "after it is resolved");

    // The next use opens a new incident, and revoking the canary for it resolves it.
    await api.resetCanary(canary.id);
    await use();
    assert.equal((await api.waitIncident("the next use opened no incident", () => true)).id, 2);
    await wantAdminError(api.revokeKey(canary.id, { incident_id: 1 }), "conflict", "already resolved");
    await api.revokeKey(canary.id, { incident_id: 2 });
    assert.deepEqual(await open(), [], "after revoking the canary for it");

    // The audit log has every state change with the incident's id.
    const { entries } = await api.audit();
    const wanted: Pick<Schemas["AuditEntry"], "action" | "actor" | "incident_id">[] = [
      { action: "incident.open", actor: "system:detect", incident_id: 2 },
      { action: "incident.acknowledge", actor: "owner", incident_id: 1 },
      { action: "incident.resolve", actor: "owner", incident_id: 1 },
      { action: "key.revoke", actor: "owner", incident_id: 2 },
    ];
    for (const want of wanted) {
      const found = entries.some((e) => e.action === want.action && e.actor === want.actor && e.incident_id === want.incident_id);
      assert.ok(found, `the audit log lacks ${JSON.stringify(want)}: ${JSON.stringify(entries)}`);
    }
    const second = await api.getIncident(2);
    assert.deepEqual([second.state, second.resolution], ["resolved", "confirmed"]);
    assert.ok(second.actions.some((a) => a.action === "key.revoke" && a.target_kind === "key"), JSON.stringify(second.actions));
  });
});
