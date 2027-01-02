import assert from "node:assert/strict";
import { once } from "node:events";
import { mock, test, type TestContext } from "node:test";
import { start } from "../../testing/admin.ts";
import { apiWithKey } from "../../testing/adminapi.ts";
import { anEvent } from "../../testing/events.ts";
import { follow, type Followed } from "../../testing/streams.ts";
import { Bus } from "../events/bus.ts";
import type { Event } from "../events/event.ts";
import { addEvents } from "../store/events.ts";

const second = 1000;
const opened = ": kman event stream\n\n";

const forwarded = (keyId: string, changes: Partial<Event> = {}) =>
  anEvent({ time: start, keyId, clientIP: "203.0.113.9", country: "DE", asn: 3320, asOrg: "Deutsche Telekom", client: "openai-python/3", operation: "POST /v1/chat/completions", model: "gpt-x", ...changes });
const probing = (changes: Partial<Event> = {}) =>
  anEvent({ time: start + second, kind: "blocked", status: 401, blockedCode: "invalid_key", clientIP: "198.51.100.9", client: "none", operation: "GET /v1/models?token=hidden", ...changes });

const shownForward = (keyId: string, address = `"client_address_withheld":true`) =>
  `"time":"2026-11-24T09:30:00Z","kind":"forwarded","key_id":"${keyId}","key_name":"app",${address},"country":"DE","asn":3320,"asn_label":"Deutsche Telekom","client":"openai-python/3","operation":"POST /v1/chat/completions","model":"gpt-x","status":200}`;
const shownProbe = (address = `"client_address_withheld":true`) =>
  `"time":"2026-11-24T09:30:01Z","kind":"refused","unidentified_key":true,${address},"client":"none","operation":"GET /v1/models","status":401,"refusal_code":"invalid_key"}`;

const turn = (served: Awaited<ReturnType<typeof apiWithKey>>, on: boolean) => served.call("PATCH", "/admin/v1/settings", `{"expose_client_addresses":${on}}`, served.bearer);

test("the stored events come newest first, and their addresses only when that is turned on", async (t) => {
  const served = await apiWithKey(t, { geoip: () => ({ country: true, asn: true }) });
  const { get, keyId, store } = served;
  store.do((tx) => addEvents(tx, [forwarded(keyId), probing()]));
  const geoip = `"geoip":{"country":true,"asn":true}}\n`;
  assert.equal((await get("/events")).text, `{"events":[{"id":2,${shownProbe()},{"id":1,${shownForward(keyId)}],"more":false,"client_addresses_withheld":true,${geoip}`);
  await turn(served, true);
  assert.equal(
    (await get("/events")).text,
    `{"events":[{"id":2,${shownProbe(`"client_address":"198.51.100.9"`)},{"id":1,${shownForward(keyId, `"client_address":"203.0.113.9"`)}],"more":false,${geoip}`,
  );
  store.do((tx) => addEvents(tx, [anEvent({ time: start, keyId })]));
  assert.ok(!(await get("/events?limit=1")).text.includes("client_address")); // over a Unix socket there is none to withhold
});

test("the events are filtered by key, kind, refusal code and time, and paged", async (t) => {
  const { get, keyId, store } = await apiWithKey(t);
  store.do((tx) =>
    addEvents(tx, [
      forwarded(keyId), // 1
      forwarded(keyId, { kind: "session", time: start + second }), // 2
      forwarded(keyId, { kind: "blocked", blockedCode: "key_disabled", time: start + 2 * second }), // 3
      probing({ time: start + 3 * second }), // 4
    ]),
  );
  const ids = async (query: string) => {
    const page = (await get(`/events?${query}`)).json() as { events: { id: number }[]; more: boolean; next_before?: number };
    return [page.events.map(({ id }) => id), page.more, page.next_before];
  };
  const at = (seconds: number) => new Date(start + seconds * second).toISOString();
  assert.deepEqual(await ids(`key=${keyId}`), [[3, 2, 1], false, undefined]);
  assert.deepEqual(await ids("kind=forwarded"), [[2, 1], false, undefined]);
  assert.deepEqual(await ids("kind=refused"), [[4, 3], false, undefined]);
  assert.deepEqual(await ids("code=invalid_key"), [[4], false, undefined]);
  assert.deepEqual(await ids(`since=${at(1)}&until=${at(3)}`), [[3, 2], false, undefined]);
  assert.deepEqual(await ids("limit=2"), [[4, 3], true, 3]);
  assert.deepEqual(await ids("limit=2&before=3"), [[2, 1], false, undefined]);
});

test("events that can't be given are refused, stored or live", async (t) => {
  const { get } = await apiWithKey(t, { events: new Bus(silent) });
  const cases: [path: string, status: number, message: string][] = [
    ["/events?kind=blocked&limit=-1", 400, `kind "blocked" is not one of forwarded or refused`],
    ["/events?limit=1001&before=-1", 400, "limit must be from 1 to 1000"],
    ["/events?limit=-1", 400, "limit must be from 1 to 1000"],
    ["/events?before=-1", 400, "before must not be negative"],
    ["/events?since=2026-11-24T09:30:00Z&until=2026-11-24T09:30:00Z", 400, "until must be after since"],
    ["/events?key=nope", 404, "key nope does not exist"],
    ["/events/stream?kind=blocked", 400, `kind "blocked" is not one of forwarded or refused`],
    ["/events/stream?key=nope", 404, "key nope does not exist"],
  ];
  for (const [path, status, message] of cases) {
    const reply = await get(path);
    assert.deepEqual([reply.status, (reply.json() as { error: { message: string } }).error.message], [status, message], path);
  }
});

test("a canary's events say where it was planted", async (t) => {
  const bus = new Bus(silent);
  const { get, keyId, store, port, bearer } = await apiWithKey(t, { events: bus });
  store.do((tx) => {
    tx.run("plant", "UPDATE virtual_keys SET kind = 'canary', name = NULL WHERE key_id = ?", keyId);
    tx.run("plant", "INSERT INTO canaries (key_id, planted, armed_at) VALUES (?, 'the wiki', 1)", keyId);
    addEvents(tx, [forwarded(keyId)]);
  });
  assert.ok((await get("/events")).text.includes(`"key_id":"${keyId}","planted":"the wiki",`));
  const stream = await follow({ port, path: "/admin/v1/events/stream", headers: bearer });
  bus.emit([forwarded(keyId)]);
  await stream.until(`"key_id":"${keyId}","planted":"the wiki",`);
});

const silent = { info: () => {}, warn: () => {}, error: () => {} };

type Live = Awaited<ReturnType<typeof apiWithKey>> & { bus: Bus; open: (query?: string) => Promise<Followed> };

async function live(t: TestContext): Promise<Live> {
  const bus = new Bus(silent);
  const served = await apiWithKey(t, { events: bus });
  return { ...served, bus, open: (query = "") => follow({ port: served.port, path: `/admin/v1/events/stream${query}`, headers: served.bearer }) };
}

test("the stream carries the events it asks for as they happen, and follows the setting for addresses", async (t) => {
  const served = await live(t);
  const { bus, open, keyId } = served;
  const [all, ofKey, refused, code] = await Promise.all(["", `?key=${keyId}`, "?kind=refused", "?code=key_disabled&kind=forwarded"].map(open));
  assert.deepEqual([all.status, all.headers["content-type"], all.headers["cache-control"], all.headers["x-accel-buffering"]], [200, "text/event-stream", "no-store", "no"]);
  bus.emit([forwarded(keyId), probing()]);
  await all.until(shownProbe());
  assert.equal(all.text(), `${opened}data: {${shownForward(keyId)}\n\ndata: {${shownProbe()}\n\n`);
  await turn(served, true);
  bus.emit([forwarded(keyId), probing()]);
  await all.until(shownProbe(`"client_address":"198.51.100.9"`));
  await turn(served, false);
  bus.emit([forwarded(keyId, { model: "last" }), probing({ model: "last" })]);
  await all.until(`"model":"last","status":401`);
  assert.equal(all.text().split("client_address\":").length - 1, 2); // while it was on
  await Promise.all([ofKey.until(`"model":"last"`), refused.until(`"model":"last"`)]);
  assert.deepEqual([ofKey, refused, code].map((stream) => stream.text().split("data: ").length - 1), [3, 3, 0]);
  assert.ok(!ofKey.text().includes("refused") && !refused.text().includes("forwarded"));
});

test("a stream says that it is alive every 15 seconds", async (t) => {
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const { open } = await live(t);
  const stream = await open();
  await stream.until(opened);
  mock.timers.tick(14_999);
  mock.timers.tick(1);
  await stream.until(": keepalive\n\n");
  mock.timers.tick(15_000);
  await stream.until(": keepalive\n\n: keepalive\n\n");
  assert.equal(stream.text(), `${opened}: keepalive\n\n: keepalive\n\n`);
});

const count = (stream: Followed) => stream.text().split('data: {"time"').length - 1;

// Sends events until a stream loses some, which is the one that nobody reads: each batch waits until reader has the one
// before. Returns how many were sent.
async function overrun(bus: Bus, reader: Followed): Promise<number> {
  const event = probing({ model: "m".repeat(4000) });
  const batch = Array.from({ length: 64 }, () => event);
  await reader.until(opened);
  let [sent, size] = [0, 0];
  while (!bus.dropped.get("event-stream")) {
    assert.ok(sent < 100_000, "a stream that nobody reads holds everything");
    bus.emit(batch);
    sent += batch.length;
    if (size === 0) {
      while (count(reader) < sent || !reader.text().endsWith("\n\n")) await once(reader.res, "data");
      size = (reader.text().length - opened.length) / sent;
    }
    while (reader.text().length < opened.length + sent * size) await once(reader.res, "data");
  }
  return sent;
}

test("a reader that stops reading loses events and is told how many, and no one else loses any", async (t) => {
  const { bus, open, keyId } = await live(t);
  const [slow, quick, other] = await Promise.all([open(), open(), open("?key=" + keyId)]);
  slow.res.pause();
  const sent = await overrun(bus, quick);
  bus.emit([forwarded(keyId)]);
  await Promise.all([other.until("gpt-x"), quick.until("gpt-x")]); // while the slow one still reads nothing
  assert.equal(count(slow), 0);
  slow.res.resume();
  const told = () => Number([...slow.text().matchAll(/\n\nevent: dropped\ndata: \{"missed":(\d+)\}\n\n/g)].at(-1)?.[1] ?? 0);
  while (count(slow) + told() < sent + 1) await once(slow.res, "data");
  assert.equal(told(), bus.dropped.get("event-stream"));
  assert.ok(told() > 0);
  assert.equal(count(slow) + told(), sent + 1);
  assert.equal(count(quick), sent + 1);
  assert.ok(!quick.text().includes("dropped") && !other.text().includes("dropped"));
});

test("there are 16 streams at the most, each gives its place back, and none is left when kman stops", async (t) => {
  const { admin, bus, open, get } = await live(t);
  const streams = await Promise.all(Array.from({ length: 16 }, () => open()));
  const refused = await get("/events/stream");
  assert.deepEqual([refused.status, refused.text], [409, `{"error":{"code":"conflict","message":"16 event streams are open already, which is the most; close one first"}}\n`]);
  streams[0].leave();
  let freed: Followed;
  do freed = await open();
  while (freed.status !== 200);
  freed.res.pause();
  await overrun(bus, streams[1]);
  admin.stopEventStreams();
  assert.deepEqual(new Set(await Promise.all(streams.slice(1).map(({ ended }) => ended))), new Set(["ended"]));
  freed.res.resume();
  assert.match(await freed.ended, /^(ended|cut off)$/);
  assert.equal((await get("/events/stream")).text, `{"error":{"code":"conflict","message":"kman is shutting down"}}\n`);
});

test("a kman with no gateway has no live events", async (t) => {
  const { get } = await apiWithKey(t);
  assert.equal((await get("/events/stream")).text, `{"error":{"code":"conflict","message":"this kman process serves no requests, so it has no live events"}}\n`);
});

test("addresses are withheld when the setting can't be read", async (t) => {
  const served = await live(t);
  const { bus, open, keyId, store } = served;
  await turn(served, true);
  const stream = await open();
  const failing = mock.method(store, "do", () => assert.fail("the disk is gone"));
  bus.emit([forwarded(keyId)]);
  await stream.until(`"client_address_withheld":true`);
  failing.mock.restore();
  assert.ok(!stream.text().includes("203.0.113.9") && !stream.text().includes("key_name"));
});

test("HEAD on /admin/v1/events/stream ends immediately without holding stream slots", async (t) => {
  const { admin, call, bearer, open } = await live(t);
  for (let i = 0; i < 20; i++) {
    const reply = await call("HEAD", "/admin/v1/events/stream", undefined, bearer);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["content-type"], "text/event-stream");
  }
  const streams = await Promise.all(Array.from({ length: 16 }, () => open()));
  assert.ok(streams.every(({ status }) => status === 200));
  admin.stopEventStreams();
  await Promise.all(streams.map(({ ended }) => ended));
});
