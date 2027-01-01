import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAddress, type Address } from "../token/address.ts";
import { defaultMaxAddresses, defaultMaxKeys, Limiter, type Options } from "./limiter.ts";

const second = 1000;
const minute = 60 * second;

function start(options: Omit<Options, "now"> = {}) {
  const clock = { now: 1_000_000 };
  const limiter = new Limiter({ now: () => clock.now, ...options });
  return { clock, limiter, allowed: (key: string, rpm: number) => limiter.allow(key, rpm).allowed };
}

const at = (text: string): Address => parseAddress(text)!;
const numbered = (i: number): Address => ({ bytes: Uint8Array.of(10, i >> 16, i >> 8, i), zone: "" });

// How many of the next requests are allowed, up to the first refusal.
function burst(allowed: () => boolean, most = 100): number {
  let n = 0;
  while (n < most && allowed()) n++;
  return n;
}

test("a key may make its requests in a minute and no more", () => {
  const { clock, limiter, allowed } = start();
  assert.equal(burst(() => allowed("k", 10)), 10);
  assert.deepEqual(limiter.allow("k", 10), { allowed: false, retryAfter: minute });
  clock.now += 59.5 * second;
  assert.deepEqual(limiter.allow("k", 10), { allowed: false, retryAfter: second }, "never told to come back in under a second");
});

test("the limit slides, rather than starting again at each minute", () => {
  const { clock, limiter, allowed } = start();
  burst(() => allowed("k", 10));
  // A burst on each side of a minute's end can't make twice the limit: the last minute still weighs almost in full.
  clock.now += 61 * second;
  assert.deepEqual(limiter.allow("k", 10), { allowed: false, retryAfter: 59 * second });
  clock.now += 29 * second;
  assert.equal(burst(() => allowed("k", 10)), 5, "half a minute on, half of what was used still counts");
  clock.now += 2 * minute;
  assert.equal(burst(() => allowed("k", 10)), 10, "two idle minutes on, nothing does");
});

test("each key has a count of its own", () => {
  const { allowed } = start();
  assert.deepEqual([allowed("a", 1), allowed("a", 1), allowed("b", 1)], [true, false, true]);
});

test("a refused request doesn't count", () => {
  const { clock, allowed } = start();
  for (let i = 0; i < 100; i++) allowed("k", 2);
  clock.now += 1.5 * minute;
  assert.equal(burst(() => allowed("k", 2)), 1, "of the last minute's two, half still count");
});

test("the limit is read on each call, so an edited policy takes effect", () => {
  const { allowed } = start();
  for (let i = 0; i < 5; i++) allowed("k", 100);
  assert.deepEqual([allowed("k", 5), allowed("k", 100)], [false, true]);
});

test("a key with no limit is never refused, and nothing is kept for it", () => {
  const { limiter, allowed } = start();
  assert.equal(burst(() => allowed("k", 0), 1000), 1000);
  assert.equal(limiter.tracked.keys, 0);
});

test("a clock that steps back starts the count again", () => {
  const { clock, allowed } = start();
  allowed("k", 1);
  clock.now -= minute;
  assert.deepEqual([allowed("k", 1), allowed("k", 1)], [true, false]);
});

test("the table of keys is bounded, and keeps what is in use", () => {
  const { limiter, allowed } = start({ maxKeys: 100 });
  allowed("hot", 1);
  for (let i = 0; i < 50_000; i++) {
    allowed(`flood-${i}`, 5);
    if (i % 50 === 0) assert.equal(allowed("hot", 1), false, `the busy key was forgotten after ${i} others`);
  }
  assert.equal(limiter.tracked.keys, 100);
  assert.equal(allowed("flood-49999", 1), false, "the last one is remembered");
  assert.equal(burst(() => allowed("flood-49000", 1)), 1, "and one long before it isn't");
});

test("invalid keys from one address are throttled", () => {
  const { clock, limiter } = start({ invalidPerMinute: 5 });
  const address = at("203.0.113.7");
  const presented = burst(() => {
    if (!limiter.mayPresentKeys(address)) return false;
    limiter.recordInvalid(address);
    return true;
  });
  assert.equal(presented, 5);
  assert.equal(limiter.mayPresentKeys(at("203.0.113.8")), true, "another address isn't throttled");
  // Asking doesn't count, so an address can't stay throttled by trying again.
  clock.now += 1.25 * minute;
  for (let i = 0; i < 1000; i++) assert.equal(limiter.mayPresentKeys(address), true);
  clock.now += 3 * minute;
  assert.equal(limiter.mayPresentKeys(address), true);
});

test("nothing is kept for an address with no invalid keys", () => {
  const { limiter } = start();
  limiter.recordInvalid(at("192.0.2.2"));
  for (let i = 0; i < 1000; i++) limiter.mayPresentKeys(numbered(i));
  assert.equal(limiter.tracked.addresses, 1);
});

test("an IPv6 network of 64 bits is one address, and an IPv4 address in IPv6 is that IPv4 address", () => {
  const { limiter } = start({ invalidPerMinute: 2 });
  for (const address of ["2001:db8:1:2::1", "2001:db8:1:2::2%eth0", "198.51.100.4", "::ffff:198.51.100.4"]) limiter.recordInvalid(at(address));
  const asked = ["2001:db8:1:2:ffff::9", "2001:db8:1:3::1", "198.51.100.4", "::ffff:198.51.100.4", "198.51.100.5"];
  assert.deepEqual(asked.map((address) => limiter.mayPresentKeys(at(address))), [false, true, false, false, true]);
});

test("a flood of keys and addresses keeps to the default bounds, at a steady speed", { timeout: 20_000 }, () => {
  const { limiter, allowed } = start();
  for (let i = 0; i < 300_000; i++) {
    limiter.recordInvalid(numbered(i));
    allowed(String(i), 1);
  }
  assert.deepEqual(limiter.tracked, { keys: defaultMaxKeys, addresses: defaultMaxAddresses });
});
