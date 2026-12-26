import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "../../testing/admin.ts";
import { apiWithKey } from "../../testing/adminapi.ts";
import { anEvent } from "../../testing/events.ts";
import { addEvents, hourMs } from "../store/events.ts";
import { addSpend } from "../store/spend.ts";

type Series = { points: Record<string, unknown>[] } & Record<string, unknown>;

test("usage by the day follows the spend_timezone, with a point for each day that had none", async (t) => {
  const { call, bearer, get, keyId, store, clock } = await apiWithKey(t);
  clock.now = Date.UTC(2026, 10, 24, 23, 30); // the 25th in Berlin
  assert.equal((await call("PATCH", "/admin/v1/settings", `{"spend_timezone":"Europe/Berlin"}`, bearer)).status, 200);
  store.do((tx) =>
    addSpend(tx, [
      { keyId, day: "2026-11-25", costMicro: 9_007_199_254_740_993n, estimatedMicro: 3n, requests: 2, unmetered: 1 },
      { keyId, day: "2026-11-23", costMicro: 7n, estimatedMicro: 0n, requests: 1, unmetered: 0 },
      { keyId, day: "2026-11-22", costMicro: 100n, estimatedMicro: 0n, requests: 9, unmetered: 0 },
    ]),
  );
  const { text, status } = await get("/usage?days=3");
  assert.equal(status, 200);
  assert.equal(
    text,
    `{"granularity":"daily","spend_timezone":"Europe/Berlin","total_cost_micro":9007199254741000,"total_requests":3,"total_blocked":0,"points":[` +
      `{"bucket":"2026-11-23","cost_micro":7,"requests":1,"unmetered_requests":0},` +
      `{"bucket":"2026-11-24","cost_micro":0,"requests":0,"unmetered_requests":0},` +
      `{"bucket":"2026-11-25","cost_micro":9007199254740993,"estimated_micro":3,"requests":2,"unmetered_requests":1}]}\n`,
  );
  const month = (await get(`/usage?key_id=${keyId}`)).json() as Series;
  assert.deepEqual([month.points.length, month.points[0]["bucket"], month["key_id"], month["total_requests"]], [30, "2026-10-27", keyId, 12]);
});

test("usage by the hour is in UTC and counts refusals, errors and tokens", async (t) => {
  const { get, keyId, store } = await apiWithKey(t);
  store.do((tx) =>
    addEvents(tx, [
      anEvent({ time: start - hourMs, keyId, tokensIn: 10, tokensOut: 5, costMicro: 40n }),
      anEvent({ time: start - hourMs, keyId, status: 503 }),
      anEvent({ time: start, keyId, status: 429, costMicro: 1n }),
      anEvent({ time: start, keyId, kind: "blocked", status: 403, blockedCode: "model_not_allowed" }),
      anEvent({ time: start - 3 * hourMs, keyId }), // before the window
    ]),
  );
  assert.equal(
    (await get(`/usage?granularity=hourly&hours=3&key_id=${keyId}`)).text,
    `{"granularity":"hourly","key_id":"${keyId}","spend_timezone":"UTC","total_cost_micro":41,"total_requests":3,"total_blocked":1,"points":[` +
      `{"bucket":"2026-11-24T07:00:00Z","cost_micro":0,"requests":0,"unmetered_requests":0},` +
      `{"bucket":"2026-11-24T08:00:00Z","cost_micro":40,"requests":2,"errors_5xx":1,"tokens_in":10,"tokens_out":5,"unmetered_requests":1},` +
      `{"bucket":"2026-11-24T09:00:00Z","cost_micro":1,"requests":1,"blocked":1,"errors_4xx":1,"unmetered_requests":0}]}\n`,
  );
  assert.equal(((await get("/usage?granularity=hourly")).json() as Series).points.length, 24);
});

test("usage that can't be given is refused", async (t) => {
  const { get } = await apiWithKey(t);
  const cases: [query: string, status: number, message: string][] = [
    ["granularity=weekly", 400, `granularity "weekly" is not one of daily or hourly`],
    ["days=401", 400, "days must be from 1 to 400"],
    ["hours=-1", 400, "hours must be from 1 to 168"],
    ["days=401&key_id=nope", 400, "days must be from 1 to 400"],
    ["key_id=nope", 404, "key nope does not exist"],
  ];
  for (const [query, status, message] of cases) {
    const reply = await get(`/usage?${query}`);
    assert.deepEqual([reply.status, (reply.json() as { error: { message: string } }).error.message], [status, message]);
  }
});
