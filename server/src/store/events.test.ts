import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Event } from "../events/event.ts";
import { tempDir } from "../../testing/files.ts";
import { addEvents, callersFromEvents, dayMs, forwardedShapes, hourMs, keyAddresses, keyCallers, listEvents, type EventFilter } from "./events.ts";
import { maxPlacesPerKind, placesOf, type NewPlace, type Place } from "./places.ts";
import { beginPrune, pruneEvents } from "./prune.ts";
import { Store } from "./store.ts";
import type { Tx } from "./tx.ts";
import { hourlyUsage } from "./usage.ts";

const now = Date.UTC(2026, 10, 20, 9, 0);
const [key, other] = ["kkkk1111", "kkkk2222"];
const everything: EventFilter = { keyId: "", kinds: [], blockedCode: "", since: undefined, until: undefined, beforeId: 0 };

const event = (changes: Partial<Event> = {}): Event => ({
  time: now, kind: "request", keyId: key, unproven: false, rotatedAt: 0, clientIP: "", country: "", asn: 0, asOrg: "", client: "", upstreamId: "", model: "", operation: "",
  status: 200, blockedCode: "", latencyMs: 0, reqBytes: 0, respBytes: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0,
  costMicro: undefined, estimated: false, priority: false, canary: false, ...changes,
});
const blocked = (blockedCode: string, changes: Partial<Event> = {}) => event({ kind: "blocked", blockedCode, status: 403, ...changes });

function open(t: TestContext) {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  return { store, do: <T>(fn: (tx: Tx) => T) => store.do(fn as (tx: Tx) => never) as T, add: (...events: Event[]) => store.do((tx) => addEvents(tx, events)) };
}

const rowsOf = (tx: Tx, table: string) => tx.all<Record<string, unknown>>("read", `SELECT * FROM ${table}`).map((row) => ({ ...row }));
const plainly = <T extends object>(rows: T[]): T[] => rows.map((row) => ({ ...row }));

test("an event is stored in full, with what is not known left out, and a cost of nothing is a cost", (t) => {
  const { do: read, add } = open(t);
  add(
    event({
      clientIP: "192.0.2.1", country: "DE", asn: 3320, asOrg: "Telekom", client: "curl/8", upstreamId: "up_1", model: "m", operation: "POST /v1/x", latencyMs: 12, reqBytes: 1, respBytes: 2, tokensIn: 3,
      tokensOut: 4, tokensCached: 5, tokensCacheWrite: 6, tokensAudioIn: 7, tokensAudioOut: 8, costMicro: 0n, estimated: true,
    }),
    event({ keyId: "", kind: "blocked", status: 0 }),
  );
  const none = Object.fromEntries(["key_id", "client_ip", "country", "asn", "upstream_id", "model", "operation", "status", "blocked_code", "cost_micro", "incident_id", "client"].map((column) => [column, null]));
  const zeros = Object.fromEntries(["latency_ms", "req_bytes", "resp_bytes", "tokens_in", "tokens_out", "tokens_cached", "tokens_cache_write", "tokens_audio_in", "tokens_audio_out", "cost_estimated"].map((column) => [column, 0]));
  assert.deepEqual(read((tx) => rowsOf(tx, "events")), [
    {
      id: 1, ts: now, key_id: key, kind: "request", client_ip: "192.0.2.1", country: "DE", asn: 3320, upstream_id: "up_1", model: "m", operation: "POST /v1/x", status: 200, blocked_code: null, latency_ms: 12,
      req_bytes: 1, resp_bytes: 2, tokens_in: 3, tokens_out: 4, tokens_cached: 5, tokens_cache_write: 6, tokens_audio_in: 7, tokens_audio_out: 8, cost_micro: 0, cost_estimated: 1, incident_id: null, client: "curl/8",
    },
    { ...none, ...zeros, id: 2, ts: now, kind: "blocked" },
  ]);
});

test("each hour of a key adds up what its events used", (t) => {
  const { do: read, add } = open(t);
  const hour = { hour: now, requests: 0, blocked: 0, errors4xx: 0, errors5xx: 0, tokensIn: 0n, tokensOut: 0n, costMicro: 0n, unmetered: 0 };
  add(event({ tokensIn: 10, tokensOut: 1, costMicro: 5n }), event({ time: now + 1, status: 404 }), blocked("rate_limited", { tokensIn: 99 }), event({ keyId: "" }));
  add(event({ status: 502, costMicro: 0n }), event({ time: now - 1, costMicro: 7n }), event({ keyId: other, status: 0, tokensIn: 1 }), event({ kind: "session", status: 101, tokensIn: 5 }));
  const mine = [{ ...hour, hour: now - hourMs, requests: 1, costMicro: 7n }, { ...hour, requests: 4, blocked: 1, errors4xx: 1, errors5xx: 1, tokensIn: 15n, tokensOut: 1n, costMicro: 5n, unmetered: 2 }];
  assert.deepEqual(read((tx) => hourlyUsage(tx, now - 1, now + 5, key)), mine);
  assert.deepEqual(read((tx) => hourlyUsage(tx, now, now, "")), [{ ...mine[1], requests: 5, tokensIn: 16n, unmetered: 3 }]);
});

test("an amount out of all proportion is held to what a column takes, and the batch is kept", (t) => {
  const { do: read, add } = open(t);
  const most = 2n ** 63n - 1n;
  add(event({ costMicro: 2n ** 70n, tokensIn: 2 ** 53 }), event({ costMicro: 1n }));
  add(event({ costMicro: most }), event({ time: now + 1, costMicro: 3n }));
  assert.deepEqual(read((tx) => hourlyUsage(tx, now, now, key)).map(({ requests, costMicro, tokensIn }) => [requests, costMicro, tokensIn]), [[4, most, 2n ** 53n]]);
});

const fresh = (places: NewPlace[]) => places.map(({ keyId, kind, value, event: index }) => `${keyId}/${kind}/${value} event=${index}`);

test("a place is new to its key once, when the earliest event of the batch that shows it happened", (t) => {
  const { add } = open(t);
  assert.deepEqual(fresh(add(event({ country: "DE", asn: 3320, asOrg: "Telekom", client: "curl/8", clientIP: "192.0.2.77" }))), ["country/DE", "asn/3320", "network/192.0.2.0/24", "client/curl/8"].map((place) => `${key}/${place} event=0`));
  const second = add(
    event({ time: now + 1, country: "DE", asn: 3320, client: "curl/8" }),
    blocked("address_not_allowed", { time: now + 9, country: "FR", asn: 3215, asOrg: "Later" }),
    event({ time: now + 3, country: "NL", clientIP: "2001:db8:1:2:3::4" }),
    blocked("address_not_allowed", { time: now + 2, country: "FR", asn: 3215, asOrg: "Orange" }),
  );
  assert.deepEqual(fresh(second), [`${key}/country/FR event=3`, `${key}/asn/3215 event=3`, `${key}/country/NL event=2`, `${key}/network/2001:db8:1:2::/64 event=2`]);
  assert.deepEqual(second[1], { keyId: key, kind: "asn", value: "3215", label: "Orange", at: now + 2, event: 3 });
  assert.deepEqual(add(event({ country: "FR" })), []);
});

const place = (changes: Partial<Place>): Place => ({ kind: "country", value: "", label: "", first: now, last: now, count: 0, blocked: 0, unproven: 0, ...changes });

test("a place seen without the key's secret is told apart, is never new, and comes last", (t) => {
  const { do: read, add } = open(t);
  const guess = (changes: Partial<Event>) => blocked("invalid_key", { unproven: true, ...changes });
  assert.deepEqual(add(guess({ time: now + 5, country: "XX" }), guess({ time: now + 6, country: "DE" })), []);
  assert.deepEqual(fresh(add(event({ country: "DE" }), blocked("key_disabled", { time: now + 1, country: "FR" }))), [`${key}/country/DE event=0`, `${key}/country/FR event=1`]);
  assert.deepEqual(plainly(read((tx) => placesOf(tx, key))), [
    place({ value: "DE", last: now + 6, count: 1, blocked: 1, unproven: 1 }),
    place({ value: "FR", first: now + 1, last: now + 1, blocked: 1 }),
    place({ value: "XX", first: now + 5, last: now + 5, blocked: 1, unproven: 1 }),
  ]);
});

test("a key keeps 1,000 places of a kind, and one row counts the rest", (t) => {
  const { do: read, add } = open(t);
  const clients = (n: number, changes: Partial<Event> = {}) => Array.from({ length: n }, (_, i) => event({ client: `app-${i}/1`, ...changes }));
  add(...clients(maxPlacesPerKind - 1));
  add(...clients(maxPlacesPerKind + 5, { kind: "blocked", unproven: true })); // which take up none of the key's own
  assert.deepEqual(fresh(add(event({ client: "last/1" }), event({ client: "past/1" }), event({ client: "past/2", asn: 5 }), event({ client: "last/1" }))), [`${key}/client/last/1 event=0`, `${key}/asn/5 event=2`]);
  assert.deepEqual(add(event({ client: "past/1" })), []);
  const places = plainly(read((tx) => placesOf(tx, key, "client"))); // its own, app-999/1 of the others, and the rest
  assert.deepEqual([places.length, places.find(({ value }) => value === "")], [maxPlacesPerKind + 2, place({ kind: "client", count: 3, blocked: 5, unproven: 5 })]);
  assert.equal(places.find(({ value }) => value === "last/1")!.count, 2);
});

test("a key's learning period begins with its first forwarded request, whenever that is told", (t) => {
  const { do: read, add } = open(t);
  const learning = () => read((tx) => rowsOf(tx, "key_learning"));
  add(blocked("rate_limited"));
  assert.deepEqual(learning(), []);
  add(event({ time: now + 20 }), event({ kind: "session", time: now + 10 }), blocked("rate_limited", { time: now + 1 }));
  add(event({ time: now + 99 }));
  assert.deepEqual(learning(), [{ key_id: key, started_at: now + 10 }]);
});

test("events are listed newest first, by what they are asked for, a page at a time", (t) => {
  const { do: read, add } = open(t);
  read((tx) => {
    tx.exec("INSERT INTO virtual_keys (key_id, name, kind, status, policy_version, created_at, generation) VALUES ('kkkk1111', 'app', 'standard', 'active', 1, 1, 1)");
  });
  add(event({ asn: 3320, asOrg: "Telekom" }), blocked("rate_limited", { time: now + 1 }), blocked("invalid_key", { time: now + 2, unproven: true, asn: 64500, asOrg: "Elsewhere" }), event({ time: now - 5, keyId: other, asn: 3320 }), event({ keyId: "", kind: "blocked", time: now + 3 }));
  const list = (filter: Partial<EventFilter>, limit = 10) => read((tx) => listEvents(tx, { ...everything, ...filter }, limit));
  assert.deepEqual(plainly(list({})).map(({ id, keyName, asOrg }) => [id, keyName, asOrg]), [[5, "", ""], [4, "", ""], [3, "app", "Elsewhere"], [2, "app", ""], [1, "app", "Telekom"]]);
  assert.deepEqual({ ...list({ beforeId: 2 })[0] }, {
    id: 1, time: now, keyId: key, keyName: "app", kind: "request", clientIP: "", country: "", asn: 3320, asOrg: "Telekom", upstreamId: "", model: "", operation: "", status: 200, blockedCode: "", client: "",
  });
  const cases: [filter: Partial<EventFilter>, ids: number[]][] = [
    [{ keyId: key }, [3, 2, 1]], [{ kinds: ["request", "session"] }, [4, 1]], [{ blockedCode: "rate_limited" }, [2]], [{ since: now + 1 }, [5, 3, 2]], [{ until: now }, [4]],
    [{ since: now, until: now + 1 }, [1]], [{ beforeId: 4 }, [3, 2, 1]], [{ keyId: key, kinds: ["blocked"], since: now, until: now + 9, beforeId: 3, blockedCode: "rate_limited" }, [2]], [{ keyId: "nobody" }, []],
  ];
  for (const [filter, ids] of cases) assert.deepEqual(list(filter).map(({ id }) => id), ids, JSON.stringify(filter));
  assert.deepEqual(list({}, 2).map(({ id }) => id), [5, 4]);
});

test("a page of events is read by their ids, and never sorted", (t) => {
  const { do: read } = open(t);
  const plan = (index: string, sql: string) => {
    const steps = read((tx) => tx.all<{ detail: string }>("plan", `EXPLAIN QUERY PLAN ${sql}`)).map(({ detail }) => detail);
    assert.ok(!steps.some((step) => step.includes("TEMP B-TREE")) && steps.some((step) => step.includes(index)), steps.join("\n"));
  };
  plan("SCAN e", "SELECT * FROM events e WHERE +e.ts >= 5 AND +e.ts < 9 ORDER BY e.id DESC LIMIT 3");
  plan("events_by_key", "SELECT * FROM events e WHERE e.key_id = 'k' AND +e.ts >= 5 ORDER BY e.id DESC LIMIT 3");
});

test("a key's addresses are those that used it, with what each cost", (t) => {
  const { do: read, add } = open(t);
  add(
    event({ clientIP: "192.0.2.1", time: now - 9, country: "DE", asn: 3320, costMicro: 5n }), event({ clientIP: "192.0.2.1", costMicro: 2n ** 60n }), blocked("rate_limited", { clientIP: "192.0.2.1", time: now + 1 }),
    event({ clientIP: "192.0.2.2", time: now + 1 }), event({ clientIP: "192.0.2.3", time: now - 100 }), event(), blocked("invalid_key", { clientIP: "203.0.113.9", unproven: true, time: now + 9 }),
  );
  const { rows, total } = read((tx) => keyAddresses(tx, key, 2));
  assert.deepEqual([plainly(rows), total], [[
    { ip: "192.0.2.1", requests: 2, blocked: 1, first: now - 9, last: now + 1, country: "DE", asn: 3320, costMicro: 2n ** 60n + 5n, unmetered: 0 },
    { ip: "192.0.2.2", requests: 1, blocked: 0, first: now + 1, last: now + 1, country: "", asn: 0, costMicro: 0n, unmetered: 1 },
  ], 3]);
});

// Numbers that look random and are the same in every run.
function sequence(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

test("the callers kept by the hour and the day are those the events show, also after a prune", (t) => {
  const { do: read, add } = open(t);
  const pick = sequence(7);
  const hourOf = (time: number) => Math.floor(time / hourMs) * hourMs;
  const events = Array.from({ length: 3000 }, (_, i) => {
    let time = now - pick(9 * dayMs);
    if (i % 11 === 0) time = hourOf(time);
    if (i % 13 === 0) time = hourOf(time) - 1;
    const kind = (["request", "request", "blocked", "session"] as const)[pick(4)];
    const unproven = kind === "blocked" && pick(3) === 0;
    return event({
      time, kind, keyId: [key, key, other][pick(3)], unproven, blockedCode: unproven ? "invalid_key" : kind === "blocked" ? "rate_limited" : "", client: i % 7 ? `client/${pick(4)}` : "",
      ...(i % 5 ? { country: `C${pick(3)}`, asn: 64500 + pick(3) } : {}), clientIP: `198.51.100.${pick(250) + 1}`,
    });
  });
  for (let i = 0; i < events.length; i += 400) add(...events.slice(i, i + 400));
  const midnight = Math.floor((now - 2 * dayMs) / dayMs) * dayMs;
  const windows = [now - 7 * dayMs, now - 7 * dayMs + 1_020_123, now - 3 * hourMs, now - 3 * hourMs - 1, now - 30 * dayMs, now + hourMs, midnight, midnight - 1, midnight + 5 * hourMs + 1000];
  const same = (when: string) => {
    for (const id of [key, other, "nobody"]) {
      for (const since of windows) for (const limit of [3, 50]) assert.deepEqual(read((tx) => keyCallers(tx, id, since, false, limit)), read((tx) => callersFromEvents(tx, id, since, false, limit)), `${when}: ${id} since ${since}, ${limit}`);
    }
  };
  same("as stored");
  assert.ok(read((tx) => keyCallers(tx, key, now - 30 * dayMs, false, 50)).total > 30);
  assert.ok(read((tx) => keyCallers(tx, key, now - 30 * dayMs, true, 5)).rows.every(({ ip }) => ip.startsWith("198.51.100.")));
  for (const before of [Math.floor((now - 6 * dayMs) / dayMs) * dayMs, hourOf(now - 5 * dayMs), now - 4 * dayMs + 1_200_000]) {
    const { events: old } = read((tx) => beginPrune(tx, { events: before, hourlyUsage: 0, deliveredAlerts: 0 }));
    for (let left = old; left > 0; ) left -= read((tx) => pruneEvents(tx, before, 100));
    assert.equal(read((tx) => pruneEvents(tx, before, 100)), 0);
    assert.ok(old > 100 && read((tx) => listEvents(tx, { ...everything, until: before }, 1)).length === 0);
    same(`after a prune before ${before}`);
  }
  add(event({ time: now - 4 * dayMs + 1_800_000, client: "late/1" }));
  same("after a prune and a new event");
});

test("a prune keeps the hour that reaches past it, and every alert that nobody has seen", (t) => {
  const { do: read, add } = open(t);
  const cutoff = now + hourMs / 2;
  add(...[-2, -1, 0, 1].map((hours) => event({ time: now + hours * hourMs })), event({ keyId: "", kind: "blocked", time: now - 1 }));
  read((tx) => {
    tx.exec(`INSERT INTO data_keys (dek_id, wrapped, nonce, kek_fingerprint, created_at) VALUES ('dek_1', x'00', x'00', 'f', 1);
      INSERT INTO alert_channels (id, name, kind, config_ciphertext, nonce, dek_id, display_host, min_severity, created_at, updated_at, generation) VALUES ('ch_1', 'slack', 'slack', x'00', x'00', 'dek_1', 'h', 'medium', 1, 1, 1)`);
    for (const [id, delivered, failed] of [[1, cutoff - 1, null], [2, cutoff, null], [3, null, null], [4, null, 5]] as const) {
      tx.run("add", "INSERT INTO alert_outbox (id, channel_id, kind, payload_json, created_at, next_attempt_at, delivered_at, failed_at) VALUES (?, 'ch_1', 'incident', '{}', 1, 1, ?, ?)", id, delivered, failed);
    }
  });
  assert.deepEqual(read((tx) => beginPrune(tx, { events: cutoff, hourlyUsage: cutoff, deliveredAlerts: cutoff })), { events: 4, hourlyUsage: 2, deliveredAlerts: 1 });
  assert.deepEqual(read((tx) => hourlyUsage(tx, 0, now + dayMs, key)).map(({ hour }) => hour), [now, now + hourMs]);
  assert.deepEqual(read((tx) => rowsOf(tx, "alert_outbox")).map(({ id }) => id), [2, 3, 4]);
});

test("space that a prune frees goes back to the file system in steps", (t) => {
  const { store, do: read, add } = open(t);
  add(...Array.from({ length: 3000 }, () => event({ operation: "x".repeat(200) })));
  read((tx) => pruneEvents(tx, now + 1, 3000));
  let steps = 1;
  while (store.reclaim(50)) steps++;
  assert.ok(steps > 3, `${steps} steps`);
  assert.equal(store.reclaim(50), false);
  assert.equal(read((tx) => tx.one<{ freelist_count: number }>("free pages", "PRAGMA freelist_count")).freelist_count, 0);
});

test("what a key asked for is counted by operation and model, from the newest", (t) => {
  const { do: read, add } = open(t);
  add(event({ operation: "GET /a", time: now - 9 }), event({ operation: "GET /a", model: "m" }), event({ operation: "GET /a", model: "m" }), blocked("rate_limited", { operation: "GET /b" }), event({ operation: "GET /c", time: now - 10 }), event({ kind: "session" }), event({ keyId: other }));
  const shapes = (most: number) => {
    const got = read((tx) => forwardedShapes(tx, key, now - 9, most));
    return [plainly(got.shapes), got.partial];
  };
  assert.deepEqual(shapes(3), [[{ operation: "GET /a", model: "", requests: 1 }, { operation: "GET /a", model: "m", requests: 2 }], false]);
  assert.deepEqual(shapes(1), [[{ operation: "GET /a", model: "m", requests: 2 }], true]);
});
