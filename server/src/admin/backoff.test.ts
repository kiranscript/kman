import assert from "node:assert/strict";
import { test } from "node:test";
import { Backoff } from "./backoff.ts";

const [second, minute] = [1000, 60_000];

test("from the third failure each one doubles the wait, up to five minutes", () => {
  const [backoff, waits] = [new Backoff(), [] as number[]];
  let now = 0;
  for (let i = 0; i < 13; i++) {
    backoff.failed("a", now);
    waits.push(backoff.wait("a", now) / second);
    now += backoff.wait("a", now);
    assert.equal(backoff.wait("a", now), 0);
  }
  assert.deepEqual(waits, [0, 0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
});

test("failures from many addresses hold up every address", () => {
  const backoff = new Backoff();
  for (const address of ["a", "b", "c"]) backoff.failed(address, 0);
  assert.equal(backoff.wait("d", 0), second);
});

test("failures are forgotten after 15 quiet minutes, and at a success", () => {
  const backoff = new Backoff();
  for (let i = 0; i < 4; i++) backoff.failed("a", 0);
  backoff.failed("a", 15 * minute);
  assert.equal(backoff.wait("a", 15 * minute), 0);
  for (let i = 0; i < 3; i++) backoff.failed("a", 15 * minute);
  assert.equal(backoff.wait("a", 15 * minute), 2 * second);
  backoff.succeeded("a");
  assert.equal(backoff.wait("a", 15 * minute), 0);
});

test("another address's success clears what all share, and not what one address has to wait", () => {
  const backoff = new Backoff();
  for (let i = 0; i < 4; i++) backoff.failed("a", 0);
  backoff.succeeded("b");
  assert.deepEqual([backoff.wait("a", 0), backoff.wait("c", 0)], [2 * second, 0]);
  backoff.reset();
  assert.equal(backoff.wait("a", 0), 0);
});

test("addresses past the 4096th take the place of others", () => {
  const backoff = new Backoff();
  for (let i = 0; i < 3; i++) backoff.failed("first", 0);
  for (let i = 0; i < 5000; i++) backoff.failed(`${i}`, 0);
  assert.equal(backoff.size, 4096);
});
