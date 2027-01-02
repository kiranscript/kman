// What a request costs its key, from the reservation before it is forwarded to the charge once it has ended.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test, type TestContext } from "node:test";
import type { Key, Upstream } from "../registry/registry.ts";
import type { Handler, ListenerOptions } from "../run/listeners.ts";
import { aKey, bearer, Mock, Proxy, soon, t0, wantRefusal, type Answering, type Sent } from "../../testing/gateway.ts";

const reservation = 2100n; // 400 bytes are 100 tokens in, and up to 1000 come out at twice the price
const chat = "/v1/chat/completions";
const body = JSON.stringify({ model: "m", input: "x".repeat(376) });
const usage = '{"model":"m","usage":{"prompt_tokens":50,"completion_tokens":10}}';
const cost = 70n; // of that usage

const json =
  (text: string, status = 200): Answering =>
  (_req, res) =>
    void res.writeHead(status, { "Content-Type": "application/json", "Content-Length": text.length }).end(text);

// A gateway whose one key has this policy, on an upstream that is metered.
async function spending(t: TestContext, policy: string, answer: Answering = json(usage), changes: Partial<Upstream> = {}, listening: Partial<ListenerOptions> = {}) {
  assert.equal(body.length, 400);
  const [proxy, mock] = await Promise.all([Proxy.open(t, {}, listening), Mock.open(t, answer)]);
  const { key, secret } = aKey({ policy });
  const upstream = { ...mock.upstream, profile: "openai", injectUsage: true, ...changes };
  const publish = (change: Partial<Key> = {}, to: Partial<Upstream> = {}) => proxy.publish({ ...upstream, ...to }, { ...key, ...change });
  publish();
  const send = (sent: Sent = {}) => proxy.send({ method: "POST", path: chat, body, ...sent, headers: { ...bearer(secret), ...(sent.headers as http.OutgoingHttpHeaders) } });
  const today = () => {
    const { costMicro, estimatedMicro, reservedMicro, requests, unmetered } = proxy.meter.spend(key.id, proxy.now).day;
    return { costMicro, estimatedMicro, reservedMicro, requests, unmetered };
  };
  return { proxy, mock, send, publish, today, secret };
}

const spent = (change: object = {}) => ({ costMicro: 0n, estimatedMicro: 0n, reservedMicro: 0n, requests: 0, unmetered: 0, ...change });

test("a request on a metered upstream is charged for the usage it reports", async (t) => {
  const { proxy, send, today } = await spending(t, "{}");
  assert.equal((await send()).status, 200);
  assert.deepEqual(today(), spent({ costMicro: cost, requests: 1 }));
  assert.deepEqual([proxy.ended[0].model, proxy.ended[0].charge], ["m", { micro: cost, estimated: false, unknown: false, model: "m" }]);
});

test("a request's reservation is given back before the app has the whole of the answer", async (t) => {
  type Step = "writeHead" | "write" | "end";
  const answers: [name: string, answer: Answering, completes: Step][] = [
    ["an answer with a length", json(usage), "write"],
    ["an error with a length", json('{"error":{"message":"overloaded"}}', 503), "write"],
    ["an answer with no body", (_req, res) => void res.writeHead(204).end(), "writeHead"],
    ["an empty answer", json(""), "writeHead"],
    ["an answer with no length", (_req, res) => void res.writeHead(200, { "Content-Type": "application/json" }).end(usage), "end"],
    ["an upstream that is gone", (_req, res) => void res.destroy(), "writeHead"],
  ];
  for (const [name, answer, completes] of answers) {
    const held: bigint[] = [];
    const watched: Handler = (req, res) => {
      const step = res[completes].bind(res) as (...args: unknown[]) => never;
      res[completes] = (...args: unknown[]) => {
        held.push(today().reservedMicro);
        return step(...args);
      };
      proxy.gateway.handler(req, res);
    };
    const { proxy, today, send } = await spending(t, "{}", answer, {}, { handler: watched });
    await send();
    assert.equal(held.at(-1), 0n, name);
  }
});

test("a key with a cap can't get past it by hiding its model", async (t) => {
  const { mock, send, today } = await spending(t, '{"daily_cap_micro":1000000}');
  const part = '--b\r\nContent-Disposition: form-data; name="model"\r\n\r\nm\r\n--b--';
  const requests: Sent[] = [
    { body: '{"messages":[]}' }, { body: '{"input":{"model":"m"}}' }, { body: '{"model":["m"]}' }, { path: "/v1/audio/transcriptions", body: part },
    { method: "GET", path: "/v1/models", body: "" }, { path: `${chat}?model=m`, body: "{}" }, { body: '{"Model":"m"}' }, { body: '[{"model":"m"}]' },
  ];
  for (const sent of requests) wantRefusal(await send(sent), 403, "unmetered_request");
  assert.equal(mock.got.length, 0);
  assert.deepEqual(today(), spent());
});

test("a model with no price is refused on a capped key, with what to do about it", async (t) => {
  const { mock, send } = await spending(t, '{"monthly_cap_micro":1000000}');
  const refused = async (model: string) => {
    const answer = await send({ body: JSON.stringify({ model }) });
    wantRefusal(answer, 403, "unknown_model_price");
    return (JSON.parse(answer.body) as { error: { message: string } }).error.message;
  };
  assert.equal(await refused("gpt-9"), "kman has no price for model gpt-9 on upstream mock. Set a price override in the dashboard Pricing page or via PUT /admin/v1/price-overrides.");
  // What an app wrote is not repeated just because it stands where a model's name does.
  assert.equal(
    await refused('x"; rm -rf / #'),
    "kman has no price for this model on upstream mock. Ask the operator to set a price override in the dashboard Pricing page or via PUT /admin/v1/price-overrides.",
  );
  assert.equal(mock.got.length, 0);
});

test("a key with an allowlist and no cap may send only what can be priced", async (t) => {
  const { send, today } = await spending(t, '{"allowed_models":["m","gpt-9"]}');
  wantRefusal(await send({ body: '{"model":"gpt-9"}' }), 403, "unknown_model_price");
  assert.equal((await send()).status, 200);
  assert.deepEqual(today(), spent({ costMicro: cost, requests: 1 }));
});

test("without a cap, a request that can't be priced is forwarded and counted", async (t) => {
  const { send, today } = await spending(t, "{}");
  for (const sent of [{ method: "GET", path: "/v1/models", body: "" }, { body: '{"model":"gpt-9"}' }]) assert.equal((await send(sent)).status, 200);
  assert.deepEqual(today(), spent({ unmetered: 2 }));
});

test("an upstream's errors use up no cap", async (t) => {
  let calls = 0;
  const { send, today } = await spending(t, '{"daily_cap_micro":3000}', (req, res) => json('{"error":{"message":"overloaded"}}', [429, 500, 503, 529][calls++ % 4])(req, res));
  for (let i = 0; i < 40; i++) assert.notEqual((await send()).status, 403);
  assert.deepEqual(today(), spent({ requests: 40 }));
});

test("a cap is held before a request reaches the upstream", async (t) => {
  const { mock, send, today } = await spending(t, '{"daily_cap_micro":2200}');
  for (let i = 0; i < 2; i++) assert.equal((await send()).status, 200);
  const answer = await send(); // 140 are spent, and 2100 more don't fit
  wantRefusal(answer, 403, "spend_cap_reached");
  assert.match(answer.body, /"This request would take the virtual key over its spend cap\."/);
  assert.equal(mock.got.length, 2);
  assert.deepEqual(today(), spent({ costMicro: 2n * cost, requests: 2 }));
});

test("requests sent at once never pass a cap together", async (t) => {
  const waiting: (() => void)[] = [];
  const { proxy, mock, send, today } = await spending(t, '{"daily_cap_micro":10500}', (req, res) => void waiting.push(() => void json(usage)(req, res)));
  const answers = Promise.all(Array.from({ length: 40 }, () => send()));
  await soon(() => waiting.length === 5 && proxy.ended.length === 35);
  assert.deepEqual(today(), spent({ reservedMicro: 5n * reservation }));
  for (const answer of waiting) answer();
  const statuses = (await answers).map(({ status }) => status);
  assert.deepEqual([statuses.filter((status) => status === 200).length, statuses.filter((status) => status === 403).length, mock.got.length], [5, 35, 5]);
  assert.deepEqual(today(), spent({ costMicro: 5n * cost, requests: 5 }));
});

test("a cap set after spending counts what was spent, and one lowered holds the next request", async (t) => {
  const { send, publish } = await spending(t, "{}");
  for (let i = 0; i < 3; i++) await send();
  publish({ policy: '{"daily_cap_micro":2310}' }); // 210 are spent
  assert.equal((await send()).status, 200);
  wantRefusal(await send(), 403, "spend_cap_reached");
  publish({ policy: '{"daily_cap_micro":100000}' });
  assert.equal((await send()).status, 200);
  publish({ policy: '{"monthly_cap_micro":300}' });
  wantRefusal(await send(), 403, "spend_cap_reached");
});

test("on an upstream that isn't metered, a key with a cap is refused and another has no spend", async (t) => {
  const { mock, send, publish, today } = await spending(t, '{"daily_cap_micro":1000000}', undefined, { profile: "generic" });
  wantRefusal(await send(), 403, "unmetered_request");
  assert.equal(mock.got.length, 0);
  publish({ policy: "{}" });
  assert.equal((await send()).status, 200);
  assert.deepEqual(today(), spent());
});

test("a success that reports no usage is charged its reservation as an estimate, unless its route is free", async (t) => {
  const { send, today } = await spending(t, "{}", json('{"id":"x"}'));
  await send();
  assert.deepEqual(today(), spent({ costMicro: reservation, estimatedMicro: reservation, requests: 1 }));
  for (const path of ["/v1/responses/input_tokens", "/v1/responses/input%5Ftokens"]) await send({ path });
  assert.deepEqual(today(), spent({ costMicro: reservation, estimatedMicro: reservation, requests: 3 }));
});

test("an upstream that is down costs nothing", async (t) => {
  const { send, today } = await spending(t, '{"daily_cap_micro":3000}', (_req, res) => void res.destroy());
  for (let i = 0; i < 5; i++) wantRefusal(await send(), 502, "upstream_unavailable");
  assert.deepEqual(today(), spent());
});

const estimated = spent({ costMicro: reservation, estimatedMicro: reservation, requests: 1 });
const begin: Answering = (_req, res) => void res.writeHead(200, { "Content-Type": "text/event-stream" }).write('data: {"model":"m","choices":[{"delta":{"content":"a"}}]}\n\n');

test("a stream the upstream breaks off is charged the whole reservation, as an estimate", async (t) => {
  const { send, today } = await spending(t, '{"daily_cap_micro":100000}', (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write("data: {}\n\n", () => res.destroy());
  });
  await assert.rejects(send(), "the app read a cut stream to its end as if it were whole");
  assert.deepEqual(today(), estimated);
});

test("an app that goes away is charged the whole reservation, before the upstream answers too", async (t) => {
  const { proxy, mock, today, secret } = await spending(t, "{}", (req, res) => (req.url === chat ? begin(req, res) : undefined));
  (await proxy.begin({ method: "POST", path: chat, body, headers: bearer(secret) })).destroy();
  await soon(() => proxy.ended.length === 1);
  assert.deepEqual(today(), estimated);
  const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "POST", path: "/v1/responses", headers: bearer(secret) });
  req.on("error", () => {}).end(body);
  await soon(() => mock.got.length === 2);
  req.destroy();
  await soon(() => proxy.ended.length === 2);
  assert.deepEqual(today(), spent({ costMicro: 2n * reservation, estimatedMicro: 2n * reservation, requests: 2 }));
});

test("a gateway that closes charges what is still in flight, and ends it", async (t) => {
  const { proxy, today, secret } = await spending(t, "{}", begin);
  const res = await proxy.begin({ method: "POST", path: chat, body, headers: bearer(secret) });
  assert.deepEqual(today(), spent({ reservedMicro: reservation }));
  proxy.gateway.close();
  assert.deepEqual(today(), estimated);
  await assert.rejects(once(res.resume(), "end"), { code: "ECONNRESET" });
});

test("a capped key is refused while its spend can't be saved, and works again once it is", async (t) => {
  const { proxy, send } = await spending(t, '{"daily_cap_micro":1000000}');
  await send();
  proxy.meter.notSaved(proxy.meter.takeUnsaved()!);
  proxy.now = t0 + 59_999;
  assert.equal((await send()).status, 200);
  proxy.now = t0 + 60_000;
  wantRefusal(await send(), 503, "store_unavailable");
  proxy.meter.saved();
  assert.equal((await send()).status, 200);
});

test("a price that changes during a request holds from the next one", async (t) => {
  let override = () => {};
  const { proxy, send, today } = await spending(t, "{}", (req, res) => (override(), json(usage)(req, res)));
  override = () => proxy.prices.setOverrides([{ upstreamId: "", model: "m", input: 10_000_000, output: 20_000_000, maxOutput: 1000 }]);
  await send();
  assert.equal(today().costMicro, cost);
  await send();
  assert.equal(today().costMicro, 11n * cost);
});

test("regression F1: a capped key cannot skip its cap by sending no model", async (t) => {
  const { mock, send, today } = await spending(t, '{"daily_cap_micro":1000000}');
  const multipart = '--b\r\nContent-Disposition: form-data; name="model"\r\n\r\nm\r\n--b--';
  const requests: Sent[] = [
    { body: '{"messages":[]}' },
    { body: '{"input":{"model":"m"}}' },
    { body: '{"model":["m"]}' },
    { body: '{"model":123}' },
    { body: '{"Model":"m"}' },
    { body: '[{"model":"m"}]' },
    { path: "/v1/audio/transcriptions", body: multipart },
    { body: "not json" },
    { method: "GET", path: "/v1/models", body: "" },
    { path: `${chat}?model=m`, body: "{}" },
  ];
  for (const sent of requests) wantRefusal(await send(sent), 403, "unmetered_request");
  assert.equal(mock.got.length, 0);
  assert.deepEqual(today(), spent());
});

test("regression F2: upstream errors do not charge the cap", async (t) => {
  let n = 0;
  const statuses = [429, 500, 503];
  const { send, today } = await spending(t, '{"daily_cap_micro":2100}', (req, res) => json('{"error":{"message":"err"}}', statuses[n++ % statuses.length])(req, res));
  for (let i = 0; i < 30; i++) {
    const answer = await send();
    assert.notEqual(answer.status, 403, `request ${i}: ${answer.body}`);
  }
  assert.deepEqual(today(), spent({ requests: 30 }));
});

test("regression F3: a cap added after spending counts what was spent", async (t) => {
  const { mock, send, publish, today } = await spending(t, "{}");
  for (let i = 0; i < 3; i++) assert.equal((await send()).status, 200);
  assert.deepEqual(today(), spent({ costMicro: 3n * cost, requests: 3 }));
  publish({ policy: '{"daily_cap_micro":2309}' }); // 210 spent + 2100 reserved = 2310
  wantRefusal(await send(), 403, "spend_cap_reached");
  assert.equal(mock.got.length, 3);
  publish({ policy: '{"daily_cap_micro":2310}' });
  assert.equal((await send()).status, 200);
  assert.equal(mock.got.length, 4);
});

test("cap-only keys enforce strict model parsing and endpoint-aware reservation bounds", async (t) => {
  const { mock, send, today } = await spending(t, '{"daily_cap_micro":1000000}');
  for (const sneaky of [
    '{"model":"m","model":"gpt-5"}',
    '{"model":"m","Model":"gpt-5"}',
    '{"model":"m"} trailing',
    '{"model":""}',
  ]) {
    wantRefusal(await send({ body: sneaky }), 403, "unmetered_request");
  }
  assert.equal(mock.got.length, 0);
  assert.deepEqual(today(), spent());

  // Cross-endpoint output token parameter cannot shrink a reservation.
  const tight = await spending(t, '{"daily_cap_micro":2000}');
  wantRefusal(await tight.send({ path: "/v1/chat/completions", body: '{"model":"m","max_output_tokens":1}' }), 403, "spend_cap_reached");
  wantRefusal(await tight.send({ path: "/v1/responses", body: '{"model":"m","max_tokens":1}' }), 403, "spend_cap_reached");
  assert.equal((await tight.send({ path: "/v1/chat/completions", body: '{"model":"m","max_tokens":1}' })).status, 200);
  assert.equal((await tight.send({ path: "/v1/responses", body: '{"model":"m","max_output_tokens":1}' })).status, 200);

  // Anthropic fast mode cannot be downgraded by service_tier, and conflicting service_tier falls back to dearest.
  const { profileOf } = await import("../profiles/profile.ts");
  assert.equal(profileOf("anthropic").askForReservation("/v1/messages", Buffer.from('{"model":"m","speed":"fast","service_tier":"standard","max_tokens":100}')).serviceTier, "");
  assert.equal(profileOf("anthropic").askForReservation("/v1/messages", Buffer.from('{"model":"m","max_output_tokens":1}')).maxTokens, 0);
  assert.equal(profileOf("openai").askForReservation("/v1/chat/completions", Buffer.from('{"model":"m","service_tier":"priority","service_tier":"flex"}')).serviceTier, "");
  assert.equal(profileOf("openai").askForReservation("/v1/chat/completions", Buffer.from('{"model":"m","max_tokens":1,"max_tokens":null}')).maxTokens, 0);
});
