// What becomes of events on the control thread: handed on, saved and counted.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { textLogger } from "../token/log.ts";
import { anEvent } from "../../testing/events.ts";
import { Bus } from "./bus.ts";
import type { Event } from "./event.ts";
import { Metrics } from "./metrics.ts";
import { Writer } from "./writer.ts";

const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => anEvent({ time: from + i }));
const times = (events: readonly Event[]) => events.map(({ time }) => time);

function logged() {
  const lines: string[] = [];
  return { lines, log: textLogger((line) => lines.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0) };
}

test("a subscriber gets the events it wants, and one that is behind loses the newest, and is told how many", () => {
  const { log } = logged();
  const bus = new Bus(log);
  let ready = 0;
  const odd = bus.subscribe("stream", { most: 3, match: ({ time }) => time % 2 === 1, ready: () => ready++ });
  bus.emit(many(4));
  bus.emit(many(6, 4));
  assert.deepEqual([times(odd.take(2)), odd.dropped, ready], [[1, 3], 2, 1]);
  assert.deepEqual([times(odd.take(9)), times(odd.take(9))], [[5], []]);
  bus.emit([anEvent({ time: 11 })]);
  assert.deepEqual([ready, times(odd.take(9)), odd.dropped], [2, [11], 2]);
  const all = bus.subscribe("stream", { most: 1, ready: () => {} });
  bus.unsubscribe(odd);
  bus.emit(many(3));
  assert.deepEqual([times(all.take(9)), all.dropped, times(odd.take(9))], [[0], 2, []]);
  assert.deepEqual([...bus.dropped], [["stream", 4]]); // also of the one that left
});

test("a listener that fails is logged, and the others get the events all the same", () => {
  const { log, lines } = logged();
  const bus = new Bus(log);
  const got: Event[] = [];
  bus.listen("broken", () => {
    throw new Error("oops");
  });
  bus.listen("store", (events) => void got.push(...events));
  bus.emit(many(2));
  assert.deepEqual([times(got), [...bus.dropped], lines], [[0, 1], [["broken", 0], ["store", 0]], ['level=ERROR msg="a listener of events failed" listener=broken err=oops']]);
});

// A writer whose store takes what comes, or refuses it while down is set.
function writer(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { log, lines } = logged();
  const store = { batches: [] as number[][], tries: 0, down: false };
  const w = new Writer((events) => {
    store.tries++;
    if (store.down) throw new Error("disk full");
    store.batches.push(times(events));
  }, log);
  return { w, store, lines, tick: () => t.mock.timers.tick(5000) };
}

test("events are saved together: 400 at once, or what has come within 5 seconds", (t) => {
  const { w, store, tick } = writer(t);
  tick();
  assert.equal(store.tries, 0);
  w.add(many(3));
  assert.equal(store.tries, 0);
  tick();
  w.add(many(399, 3));
  w.add(many(2, 402));
  assert.deepEqual(store.batches.map((batch) => [batch[0], batch.length]), [[0, 3], [3, 401]]);
  assert.deepEqual([w.written, w.failures, w.lost], [404, 0, 0]);
});

test("events that could not be saved are kept in order up to a bound, and tried again only in time", (t) => {
  const { w, store, lines, tick } = writer(t);
  store.down = true;
  w.add(many(400));
  w.add(many(10_000, 400));
  assert.deepEqual([store.tries, w.lost], [1, 400]);
  tick();
  assert.deepEqual([store.tries, w.failures], [2, 2]);
  store.down = false;
  tick();
  assert.deepEqual([store.batches.map((batch) => [batch[0], batch.length]), w.written, w.lost], [[[400, 10_000]], 10_000, 400]);
  assert.deepEqual(lines, [400, 10_000].map((n) => `level=ERROR msg="events could not be saved; they will be retried" count=${n} err="disk full"`));
  w.add(many(400));
  assert.equal(store.tries, 4);
});

test("what is left is saved at the end, or counted as lost", (t) => {
  const { w, store, lines, tick } = writer(t);
  w.add(many(2));
  w.finish();
  assert.deepEqual([store.batches, w.written], [[[0, 1]], 2]);
  store.down = true;
  w.add(many(3));
  w.finish();
  tick();
  assert.deepEqual([w.lost, w.failures, store.tries, lines.at(-1)], [3, 1, 2, 'level=ERROR msg="events could not be saved and are lost" count=3']);
});

test("the metrics are Prometheus's text, with numbers as Go writes them", () => {
  const metrics = new Metrics();
  metrics.count([
    anEvent({ keyId: "b", upstreamId: "up", status: 200, tokensIn: 1_000_000, tokensOut: 999_999, costMicro: 22n }),
    anEvent({ keyId: "b", upstreamId: "up", status: 201, tokensIn: 234_567, tokensCached: 1, tokensCacheWrite: 2, tokensAudioIn: 3, tokensAudioOut: 4 }),
    anEvent({ keyId: "a", upstreamId: "up", status: 502, blockedCode: "upstream_unavailable", costMicro: 0n }),
    anEvent({ keyId: "a", upstreamId: "up", status: 0, costMicro: 1_500_000n }),
    anEvent({ keyId: "a", kind: "blocked", blockedCode: "rate_limited", status: 429, tokensIn: 5 }),
    anEvent({ keyId: "", kind: "blocked", blockedCode: "invalid_key", status: 401 }),
  ]);
  const more = { name: "more", help: "More.", type: "gauge" as const, samples: () => [{ value: 12_345_678.25 }, { labels: { b: "2", a: 'q"\\\n' }, value: 0 }] };
  assert.equal(
    metrics.text([more]),
    `# HELP kman_requests_total Requests forwarded to an upstream, by key, upstream and the status the app was sent.
# TYPE kman_requests_total counter
kman_requests_total{key_id="a",status_class="5xx",upstream_id="up"} 1
kman_requests_total{key_id="a",status_class="none",upstream_id="up"} 1
kman_requests_total{key_id="b",status_class="2xx",upstream_id="up"} 2
# HELP kman_blocked_requests_total Requests kman refused, by key and error code.
# TYPE kman_blocked_requests_total counter
kman_blocked_requests_total{code="invalid_key",key_id=""} 1
kman_blocked_requests_total{code="rate_limited",key_id="a"} 1
# HELP kman_tokens_total Tokens reported by upstreams, by key and kind.
# TYPE kman_tokens_total counter
kman_tokens_total{key_id="b",type="audio_input"} 3
kman_tokens_total{key_id="b",type="audio_output"} 4
kman_tokens_total{key_id="b",type="cache_write"} 2
kman_tokens_total{key_id="b",type="cached"} 1
kman_tokens_total{key_id="b",type="input"} 1.234567e+06
kman_tokens_total{key_id="b",type="output"} 999999
# HELP kman_cost_usd_total Cost of forwarded requests in US dollars, by key. Estimates are included.
# TYPE kman_cost_usd_total counter
kman_cost_usd_total{key_id="a"} 1.5
kman_cost_usd_total{key_id="b"} 2.2e-05
# HELP kman_unpriced_requests_total Forwarded requests whose cost is unknown, by key.
# TYPE kman_unpriced_requests_total counter
kman_unpriced_requests_total{key_id="b"} 1
# HELP more More.
# TYPE more gauge
more 1.234567825e+07
more{a="q\\"\\\\\\n",b="2"} 0
`,
  );
});
