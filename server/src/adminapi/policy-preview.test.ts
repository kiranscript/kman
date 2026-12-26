import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "../../testing/admin.ts";
import { apiWithKey } from "../../testing/adminapi.ts";
import { anEvent } from "../../testing/events.ts";
import { addEvents, dayMs, hourMs } from "../store/events.ts";
import type { Options } from "../admin/service.ts";

// Stands in for the proxy's rules: with a cap it refuses what names no model or one with no price, and with a list of
// models every other.
const judge: Options["tryPolicy"] = (upstream, _version, policy) => (method, path, model) => {
  assert.deepEqual([upstream.name, /^(GET|POST)$/.test(method), path.startsWith("/v1/")], ["openai", true, true]);
  if (!policy.includes("daily_cap_micro") && !policy.includes("allowed_models")) return "";
  if (model === "") return "unmetered_request";
  return model === "m" ? "" : policy.includes("allowed_models") ? "model_not_allowed" : "unknown_model_price";
};

test("a preview counts what the key sent in the last week that the policy would refuse and its own doesn't", async (t) => {
  const { call, bearer, keyId, store, audit } = await apiWithKey(t, { tryPolicy: judge });
  const sent = (operation: string, model: string, hours: number) => anEvent({ keyId, operation, model, time: start - hours * hourMs });
  store.do((tx) =>
    addEvents(tx, [
      sent("GET /v1/models", "", 1), sent("GET /v1/models?key=x", "", 2), sent("GET /v1/models", "", 3),
      sent("POST /v1/chat/completions", "my-finetune", 1), sent("POST /v1/embeddings", "my-finetune", 1), sent("POST /v1/chat/completions", "m", 1),
      sent("GET /v1/models", "", (8 * dayMs) / hourMs), // before the week
      anEvent({ keyId, operation: "GET /v1/models", time: start, kind: "blocked", blockedCode: "unmetered_request" }), // refused as it is
    ]),
  );
  const before = audit().length;
  const preview = (policy: string, id = keyId) => call("POST", `/admin/v1/keys/${id}/policy-preview`, policy, bearer);
  const head = `{"key_id":"${keyId}","since":"2026-11-17T09:30:00Z",`;
  assert.equal(
    (await preview(`{"policy":{"daily_cap_micro":5000000}}`)).text,
    `${head}"requests":5,"refused":[{"code":"unmetered_request","operation":"GET /v1/models","requests":3},{"code":"unknown_model_price","model":"my-finetune","requests":2}]}\n`,
  );
  assert.equal(audit().length, before);

  assert.equal((await call("PATCH", `/admin/v1/keys/${keyId}`, `{"policy":{"daily_cap_micro":5000000}}`, bearer)).status, 200);
  assert.equal((await preview(`{"policy":{"allowed_models":["m"]}}`)).text, `${head}"requests":0,"refused":[]}\n`); // its policy refuses those already
  assert.equal((await preview(`{"policy":{"nonsense":1}}`)).status, 400);
  assert.equal((await preview(`{"policy":{}}`, "nope")).status, 404);
  store.do((tx) => tx.run("plant", "UPDATE virtual_keys SET kind = 'canary', credential_id = NULL WHERE key_id = ?", keyId));
  assert.equal((await preview(`{"policy":{}}`)).text, `${head}"requests":0,"refused":[]}\n`);
});
