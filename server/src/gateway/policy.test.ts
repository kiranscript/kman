// What a key is held to: paths, models, addresses, countries and its rate. spend.test.ts has its caps.
import assert from "node:assert/strict";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { Limiter } from "../limiter/limiter.ts";
import type { Key, Upstream } from "../registry/registry.ts";
import { GeoIP, unknownPlace } from "../policy/geoip.ts";
import { parseNetwork, type Address } from "../token/address.ts";
import type { GatewayOptions } from "./gateway.ts";
import { databaseOf } from "../../testing/golden.ts";
import { aKey, bearer, Mock, Proxy, t0, wantRefusal, type Sent } from "../../testing/gateway.ts";

// A gateway whose one key has this policy, and a request with it.
async function held(t: TestContext, policy: string, paths: string[] = ["* /**"], key: Partial<Key> = {}, upstream: Partial<Upstream> = {}, options: Partial<GatewayOptions> = {}) {
  const trusted = parseNetwork("127.0.0.0/8")!;
  const [proxy, mock] = await Promise.all([Proxy.open(t, { trustedProxies: () => [trusted], ...options }), Mock.open(t)]);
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

const country = { path: "country.mmdb", bytes: databaseOf("IPv6 with records of 28 bits") };
const from = (address: string) => ({ headers: { "X-Forwarded-For": address } });

test("a key locked to countries works from those, and is refused before its body is read", async (t) => {
  const { proxy, send } = await held(t, '{"allowed_countries":["US","JP"]}', undefined, {}, {}, { geoip: () => new GeoIP({ country }) });
  for (const address of ["203.0.113.7", "::ffff:203.0.113.7", "2001:db8::1"]) assert.equal((await send(from(address))).status, 200, address);
  for (const address of ["203.0.113.200", "192.0.2.1", "100.64.0.1", "8.8.8.8", "2001:db9::1"]) wantRefusal(await send(from(address)), 403, "address_not_allowed");
  const answer = await send({ method: "POST", headers: { "X-Forwarded-For": "8.8.8.8", "Transfer-Encoding": "chunked" }, body: "a body" });
  wantRefusal(answer, 403, "address_not_allowed");
  assert.deepEqual([answer.headers.connection, proxy.ended.at(-1)!.body, proxy.lines.length], ["close", undefined, 1], "nothing for the log");
});

test("a key locked to networks and countries needs both", async (t) => {
  const { send } = await held(t, '{"allowed_countries":["US"],"allowed_cidrs":["203.0.113.0/26","192.0.2.0/24"]}', undefined, {}, {}, { geoip: () => new GeoIP({ country }) });
  const statuses = [];
  for (const address of ["203.0.113.7", "203.0.113.100", "192.0.2.1"]) statuses.push((await send(from(address))).status);
  assert.deepEqual(statuses, [200, 403, 403]);
});

test("a key locked to countries is refused while kman can't tell them, and the log says why", async (t) => {
  let geoip: GeoIP | undefined;
  const { proxy, send, id } = await held(t, '{"allowed_countries":["US"]}', undefined, {}, {}, { geoip: () => geoip });
  const refused = async () => {
    wantRefusal(await send(from("203.0.113.7")), 403, "address_not_allowed");
    assert.match(proxy.lines.pop()!, new RegExp(`^level=ERROR msg="a key is locked to countries and kman has no GeoIP database, .* key=${id}$`));
  };
  await refused();
  geoip = new GeoIP({ asn: country });
  await refused();
  geoip = new GeoIP({ country });
  assert.equal((await send(from("203.0.113.7"))).status, 200, "new databases hold from the next request");
});

test("a request with a key's secret is placed, for its event, and no other is", async (t) => {
  let lookups = 0;
  const geoip = new GeoIP({ country, asn: country });
  const counting = { hasCountries: true, lookup: (address: Address | undefined) => (lookups++, geoip.lookup(address)) };
  const { proxy, send } = await held(t, "{}", undefined, {}, {}, { geoip: () => counting });
  const revoked = aKey({ status: "revoked" });
  proxy.registry.apply({ generation: 9, reset: false, upstreams: [], credentials: [], keys: [revoked.key], deletedUpstreams: [], deletedCredentials: [], deletedKeys: [] });
  await send(from("192.0.2.1"));
  assert.deepEqual(proxy.ended.at(-1)!.geo, { country: "FR", asn: 64500, asOrg: "Example Net" });
  wantRefusal(await proxy.send({ headers: { ...bearer(revoked.secret), "X-Forwarded-For": "2001:db8::1" } }), 401, "key_revoked");
  assert.deepEqual([proxy.ended.at(-1)!.geo.country, lookups], ["JP", 2]);
  wantRefusal(await proxy.send({ headers: { ...bearer("kmn_guess"), "X-Forwarded-For": "2001:db8::1" } }), 401, "invalid_key");
  assert.deepEqual([proxy.ended.at(-1)!.geo, lookups], [unknownPlace, 2], "a flood of made-up keys stays cheap");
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

test("regression F6: the limiter stays bounded under a flood of keys and addresses", { timeout: 30_000 }, async (t) => {
  const trusted = parseNetwork("127.0.0.0/8")!;
  const limiter = new Limiter({ now: () => t0, maxKeys: 64, maxAddresses: 64, invalidPerMinute: 1_000_000 });
  const [proxy, mock] = await Promise.all([Proxy.open(t, { trustedProxies: () => [trusted], limiter }), Mock.open(t)]);
  const minted = Array.from({ length: 500 }, () => aKey({ policy: '{"rpm_limit":5}' }));
  proxy.registry.apply({
    generation: 1,
    reset: false,
    upstreams: [mock.upstream],
    credentials: [{ id: "cr_test", upstreamId: mock.upstream.id, name: "main", generation: 1 }],
    keys: minted.map((m) => m.key),
    deletedUpstreams: [],
    deletedCredentials: [],
    deletedKeys: [],
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  t.after(() => agent.destroy());
  for (let i = 0; i < 2000; i++) {
    await proxy.send({ path: "/v1/x", headers: { ...bearer(`kmn_AAAAAAAA_${"B".repeat(49)}`), "X-Forwarded-For": `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` } }, agent);
    await proxy.send({ path: "/v1/x", headers: { ...bearer(minted[i % minted.length].secret), "X-Forwarded-For": `11.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` } }, agent);
  }
  assert.ok(limiter.tracked.keys <= 64 && limiter.tracked.addresses <= 64, JSON.stringify(limiter.tracked));
  assert.deepEqual(limiter.tracked, { keys: 64, addresses: 64 });
});
