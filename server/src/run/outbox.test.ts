// The gateway thread's end of the events, with a control thread that takes them when the test says.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { textLogger } from "../token/log.ts";
import { anEvent } from "../../testing/events.ts";
import { Outbox, type Batch } from "./outbox.ts";

function outbox(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setImmediate"] });
  const batches: Batch[] = [];
  const lines: string[] = [];
  let answer = Promise.withResolvers<void>();
  const box = new Outbox({
    send: (batch) => {
      batches.push(batch);
      return (answer = Promise.withResolvers<void>()).promise;
    },
    log: textLogger((line) => lines.push(line), () => 0),
  });
  let time = 0;
  return {
    box, lines,
    emit: (n: number, priority = false) => {
      for (let i = 0; i < n; i++) box.emit(anEvent({ time: time++, priority }));
    },
    pass: (ms: number) => t.mock.timers.tick(ms),
    // Takes the batch on its way, and lets what follows from that happen.
    taken: async () => {
      answer.resolve();
      await flushed();
    },
    sent: () => batches.splice(0).map(({ events, dropped, droppedPriority, waiting, last }) => ({ from: events[0]?.time, n: events.length, dropped, droppedPriority, waiting, last })),
  };
}

const flushed = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const batch = (from: number | undefined, n: number, more: object = {}) => ({ from, n, dropped: 0, droppedPriority: 0, waiting: 0, last: false, ...more });

test("events go together after a moment, at once when there are many, and never while the request still runs", async (t) => {
  const { emit, pass, taken, sent } = outbox(t);
  emit(1);
  pass(49);
  emit(2);
  assert.deepEqual(sent(), []);
  pass(1);
  assert.deepEqual(sent(), [batch(0, 3)]);
  await taken();
  emit(50);
  assert.deepEqual(sent(), []);
  pass(0);
  assert.deepEqual(sent(), [batch(3, 50)]);
});

test("a priority event takes with it at once what waits, in the order it came", async (t) => {
  const { emit, pass, taken, sent } = outbox(t);
  emit(2);
  emit(1, true);
  emit(1);
  assert.deepEqual(sent(), []);
  pass(0);
  assert.deepEqual(sent(), [batch(0, 4)]);
  await taken();
  pass(1000);
  assert.deepEqual(sent(), []);
});

test("while a batch is on its way the rest waits, and a priority event goes ahead of a backlog", async (t) => {
  const { emit, pass, taken, sent } = outbox(t);
  emit(50);
  pass(0);
  emit(1100);
  emit(2, true);
  pass(10_000);
  assert.deepEqual(sent(), [batch(0, 50)]);
  const order = [batch(1150, 2, { waiting: 1100 }), batch(50, 500, { waiting: 600 }), batch(550, 500, { waiting: 100 }), batch(1050, 100)];
  for (const want of order) {
    await taken();
    pass(0);
    assert.deepEqual(sent(), [want]);
  }
});

test("a control thread that takes nothing costs events and not memory, and each lane counts its own", async (t) => {
  const { emit, pass, taken, sent } = outbox(t);
  emit(50);
  pass(0);
  sent();
  emit(41_000);
  emit(8200, true);
  await taken();
  pass(0);
  assert.deepEqual(sent(), [batch(41_050, 500, { dropped: 40, droppedPriority: 8, waiting: 40_960 + 8192 - 500 })]);
  emit(1, true);
  await taken();
  pass(0);
  assert.deepEqual(sent(), [batch(41_550, 500, { dropped: 40, droppedPriority: 8, waiting: 40_960 + 8192 - 999 })]);
});

test("at the end everything goes, and the last batch says so", async (t) => {
  const { box, emit, pass, taken, sent, lines } = outbox(t);
  emit(50);
  pass(0);
  emit(600);
  const done = box.finish(1000);
  assert.deepEqual(sent(), [batch(0, 50)]);
  for (const want of [batch(50, 500, { waiting: 100 }), batch(550, 100), batch(undefined, 0, { last: true })]) {
    await taken();
    assert.deepEqual(sent(), [want]);
  }
  await taken();
  await done;
  assert.deepEqual(lines, []);
});

test("a control thread that does not answer at the end is not waited for", async (t) => {
  const { box, emit, pass, lines } = outbox(t);
  emit(1);
  const done = box.finish(1000);
  await flushed();
  pass(1000);
  await done;
  assert.match(lines.join(), /level=ERROR msg="the last events could not be saved" err="the store did not answer in 1 s"/);
});

test("canary events keep dedicated headroom under a disabled-key priority flood and drain first", async (t) => {
  const { box, emit, pass, taken, sent } = outbox(t);
  emit(50);
  pass(0);
  sent();
  emit(8200, true); // fills and overflows the disabled-key priority lane
  box.emit(anEvent({ time: 999_001, priority: true, canary: true }));
  await taken();
  pass(0);
  const [first] = sent();
  assert.equal(first.from, 999_001);
  assert.equal(first.n, 1);
  assert.equal(first.droppedPriority, 8);
});
