import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixture, tempDir, write } from "../../testing/files.ts";
import { addSpend, projectedMonth, projectionFrom, spendLabels, spendSince, type SpendRow } from "./spend.ts";
import { databaseFile, Store } from "./store.ts";

// A store with two keys and no spend.
function withKeys(t: TestContext): Store {
  const dir = tempDir(t);
  write(dir, databaseFile, fixture("v0.4.0.db"));
  const store = Store.open(dir, Date.UTC(2026, 11, 1));
  t.after(() => store.close());
  store.do((tx) => {
    tx.exec("DELETE FROM spend_daily");
    for (const id of ["abcd1234", "efgh5678"]) {
      tx.run("add key", "INSERT INTO virtual_keys (key_id, credential_id, kind, status, policy_version, created_at, generation) SELECT ?, id, 'standard', 'active', 1, 1, 1 FROM credentials LIMIT 1", id);
    }
  });
  return store;
}

const row = (keyId: string, day: string, costMicro: bigint, more: Partial<SpendRow> = {}): SpendRow => ({ keyId, day, costMicro, estimatedMicro: 0n, requests: 1, unmetered: 0, ...more });

test("spend is added as increments and read back from a day on", (t) => {
  const store = withKeys(t);
  store.do((tx) => addSpend(tx, [row("abcd1234", "2026-11-10", 5n, { estimatedMicro: 1n, requests: 2, unmetered: 1 })]));
  store.do((tx) => addSpend(tx, [row("abcd1234", "2026-11-10", 7n), row("abcd1234", "2026-11-11", 100n), row("efgh5678", "2026-10-31", 9n), row("efgh5678", "2026-11-02", 3n)]));
  const mine = [row("abcd1234", "2026-11-10", 12n, { estimatedMicro: 1n, requests: 3, unmetered: 1 }), row("abcd1234", "2026-11-11", 100n)];
  assert.deepEqual(store.do((tx) => spendSince(tx, "2026-11-01")).map((r) => ({ ...r })), [...mine, row("efgh5678", "2026-11-02", 3n)]);
  assert.deepEqual(store.do((tx) => spendSince(tx, "2026-11-01", "abcd1234")), mine);
});

test("an amount past 2^53 is kept to the microdollar", (t) => {
  const store = withKeys(t);
  const large = 2n ** 63n - 5n;
  for (const cost of [large, 4n]) store.do((tx) => addSpend(tx, [row("abcd1234", "2026-11-10", cost, { estimatedMicro: cost })]));
  assert.deepEqual(store.do((tx) => spendSince(tx, "")), [row("abcd1234", "2026-11-10", large + 4n, { estimatedMicro: large + 4n, requests: 2 })]);
});

test("spend of a key the store does not hold is left out, and the rest is kept", (t) => {
  const store = withKeys(t);
  store.do((tx) => addSpend(tx, [row("nokey000", "2026-11-11", 1n), row("abcd1234", "2026-11-11", 2n)]));
  assert.deepEqual(store.do((tx) => spendSince(tx, "")), [row("abcd1234", "2026-11-11", 2n)]);
});

test("a moment's day and month are those of the spend time zone", () => {
  const at = Date.UTC(2026, 10, 30, 20); // 05:00 on 1 December in Tokyo
  assert.deepEqual(spendLabels("UTC")(at), { day: "2026-11-30", month: "2026-11" });
  assert.deepEqual(spendLabels("Asia/Tokyo")(at), { day: "2026-12-01", month: "2026-12" });
  assert.throws(() => spendLabels("Mars/Olympus"));
});

test("a month is projected from its spend and the last 7 days' average", () => {
  const projection = projectionFrom("2026-11-04");
  assert.deepEqual(projection, { recentDays: ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"], daysLeft: 26 });
  const byDay = new Map([["2026-10-27", 1000n], ["2026-10-28", 7n], ["2026-11-03", 8n], ["2026-11-04", 1000n]]);
  assert.deepEqual(projectedMonth(projection, 5n, byDay), { projected: 57n, average: 2n });
  assert.equal(projectedMonth(projection, 5n, new Map([["2026-11-03", 2n ** 63n - 1n]])).projected, 2n ** 63n - 1n);
  assert.equal(projectionFrom("2028-02-29").daysLeft, 0);
});
