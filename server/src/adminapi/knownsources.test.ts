import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../../testing/adminapi.ts";

test("the API adds, lists, filters, validates, and removes known sources", async (t) => {
  const { call, bearer } = await api(t);
  assert.equal((await call("GET", "/admin/v1/known-sources")).status, 401);
  assert.equal((await call("POST", "/admin/v1/upstreams", '{"name":"openai","preset":"openai"}', bearer)).status, 201);
  assert.equal((await call("POST", "/admin/v1/credentials", '{"name":"main","upstream":"openai","secret":"sk-real-secret-012345"}', bearer)).status, 201);
  const key = ((await call("POST", "/admin/v1/keys", '{"name":"my-app","upstream":"openai"}', bearer)).json() as { key: { id: string } }).key;

  const created = await call("POST", "/admin/v1/known-sources", `{"kind":"asn","value":"AS3320","label":"DTAG","key":"${key.id}"}`, bearer);
  assert.equal(created.status, 201);
  const id = (created.json() as { id: number; value: string; key_name: string }).id;
  assert.equal((created.json() as { value: string }).value, "3320");
  assert.equal((created.json() as { key_name: string }).key_name, "my-app");

  assert.equal((await call("POST", "/admin/v1/known-sources", `{"kind":"asn","value":"3320","label":"dup","key":"${key.id}"}`, bearer)).status, 409);
  assert.equal((await call("POST", "/admin/v1/known-sources", '{"kind":"cidr","value":"10.0.0.0/8","label":"too wide"}', bearer)).status, 400);

  const list = await call("GET", `/admin/v1/known-sources?key=${key.id}`, undefined, bearer);
  assert.equal(list.status, 200);
  assert.equal((list.json() as { known_sources: unknown[] }).known_sources.length, 1);
  assert.equal((await call("GET", "/admin/v1/known-sources?key=nokey000", undefined, bearer)).status, 404);

  assert.equal((await call("DELETE", "/admin/v1/known-sources/abc", undefined, bearer)).status, 400);
  assert.equal((await call("DELETE", "/admin/v1/known-sources/999", undefined, bearer)).status, 404);
  assert.equal((await call("DELETE", `/admin/v1/known-sources/${id}`, undefined, bearer)).status, 200);
  assert.equal((await call("DELETE", `/admin/v1/known-sources/${id}`, undefined, bearer)).status, 404);
});
