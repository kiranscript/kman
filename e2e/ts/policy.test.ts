import assert from "node:assert/strict";
import { bearer, header, send, type Answer } from "./lib/http.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { group } from "./lib/suite.ts";

group("policy", (test) => {
  test("a key's path allowlist and rate limit hold", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    await p.setPolicy({ allowed_paths: ["POST /v1/things"], rpm_limit: 1 });

    wantError(await p.send("GET", "/v1/other"), 403, "path_not_allowed");
    wantError(await p.send("POST", "/v1/things/../other", "{}"), 403, "path_not_allowed");

    const allowed = await p.thing();
    assert.equal(allowed.status, 201, allowed.body);
    const limited = await p.thing();
    wantError(limited, 429, "rate_limited");
    assert.notEqual(header(limited, "Retry-After"), "", "a rate-limited response has no Retry-After");
    assert.equal(p.mock.only.uri, "/v1/things");
  });

  test("a model allowlist holds", async (t) => {
    const p = await behindKman(t);
    await p.setPolicy({ allowed_models: ["gpt-4o"] });
    wantError(await p.chat(`{"model":"gpt-4o-mini"}`), 403, "model_not_allowed");
    wantError(await p.chat(`{"model":"gpt-4o","model":"gpt-4o-mini"}`), 403, "unmetered_request");
    wantError(await p.send("GET", "/v1/models"), 403, "unmetered_request");
    assert.equal(p.mock.requests.length, 0);
  });

  test("an address that keeps sending invalid keys is throttled", async (t) => {
    const p = await behindKman(t);
    let last: Answer | undefined;
    for (let i = 0; i < 40 && last?.status !== 429; i++) {
      last = await send(p.server.proxy, "/v1/x", { headers: bearer(`kmn_aaaaaaaa_${"b".repeat(49)}`) });
    }
    wantError(last!, 429, "rate_limited");
    // A good key from the same address waits too.
    wantError(await p.send("GET", "/v1/x"), 429, "rate_limited");
  });
});
