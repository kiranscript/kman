// What a request's event says of it, and what it never holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event } from "../events/event.ts";
import type { GeoIP } from "../policy/geoip.ts";
import { mint, newKeyId } from "../token/token.ts";
import { aKey, anUpstream, bearer, behind, Mock, Proxy, soon, t0, wantRefusal } from "../../testing/gateway.ts";
import { eventOf } from "./event.ts";

const geoip = () => ({ hasCountries: true, lookup: () => ({ country: "DE", asn: 3320, asOrg: "Deutsche Telekom AG" }) }) as unknown as GeoIP;
const events = (proxy: Proxy) => proxy.ended.splice(0).map((x) => eventOf(x, proxy.now));

// An event of a key that did no more than what changes say.
const anEvent = (changes: Partial<Event>): Event => ({
  time: t0, kind: "request", keyId: "", unproven: false, rotatedAt: 0, clientIP: "127.0.0.1", country: "", asn: 0, asOrg: "", client: "none", upstreamId: "", model: "", operation: "GET /v1/things",
  status: 200, blockedCode: "", latencyMs: 0, reqBytes: 0, respBytes: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0,
  costMicro: undefined, estimated: false, priority: false, canary: false, ...changes,
});
const placed = { country: "DE", asn: 3320, asOrg: "Deutsche Telekom AG" };
const refused = (code: string, status: number, more: Partial<Event> = {}) => anEvent({ kind: "blocked", status, blockedCode: code, ...more });

test("a forwarded request's event has who, where, what and what it cost, and nothing that was said", async (t) => {
  const answer = '{"model":"m","usage":{"prompt_tokens":15,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":5}},"marked":"response"}';
  const [proxy, mock] = await Promise.all([Proxy.open(t, { geoip }), Mock.open(t, (_req, res) => {
    proxy.now += 250;
    res.writeHead(200, { "Content-Type": "application/json", "X-Marked": "marked" }).end(answer);
  })]);
  const { key, secret } = aKey();
  proxy.publish({ ...mock.upstream, profile: "openai" }, key);
  const body = '{"model":"m","messages":"marked"}';
  const sent = await proxy.send({ method: "POST", path: "/v1/chat/completions?token=marked", headers: { ...bearer(secret), "User-Agent": "OpenAI/Python 1.2.3 (marked)", "X-Marked": "marked" }, body });
  assert.equal(sent.status, 200);
  const [event] = events(proxy);
  assert.deepEqual(event, anEvent({
    keyId: key.id, ...placed, client: "openai-python/1", upstreamId: "up_test", model: "m", operation: "POST /v1/chat/completions", latencyMs: 250,
    reqBytes: body.length, respBytes: answer.length, tokensIn: 10, tokensOut: 4, tokensCached: 5, costMicro: 23n,
  }));
  assert.ok(!Object.values(event).some((value) => String(value).includes("marked") || String(value).includes(secret)));
});

test("a request at an unknown cost, or charged as an estimate, says so", async (t) => {
  const { proxy, mock, secret } = await behind(t, (req, res) => {
    if (req.url === "/broken") return void res.writeHead(200, { "Content-Length": 100 }).write("{", () => res.destroy());
    res.writeHead(req.url === "/failed" ? 500 : 200, { "Content-Type": "application/json" }).end('{"usage":{"prompt_tokens":7}}');
  });
  const post = async (path: string, body: string) => {
    await proxy.send({ method: "POST", path, headers: bearer(secret), body }).catch(() => {});
    const [{ costMicro, estimated, tokensIn, status, kind, model }] = events(proxy);
    return [costMicro, estimated, tokensIn, status, kind, model];
  };
  assert.deepEqual(await post("/generic", '{"model":"m"}'), [undefined, false, 0, 200, "request", ""]); // not metered, so nothing is read
  proxy.publish({ ...mock.upstream, profile: "openai" });
  assert.deepEqual(await post("/no-price", '{"model":"unheard-of"}'), [undefined, false, 7, 200, "request", "unheard-of"]);
  assert.deepEqual(await post("/no-model", "{}"), [undefined, false, 7, 200, "request", ""]); // the tokens it reports all the same
  assert.deepEqual(await post("/odd-model", '{"model":"m\\" OR 1"}'), [undefined, false, 7, 200, "request", ""]); // an app's own words
  assert.deepEqual(await post("/failed", '{"model":"m"}'), [7n, false, 7, 500, "request", "m"]);
  const [cost, ...broken] = await post("/broken", '{"model":"m","max_tokens":10}');
  assert.ok((cost as bigint) > 20n);
  assert.deepEqual(broken, [true, 0, 200, "request", "m"]);
});

test("a refused request's event has its code and the status the app got", async (t) => {
  const { proxy, mock } = await behind(t, undefined, { geoip });
  const cases: [changes: Parameters<typeof aKey>[0], want: Event][] = [
    [{ status: "revoked" }, refused("key_revoked", 401)],
    [{ status: "disabled" }, refused("key_disabled", 403, { priority: true })],
    [{ expiresAt: t0 }, refused("key_expired", 401)],
    [{ credentialId: "" }, refused("invalid_key", 401, { priority: true, canary: true })],
    [{ credentialId: "cr_gone" }, refused("invalid_key", 401)], // nothing to forward to, but no canary
    [{ status: "disabled", credentialId: "" }, refused("key_disabled", 403, { priority: true })],
    [{ policy: '{"allowed_paths":["GET /other"]}' }, refused("path_not_allowed", 403, { upstreamId: "up_test" })],
  ];
  for (const [changes, want] of cases) {
    const { key, secret } = aKey(changes);
    proxy.publish(mock.upstream, key);
    wantRefusal(await proxy.send({ headers: bearer(secret) }), want.status, want.blockedCode);
    assert.deepEqual(events(proxy), [{ ...want, keyId: key.id, ...placed }]);
  }
});

test("a request that names a key without its secret is the key's, and says it proves nothing", async (t) => {
  const { proxy, mock } = await behind(t, undefined, { geoip });
  const id = newKeyId();
  const [current, retired, wrong] = Array.from({ length: 3 }, () => mint("virtual key", id));
  const replacedAt = t0 - 5000;
  const { key } = aKey({ id, secrets: [{ hash: current.hash, validUntil: 0 }], retired: [{ hash: retired.hash, replacedAt, from: t0, until: t0 + 1000 }] });
  proxy.publish(mock.upstream, key);
  const use = async (secret: string) => {
    wantRefusal(await proxy.send({ headers: bearer(secret) }), 401, "invalid_key");
    return events(proxy)[0];
  };
  const unproven = refused("invalid_key", 401, { keyId: id, unproven: true, ...placed });
  assert.deepEqual(await use(wrong.reveal()), unproven);
  assert.deepEqual(await use(retired.reveal()), { ...unproven, rotatedAt: replacedAt });
  proxy.now = t0 - 1; // it is not retired yet, and works no more
  assert.deepEqual(await use(retired.reveal()), { ...unproven, time: t0 - 1 });
  proxy.now = t0 + 1000; // forgotten
  assert.deepEqual(await use(retired.reveal()), { ...unproven, time: t0 + 1000 });
  proxy.now = t0;

  // A key that no one knows is nobody's, and isn't placed. A canary's id proves nothing either, and its use is news.
  const canary = aKey({ credentialId: "" });
  proxy.publish(mock.upstream, canary.key);
  for (const secret of [mint("virtual key", newKeyId()).reveal(), mint("virtual key", canary.key.id).reveal(), "sk-not-ours"]) {
    assert.deepEqual(await use(secret), refused("invalid_key", 401));
  }
});

test("a request that found no upstream was forwarded all the same, and one whose app left has no status", async (t) => {
  const { proxy, mock, secret, key } = await behind(t, () => {});
  const headers = bearer(secret);
  const req = proxy.begin({ headers });
  req.catch(() => {});
  await soon(() => mock.got.length === 1);
  proxy.gateway.close();
  await assert.rejects(req);
  const common = { keyId: key.id, upstreamId: "up_test" };
  assert.deepEqual(events(proxy), [anEvent({ ...common, status: 0 })]);
  proxy.publish(anUpstream());
  wantRefusal(await proxy.send({ headers }), 502, "upstream_unavailable");
  assert.deepEqual(events(proxy), [anEvent({ ...common, status: 502, blockedCode: "upstream_unavailable" })]);
});

test("an operation is the method and the path in the clear, cut short, never with the query", async (t) => {
  const { proxy } = await behind(t);
  const long = "/" + "a".repeat(300);
  const cases: [method: string, target: string, operation: string][] = [
    ["GET", "/v1/%6dodels?secret=marked", "GET /v1/models"],
    ["GET", "/a%3Fb", "GET /a?b"],
    ["GET", "/caf%C3%A9/%E2%82%AC", "GET /café/€"],
    ["GET", "/%FF%C3", "GET /\ufffd\ufffd"],
    ["GET", "/%zz%4", "GET /%zz%4"],
    ["GET", long, `GET ${long.slice(0, 256)}`],
    ["GET", `/${"%C3%A9".repeat(200)}`, `GET /${"é".repeat(127)}\ufffd`],
    ["GET", "http://user:marked@elsewhere.example/v1/x?y", "GET /v1/x"],
    ["OPTIONS", "*", "OPTIONS *"],
  ];
  for (const [method, path, operation] of cases) {
    await proxy.send({ method, path });
    assert.equal(events(proxy)[0].operation, operation, path);
  }
  const socket = await proxy.dial(t, "CONNECT elsewhere.example:443 HTTP/1.1\r\nHost: elsewhere.example:443\r\n\r\n");
  await soon(() => socket.text().includes("invalid_key"));
  assert.equal(events(proxy)[0].operation, "CONNECT ");
});

test("a clock set back makes no request end before it began", async (t) => {
  const { proxy, secret } = await behind(t, (_req, res) => {
    proxy.now -= 5000;
    res.end();
  });
  await proxy.send({ headers: bearer(secret) });
  assert.equal(events(proxy)[0].latencyMs, 0);
});
