import assert from "node:assert/strict";
import { wantAdminError } from "./lib/admin.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { group } from "./lib/suite.ts";
import { sleepPast } from "./lib/wait.ts";

const day = 86400;

group("lifecycle", (test) => {
  // Each request is the very next after the admin API call returns: nothing waits,
  // and kman is not restarted.
  test("disabling and revoking a key stop the next request", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json-twice" });
    assert.equal((await p.thing()).status, 201);

    await p.api.disableKey(p.keyId);
    wantError(await p.thing(), 403, "key_disabled");

    await p.api.enableKey(p.keyId);
    const enabled = await p.thing();
    assert.deepEqual([enabled.status, enabled.headers["x-kman-error"]], [201, undefined], enabled.body);

    await p.api.revokeKey(p.keyId);
    wantError(await p.thing(), 401, "key_revoked");

    // A revoked key stays revoked.
    await wantAdminError(p.api.enableKey(p.keyId), "conflict", "revoked");
    wantError(await p.thing(), 401, "key_revoked");
    assert.equal(p.mock.requests.length, 2, "the upstream must get only the 2 requests made with a working key");
  });

  test("an expired key stops the next request", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    await p.api.updateKey(p.keyId, { ttl_seconds: 3 });
    assert.equal((await p.thing()).status, 201, "before its expiry");
    await sleepPast((await p.api.getKey(p.keyId)).expires_at, 200);
    wantError(await p.thing(), 401, "key_expired");
    assert.equal(p.mock.requests.length, 1);
  });

  test("no key may be created or extended past the maximum lifetime", async (t) => {
    const { api, keyId } = await behindKman(t);
    const tooLong = { ttl_seconds: 400 * day };
    await wantAdminError(api.createKey({ name: "long", upstream: "mock", ...tooLong }), "invalid", "maximum key lifetime");
    await wantAdminError(api.updateKey(keyId, tooLong), "invalid", "maximum key lifetime");
    await wantAdminError(api.createKey({ name: "forever", upstream: "mock", ttl_seconds: 0 }), "invalid", "every key expires");
    await api.updateKey(keyId, { ttl_seconds: 364 * day });
  });
});
