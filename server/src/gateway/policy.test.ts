// What a key is held to: paths, models, addresses, its rate, and what this build can't enforce yet.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Limiter } from "../limiter/limiter.ts";
import type { Key, Upstream } from "../registry/registry.ts";
import { parseNetwork } from "../token/address.ts";
import { aKey, bearer, Mock, Proxy, t0, wantRefusal, type Sent } from "../../testing/gateway.ts";

// A gateway whose one key has this policy, and a request with it.
async function held(t: TestContext, policy: string, paths: string[] = ["* /**"], key: Partial<Key> = {}, upstream: Partial<Upstream> = {}) {
  const trusted = parseNetwork("127.0.0.0/8")!;
  const [proxy, mock] = await Promise.all([Proxy.open(t, { trustedProxies: () => [trusted] }), Mock.open(t)]);
  const minted = aKey({ policy, ...key });
  proxy.publish({ ...mock.upstream, paths, ...upstream }, minted.key);
  const send = ({ headers, ...sent }: Omit<Sent, "headers"> & { headers?: Record<string, string> } = {}) => proxy.send({ ...sent, headers: { ...bearer(minted.secret), ...headers } });
  return { proxy, mock, send, id: minted.key.id };
}

test("an upstream's path list holds every key on it, by the path as it was sent", async (t) => {
  const { mock, send } = await held(t, "{}", ["POST /v1/chat/completions", "GET /v1/models"]);
  for (const [method, path] of [["POST", "/v1/chat/completions"], ["GET", "/v1/models?limit=2"], ["GET", "/v1/%6dodels"]]) {
    assert.equal((await send({ method, path })).status, 200, path);
    assert.equal(mock.got.pop()!.url, path);
  }
  const refused = [["GET", "/v1/chat/completions"], ["POST", "/v1/batches"], ["DELETE", "/v1/models"], ["GET", "/v1/models/../files"], ["GET", "/v1/models/%2e%2e/files"], ["GET", "//v1/models"], ["GET", "/v1/models/"], ["GET", "/v1/a%2Fb"]];
  for (const [method, path] of refused) wantRefusal(await send({ method, path }), 403, "path_not_allowed");
  assert.equal(mock.got.length, 0);
});

test("a key's own path list takes the place of its upstream's", async (t) => {
  const { send } = await held(t, '{"allowed_paths":["POST /v1/batches"]}', ["POST /v1/chat/completions"]);
  assert.equal((await send({ method: "POST", path: "/v1/batches" })).status, 200);
  wantRefusal(await send({ method: "POST", path: "/v1/chat/completions" }), 403, "path_not_allowed");
});

test("a model allowlist refuses other models, and a request with none that kman can read", async (t) => {
  const { mock, send } = await held(t, '{"allowed_models":["m","m-*"]}');
  const post = (body: string) => send({ method: "POST", body });
  for (const model of ["o1", "M", "n", ""]) wantRefusal(await post(`{"model":"${model}"}`), 403, "model_not_allowed");
  for (const body of ['{"input":"x"}', '{"model":"m","model":"o1"}', '{"model":"m","Model":"o1"}', "model=m"]) {
    const answer = await post(body);
    wantRefusal(answer, 403, "unmetered_request");
    assert.match(answer.body, /limited to certain models/);
  }
  assert.equal(mock.got.length, 0);
});

// Until #311 there is no meter, so the spend of a capped key and the price of a model can't be held to anything.
test("a key that may send only metered requests is refused while nothing meters them", async (t) => {
  for (const policy of ['{"daily_cap_micro":1000000}', '{"monthly_cap_micro":1000000}', '{"allowed_models":["m"]}']) {
    const { mock, send } = await held(t, policy);
    wantRefusal(await send({ method: "POST", body: '{"model":"m"}' }), 503, "store_unavailable");
    assert.equal(mock.got.length, 0);
  }
});

test("a policy that can't be read allows nothing, and the log says so", async (t) => {
  const { proxy, mock, send, id } = await held(t, '{"from":"a newer kman"}', ["* /**"], { policyVersion: 99 });
  wantRefusal(await send({ path: "/v1/x" }), 403, "path_not_allowed");
  assert.equal(mock.got.length, 0);
  assert.match(proxy.lines[1], new RegExp(`^level=ERROR msg="a key's policy cannot be read, so it allows nothing" key=${id} err="policy version 99: `));
  assert.ok(!proxy.lines.join().includes("/v1/x"));
  for (const policy of ["", "[]", "null", '{"unknown":1}', '{"rpm_limit":']) wantRefusal(await (await held(t, policy)).send(), 403, "path_not_allowed");
});

test("a path that an upstream may read differently is refused, however much is allowed", async (t) => {
  const { mock, send } = await held(t, "{}");
  for (const path of ["/v1/models/../files", "/v1/models/%2e%2e/files", "//v1/models", "/v1/a%2Fb", "/v1/a%5cb", "/v1/.", "/v1/%zz"]) wantRefusal(await send({ path }), 403, "path_not_allowed");
  assert.equal(mock.got.length, 0);
});

test("a path list that can't be read allows nothing", async (t) => {
  const { send } = await held(t, "{}", ["everything"]);
  wantRefusal(await send(), 403, "path_not_allowed");
});

test("a key locked to networks works from those, and is refused before its body is read", async (t) => {
  const { proxy, send } = await held(t, '{"allowed_cidrs":["203.0.113.0/24"]}');
  assert.equal((await send({ headers: { "X-Forwarded-For": "203.0.113.7" } })).status, 200);
  const promised = { "X-Forwarded-For": "198.51.100.1", "Transfer-Encoding": "chunked" };
  const answer = await send({ method: "POST", headers: promised, body: "a body" });
  wantRefusal(answer, 403, "address_not_allowed");
  assert.deepEqual([answer.headers.connection, proxy.ended.at(-1)!.body], ["close", undefined]);
});

test("a key locked to countries is refused while kman can't tell them, and the log says why", async (t) => {
  const { proxy, send, id } = await held(t, '{"allowed_countries":["US"]}');
  wantRefusal(await send({ headers: { "X-Forwarded-For": "203.0.113.7" } }), 403, "address_not_allowed");
  assert.match(proxy.lines[1], new RegExp(`^level=ERROR msg="a key is locked to countries and kman has no GeoIP database, .* key=${id}$`));
});

test("a key over its requests a minute waits, and no other key does", async (t) => {
  const { proxy, mock, send } = await held(t, '{"rpm_limit":3}');
  const free = aKey();
  proxy.registry.apply({ generation: 9, reset: false, upstreams: [], credentials: [], keys: [free.key], deletedUpstreams: [], deletedCredentials: [], deletedKeys: [] });
  for (let i = 0; i < 3; i++) assert.equal((await send()).status, 200);
  proxy.now += 20_500;
  const answer = await send();
  wantRefusal(answer, 429, "rate_limited");
  assert.deepEqual([answer.headers["retry-after"], mock.got.length], ["40", 3]);
  assert.equal((await proxy.send({ headers: bearer(free.secret) })).status, 200);
  proxy.now += 120_000;
  assert.equal((await send()).status, 200);
});

test("an address that guesses keys is throttled, its good key too, and no other address is", async (t) => {
  const [trusted, now] = [parseNetwork("127.0.0.0/8")!, { at: t0 }];
  const [proxy, mock] = await Promise.all([Proxy.open(t, { trustedProxies: () => [trusted], limiter: new Limiter({ now: () => now.at }) }), Mock.open(t)]);
  const [good, revoked] = [aKey(), aKey({ status: "revoked" })];
  proxy.publish(mock.upstream, good.key, revoked.key);
  const from = (address: string, secret: string) => proxy.send({ headers: { ...bearer(secret), "X-Forwarded-For": address } });
  // Whoever holds a revoked key's secret is not guessing.
  for (let i = 0; i < 31; i++) wantRefusal(await from("203.0.113.7", revoked.secret), 401, "key_revoked");
  for (let i = 0; i < 30; i++) wantRefusal(await from("203.0.113.7", "kmn_guess"), 401, "invalid_key");
  const lookups = proxy.lookups;
  const answer = await from("203.0.113.7", good.secret);
  wantRefusal(answer, 429, "rate_limited");
  assert.deepEqual([answer.headers["retry-after"], proxy.lookups], ["60", lookups]);
  assert.match(answer.body, /Too many invalid virtual keys have come from this address\. Try again in a minute\./);
  assert.equal((await from("203.0.113.8", good.secret)).status, 200);
  now.at += 120_000;
  assert.equal((await from("203.0.113.7", good.secret)).status, 200);
});
