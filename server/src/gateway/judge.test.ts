import assert from "node:assert/strict";
import { test } from "node:test";
import { aKey, bearer, Mock, Proxy, t0 } from "../../testing/gateway.ts";
import { Meter } from "../meter/meter.ts";
import { wouldRefuse } from "./judge.ts";

// The warnings before a policy is saved are made of trials, so every case is asked of the proxy too.
test("a trial answers as the proxy does", async (t) => {
  const [proxy, mock] = await Promise.all([Proxy.open(t), Mock.open(t)]);
  const chat = "/v1/chat/completions";
  const requests: [method: string, path: string, model: string, decoded?: string][] = [
    ["POST", chat, "m"], ["POST", chat, "m-2"], ["POST", chat, "no-such-model"], ["POST", chat, ""], ["GET", "/v1/models", ""],
    ["GET", "/v1/files/a%20b", "", "/v1/files/a b"], ["GET", "/v1/files/%C3%A9%25", "", "/v1/files/é%"], ["GET", "/admin", ""],
  ];
  const policies = [
    "{}", '{"daily_cap_micro":5000000}', '{"daily_cap_micro":1}', '{"monthly_cap_micro":5000000}', '{"allowed_models":["m"]}', '{"allowed_paths":["POST /v1/chat/completions"]}', '{"allowed_paths":["GET /v1/**"]}',
    '{"allowed_paths":["GET /v1/files/a%20b"]}', '{"soft_budget_micro":1}', "not a policy",
  ];
  const seen = new Set<string>();
  for (const profile of ["openai", "generic"]) {
    for (const policy of policies) {
      const { key, secret } = aKey({ policy });
      proxy.publish({ ...mock.upstream, profile, paths: ["* /v1/**"] }, key);
      const { key: live, upstream } = proxy.registry.lookup(key.id)!;
      const trial = new Meter({ prices: proxy.prices, monotonic: () => 0 });
      for (const [method, path, model, decoded = path] of requests) {
        const answer = await proxy.send({ method, path, body: model === "" ? undefined : JSON.stringify({ model }), headers: bearer(secret) });
        const said = String(answer.headers["x-kman-error"] ?? "");
        seen.add(said);
        assert.equal(wouldRefuse({ key: live, upstream: upstream! }, trial, t0, method, decoded, model), said === "spend_cap_reached" ? "" : said, `${profile} ${policy} ${method} ${path} ${model}`);
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["", "model_not_allowed", "path_not_allowed", "spend_cap_reached", "unknown_model_price", "unmetered_request"]);
});
