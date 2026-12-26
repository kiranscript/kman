import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { bench, start, type Bench } from "../../testing/admin.ts";
import { anEvent } from "../../testing/events.ts";
import { addEvents, dayMs, hourMs } from "../store/events.ts";
import { textLogger } from "../token/log.ts";
import type { Settings } from "./settings.ts";

type Install = Bench & { logged: string[]; count: () => number; follow: (retention: string) => void; run: () => void; settled: () => Promise<void> };

async function install(t: TestContext, events: number): Promise<Install> {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const b = await bench(t);
  t.after(() => b.admin.retention.stop());
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0);
  b.store.do((tx) => addEvents(tx, Array.from({ length: events }, (_, i) => anEvent({ time: start - 30 * dayMs - 1 - i }))));
  b.store.do((tx) => addEvents(tx, [anEvent({ time: start - 30 * dayMs })])); // which is kept
  const count = () => b.store.do((tx) => tx.one<{ n: number }>("count", "SELECT count(*) AS n FROM events")).n;
  const settled = async () => {
    for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  };
  return { ...b, logged, count, settled, follow: (retention) => b.admin.retention.follow({ retention } as Settings), run: () => b.admin.retention.start(log) };
}

test("what is past its time goes when kman starts and then every day, and the audit log says so", async (t) => {
  const { count, follow, run, settled, logged, audit, clock, store } = await install(t, 2500);
  follow("default");
  await settled();
  assert.equal(count(), 2501); // not before it is started
  run();
  await settled();
  assert.equal(count(), 1);
  assert.deepEqual(logged, [`level=INFO msg="retention pruned" events=2500 hourly_usage=0 delivered_alerts=0`]);
  const [entry, ...others] = audit();
  assert.deepEqual([entry.actor, entry.action, entry.targetKind, entry.targetId, others.length], ["system:retention", "data.prune", "store", "install", 0]);
  assert.equal(entry.afterJSON, `{"retention_days":{"events":30,"hourly_usage":400,"delivered_alerts":30},"before":"0001-01-01T00:00:00Z","events":2500,"hourly_usage":0,"delivered_alerts":0,"audit_entries":0}`);

  store.do((tx) => addEvents(tx, [anEvent({ time: start })]));
  clock.now += dayMs;
  mock.timers.tick(dayMs - 1);
  await settled();
  assert.equal(count(), 2);
  mock.timers.tick(1);
  await settled();
  assert.equal(count(), 1);
  mock.timers.tick(dayMs); // a day later there is nothing, which is not recorded
  await settled();
  assert.deepEqual([audit().length, logged.length], [2, 2]);
});

test("keeping everything stops a prune at once, and no longer keeping it starts one", async (t) => {
  const { count, follow, run, settled } = await install(t, 5000);
  follow("keep_everything");
  run();
  await settled();
  assert.equal(count(), 5001);
  follow("default");
  assert.equal(count(), 4001); // the first step
  follow("keep_everything");
  await settled();
  mock.timers.tick(2 * dayMs);
  await settled();
  assert.equal(count(), 4001);
  follow("default");
  await settled();
  assert.equal(count(), 1);
});

test("a prune that fails is tried again in an hour", async (t) => {
  const { count, follow, run, settled, store, logged } = await install(t, 1);
  follow("default");
  const failing = mock.method(store, "do", () => assert.fail("the disk is gone"));
  run();
  await settled();
  assert.deepEqual(logged, [`level=ERROR msg="retention could not prune; it tries again in an hour" err="the disk is gone"`]);
  failing.mock.restore();
  mock.timers.tick(hourMs);
  await settled();
  assert.equal(count(), 1);
  assert.equal(logged.length, 2);
});
