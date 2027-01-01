import assert from "node:assert/strict";
import { behindKman, wantError } from "./lib/proxied.ts";
import { group } from "./lib/suite.ts";

group("retired", (test) => {
  // #220: the refusal looks like any other, and is recorded as the key's.
  test("a rotated-out secret used again opens an incident", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json-thrice" });
    assert.equal((await p.thing()).status, 201);
    const notAKey = await p.thing("kmn_not-a-key");
    wantError(notAKey, 401, "invalid_key");

    await p.api.rotateKey(p.keyId, {});
    const old = await p.thing();
    wantError(old, 401, "invalid_key");
    assert.equal(old.body, notAKey.body, "the old secret is answered as what is no key is not");

    const incident = await p.api.waitIncident("no incident for the old secret", (i) => i.rules.includes("retired_secret"));
    assert.deepEqual([incident.key_name, incident.severity], ["my-app", "high"]);
    const { events } = await p.api.events({ key: p.keyId });
    assert.ok(events.some((e) => e.refusal_code === "invalid_key"), `the refusal is not the key's: ${JSON.stringify(events)}`);
  });
});
