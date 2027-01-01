import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../../testing/adminapi.ts";

test("the API makes, lists, shows, updates and resets a canary without leaking its secret", async (t) => {
  const { call, bearer } = await api(t);
  const createdReply = await call(
    "POST",
    "/admin/v1/canaries",
    JSON.stringify({ name: "decoy", planted: "the deploy repo's .env", format: "shell", tags: ["prod"], ignore: ["192.0.2.0/24"] }),
    bearer,
  );
  assert.equal(createdReply.status, 201);
  const created = createdReply.json() as { canary: { id: string; state: string }; secret: string; format: string; snippet: string };
  assert.ok(created.secret.startsWith(`kmn_${created.canary.id}_`));
  assert.equal(created.format, "shell");
  assert.equal(created.snippet, `export OPENAI_API_KEY=${created.secret}\n`);
  assert.equal(created.canary.state, "armed");
  const { id } = created.canary;

  for (const target of ["/admin/v1/canaries", `/admin/v1/canaries/${id}`, `/admin/v1/keys/${id}`, "/admin/v1/keys?name=decoy"]) {
    const r = await call("GET", target, undefined, bearer);
    assert.equal(r.status, 200, target);
    assert.ok(!r.text.includes(created.secret), target);
  }
  const list = (await call("GET", "/admin/v1/canaries", undefined, bearer)).json() as { canaries: { id: string }[] };
  assert.deepEqual(list.canaries.map((c) => c.id), [id]);
  const keys = (await call("GET", "/admin/v1/keys", undefined, bearer)).json() as { keys: unknown[] };
  assert.deepEqual(keys.keys, []);

  const updated = await call("PATCH", `/admin/v1/canaries/${id}`, JSON.stringify({ planted: "the wiki", ignore: [] }), bearer);
  assert.equal(updated.status, 200);
  const body = updated.json() as { planted: string; ignore: string[] };
  assert.deepEqual([body.planted, body.ignore], ["the wiki", []]);

  const reset = await call("POST", `/admin/v1/canaries/${id}/reset`, undefined, bearer);
  assert.equal(reset.status, 200);
  assert.equal((reset.json() as { state: string }).state, "armed");
});

test("the API refuses invalid canary requests and requires auth", async (t) => {
  const { call, bearer } = await api(t);
  for (const bad of ["{}", '{"planted":"x","format":"yaml"}', '{"planted":"x","ignore":["0.0.0.0/0"]}', '{"planted":"x","unknown":1}']) {
    assert.equal((await call("POST", "/admin/v1/canaries", bad, bearer)).status, 400, bad);
  }
  assert.equal((await call("GET", "/admin/v1/canaries/nokey123", undefined, bearer)).status, 404);
  assert.equal((await call("POST", "/admin/v1/canaries/nokey123/reset", undefined, bearer)).status, 404);
  assert.equal((await call("GET", "/admin/v1/canaries")).status, 401);
});
