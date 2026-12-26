import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Meter } from "../meter/meter.ts";
import { Prices, tableOf } from "../pricing/table.ts";
import type { SpendRow } from "../store/spend.ts";
import { textLogger } from "../token/log.ts";
import { Saver } from "./spend.ts";

const second = 1000;

// A meter whose spend is saved in a store that answers when the test says.
function saving(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = { now: 0 };
  const table = tableOf({ schema: 1, generated_at: "2026-11-11T00:00:00Z", global: { m: { mode: "chat", input: 1_000_000, output: 1_000_000, max_output: 100 } } });
  const meter = new Meter({ prices: new Prices(table), monotonic: () => clock.now });
  const asked: { rows: SpendRow[]; answer: PromiseWithResolvers<void> }[] = [];
  const lines: string[] = [];
  const log = textLogger((line) => lines.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0);
  const save = (rows: SpendRow[]) => {
    const answer = Promise.withResolvers<void>();
    asked.push({ rows, answer });
    return answer.promise;
  };
  const saver = new Saver({ meter, save, log });
  t.after(() => saver.stop());
  const ask = { keyId: "k", upstreamId: "", preset: "", multiplierPPM: 0, meters: true, metered: true, model: "m", maxTokens: 0, serviceTier: "", requestBytes: 0, dailyCapMicro: 1_000_000n, monthlyCapMicro: 0n, strict: true };
  // Spends 100 microdollars.
  const spend = () => {
    const reservation = meter.reserve(0, ask);
    if (typeof reservation === "object") meter.settle(0, reservation, { status: 200, usage: undefined, broken: false, free: false });
    return typeof reservation === "object" ? "spent" : reservation;
  };
  const pass = async (ms: number) => {
    for (; ms > 0; ms -= second) {
      clock.now += second;
      t.mock.timers.tick(second);
      await settled();
    }
  };
  const costs = () => asked.map(({ rows }) => rows.map(({ costMicro }) => costMicro));
  return { meter, saver, asked, spend, pass, lines, costs };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("what is spent is saved every 5 seconds, once, and nothing when there is nothing", async (t) => {
  const { asked, spend, pass, costs } = saving(t);
  await pass(10 * second);
  assert.equal(asked.length, 0);
  spend();
  spend();
  await pass(4 * second);
  assert.equal(asked.length, 0);
  await pass(second);
  assert.deepEqual(costs(), [[200n]]);
  asked[0].answer.resolve();
  await pass(20 * second);
  assert.equal(asked.length, 1);
});

test("a save that failed is made again, with what was spent since", async (t) => {
  const { asked, spend, pass, costs, lines, meter } = saving(t);
  spend();
  await pass(5 * second);
  asked[0].answer.reject(new Error("store: disk full"));
  spend();
  await pass(5 * second);
  assert.deepEqual(costs(), [[100n], [200n]]);
  assert.deepEqual(lines, ['level=ERROR msg="spend could not be flushed" err="store: disk full"']);
  asked[1].answer.resolve();
  await pass(60 * second);
  assert.equal(meter.failedClosed(), false);
  assert.equal(asked.length, 2);
});

test("a save with no answer is not made again: capped keys are refused after a minute, until it is confirmed", async (t) => {
  const { asked, spend, pass, costs } = saving(t);
  spend();
  await pass(5 * second);
  spend();
  await pass(59 * second);
  assert.equal(spend(), "spent");
  await pass(second);
  assert.equal(spend(), "store unavailable");
  assert.deepEqual(costs(), [[100n]]);
  asked[0].answer.resolve(); // late
  await settled();
  assert.equal(spend(), "spent");
  await pass(5 * second);
  assert.deepEqual(costs(), [[100n], [300n]]);
});

test("a minute of failed saves refuses capped keys, and the first save that works ends it", async (t) => {
  const { asked, spend, pass, costs } = saving(t);
  spend();
  await pass(5 * second);
  for (let i = 0; i < 12; i++) {
    asked[i].answer.reject(new Error("locked"));
    await pass(5 * second);
  }
  assert.equal(spend(), "store unavailable");
  assert.deepEqual(costs(), Array(13).fill([100n]));
  asked[12].answer.resolve();
  await settled();
  assert.equal(spend(), "spent");
});

test("the last save doesn't wait for one that is unanswered, and ends when both are", async (t) => {
  const { asked, saver, spend, pass, costs, lines } = saving(t);
  spend();
  await pass(5 * second);
  spend();
  let over = false;
  const finished = saver.finish(10 * second).then(() => (over = true));
  assert.deepEqual(costs(), [[100n], [100n]]);
  asked[1].answer.resolve();
  await settled();
  assert.equal(over, false);
  asked[0].answer.resolve();
  await finished;
  await pass(10 * second);
  assert.deepEqual([asked.length, lines], [2, []]);
});

test("a last save that fails is made once more, and a loss is logged", async (t) => {
  const { asked, saver, spend, costs, lines } = saving(t);
  spend();
  const finished = saver.finish(10 * second);
  asked[0].answer.reject(new Error("locked"));
  await settled();
  asked[1].answer.reject(new Error("still locked"));
  await finished;
  assert.deepEqual([costs(), lines], [[[100n], [100n]], ['level=ERROR msg="the last spend could not be saved" err="still locked"']]);
});

test("a store that never answers holds the end up for no longer than it may", async (t) => {
  const { saver, spend, pass, lines } = saving(t);
  spend();
  const finished = saver.finish(10 * second);
  await pass(10 * second);
  await finished;
  assert.deepEqual(lines, ['level=ERROR msg="the last spend could not be saved" err="the store did not answer in 10 s"']);
});
