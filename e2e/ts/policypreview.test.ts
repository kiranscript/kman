import assert from "node:assert/strict";
import type { Schemas } from "./lib/admin.ts";
import { serveWithAdmin } from "./lib/kman.ts";
import { Proxied, wantError } from "./lib/proxied.ts";
import { serveHTTP } from "./lib/servers.ts";
import { group } from "./lib/suite.ts";
import { eventually } from "./lib/wait.ts";

group("policypreview", (test) => {
  // A warning before a cap must name exactly what the proxy then refuses.
  test("a policy preview warns of exactly what the proxy then refuses", async (t) => {
    // The upstream answers under a dated name, as providers do.
    const upstream = await serveHTTP(t, (_, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(`{"model":"my-model-2026-01-01","usage":{"prompt_tokens":1,"completion_tokens":1}}`);
    });
    const running = await serveWithAdmin(t);
    const { api } = running;
    await api.addPlainUpstream("mock", upstream.host, upstream.port, { profile: "openai" });
    const p = new Proxied(running, await api.createKey({ name: "my-app", upstream: "mock" }));
    await p.setPrices("my-model");

    const models = () => p.send("GET", "/v1/models");
    const chat = (model: string) => p.chat(`{"model":"${model}","messages":[]}`);
    for (const answer of [await models(), await chat("my-model"), await chat("my-finetune-xyz")]) {
      assert.equal(answer.status, 200, `uncapped: ${answer.body}`);
    }
    // Events reach the store a moment after the response.
    let events: Schemas["Event"][] = [];
    await eventually(
      async () => {
        ({ events } = await api.events({ key: p.keyId, limit: 10 }));
        return events.length >= 3 || undefined;
      },
      () => `the three requests are not in the events: ${JSON.stringify(events)}`,
    );

    const policy = { daily_cap_micro: 5_000_000 };
    const preview = await api.previewKeyPolicy(p.keyId, policy);
    assert.deepEqual([preview.key_id, preview.requests], [p.keyId, 2], JSON.stringify(preview));
    assert.deepEqual(preview.refused, [
      { code: "unknown_model_price", model: "my-finetune-xyz", requests: 1 },
      { code: "unmetered_request", operation: "GET /v1/models", requests: 1 },
    ]);

    await p.setPolicy(policy);
    wantError(await models(), 403, "unmetered_request");
    wantError(await chat("my-finetune-xyz"), 403, "unknown_model_price");
    const priced = await chat("my-model");
    assert.equal(priced.status, 200, `the priced model, which no warning named: ${priced.body}`);
  });
});
