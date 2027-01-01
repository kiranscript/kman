import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { checkClock } from "./clock.ts";

const read = "(only main.ts, cmd and run read the clock; take the time as an argument)";
const wait = "(a test's timers run on node:test's mock.timers)";

test("the clock seam catches planted violations", () => {
  assert.deepEqual(checkClock(path.join(import.meta.dirname, "testdata", "planted")), [
    `admin/sleep.test.ts:1 uses node:timers/promises ${wait}`,
    `admin/sleep.test.ts:3 uses setInterval ${wait}`,
    `adminapi/clock.ts:1 uses performance ${read}`,
    `adminapi/clock.ts:1 uses node:perf_hooks ${read}`,
    `adminapi/clock.ts:2 uses performance ${read}`,
    `adminapi/clock.ts:3 uses process.hrtime ${read}`,
    `gateway/clock.ts:1 uses Date.now ${read}`,
    `gateway/clock.ts:2 uses new Date() ${read}`,
    `gateway/clock.ts:3 uses Date ${read}`,
    `gateway/clock.ts:4 uses Date ${read}`,
    `meter/mocked-sleep.test.ts:7 uses setTimeout ${wait}`,
  ]);
});

test("the server keeps the clock seam", () => {
  assert.deepEqual(checkClock(path.join(import.meta.dirname, "..", "src")), []);
});
