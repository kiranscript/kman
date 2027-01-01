import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../../testing/adminapi.ts";

test("the API reports exposure findings for active unlocked keys", async (t) => {
  const { call, bearer } = await api(t);
  assert.equal((await call("GET", "/admin/v1/exposure")).status, 401);
  assert.equal((await call("POST", "/admin/v1/upstreams", '{"name":"openai","preset":"openai"}', bearer)).status, 201);
  assert.equal((await call("POST", "/admin/v1/credentials", '{"name":"main","upstream":"openai","secret":"sk-real-secret-012345"}', bearer)).status, 201);
  assert.equal((await call("POST", "/admin/v1/keys", '{"name":"open","upstream":"openai"}', bearer)).status, 201);
  assert.equal((await call("POST", "/admin/v1/keys", '{"name":"locked","upstream":"openai","policy":{"allowed_cidrs":["203.0.113.0/24"]}}', bearer)).status, 201);
  assert.equal((await call("POST", "/admin/v1/canaries", '{"name":"decoy","planted":"wiki"}', bearer)).status, 201);

  const got = await call("GET", "/admin/v1/exposure", undefined, bearer);
  assert.equal(got.status, 200);
  const body = got.json() as { keys_checked: number; findings: { name: string; rule: string; fix: string }[] };
  assert.equal(body.keys_checked, 2);
  assert.deepEqual(body.findings.map((f) => [f.name, f.rule]), [["open", "open_to_every_address"]]);
});
