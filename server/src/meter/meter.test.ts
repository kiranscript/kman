import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, type Text } from "../../testing/golden.ts";
import { pinned } from "../../testing/pricing.ts";
import { nodeHeaders } from "../../testing/usage.ts";
import { Prices, tableOf, type Override } from "../pricing/table.ts";
import { profileOf, type Usage } from "../profiles/profile.ts";
import type { SpendRow } from "../store/spend.ts";
import { Meter, type Ask, type Outcome, type Reservation } from "./meter.ts";

const t0 = Date.UTC(2026, 10, 11, 12);
const day = 24 * 60 * 60 * 1000;
const second = 1000;

// A token costs a whole number of microdollars, so that every sum here is easy to work out by hand:
//   m      input 1, output 2, up to 1000 tokens out
//   m-big  input 5, output 10, up to 1000 tokens out
const table = tableOf({
  schema: 1,
  generated_at: "2026-11-11T00:00:00Z",
  global: { m: { mode: "chat", input: 1_000_000, output: 2_000_000, max_output: 1000 }, "m-big": { mode: "chat", input: 5_000_000, output: 10_000_000, max_output: 1000 } },
});

// 100 tokens in and 1000 out, so 2100 is reserved.
const ask = (change: Partial<Ask> = {}): Ask => ({
  keyId: "k", upstreamId: "", preset: "", multiplierPPM: 1_000_000, meters: true, metered: true, model: "m", maxTokens: 0, serviceTier: "", requestBytes: 400,
  dailyCapMicro: 0n, monthlyCapMicro: 0n, strict: false,
  ...change,
});
const capped = (daily: bigint, monthly = 0n, change: Partial<Ask> = {}) => ask({ dailyCapMicro: daily, monthlyCapMicro: monthly, strict: true, ...change });

const noUsage: Usage = {
  seen: false, model: "", serviceTier: "", inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, audioInputTokens: 0, audioOutputTokens: 0,
  audioCachedTokens: 0, tools: [], reportedMicro: undefined,
};
// 50 tokens in and 10 out, which cost 70.
const used = (change: Partial<Usage> = {}): Usage => ({ ...noUsage, seen: true, inputTokens: 50, outputTokens: 10, ...change });
const outcome = (change: Partial<Outcome> = {}): Outcome => ({ status: 200, usage: used(), broken: false, free: false, ...change });

function aMeter() {
  const clock = { at: 0 };
  const prices = new Prices(table);
  return { meter: new Meter({ prices, monotonic: () => clock.at }), prices, clock };
}

function reserved(meter: Meter, a: Ask = ask(), now = t0): Reservation {
  const reservation = meter.reserve(now, a);
  if (typeof reservation !== "object") assert.fail(`refused: ${reservation ?? "nothing to reserve"}`);
  return reservation;
}

const spendOnce = (meter: Meter, now = t0, keyId = "k") => meter.settle(now, reserved(meter, ask({ keyId }), now), outcome());
const row = (change: Partial<SpendRow>): SpendRow => ({ keyId: "k", day: "2026-11-11", costMicro: 0n, estimatedMicro: 0n, requests: 0, unmetered: 0, ...change });

type Exchange = {
  name: string;
  profile: string;
  preset: string;
  multiplier_ppm: string;
  strict: boolean;
  daily_cap_micro: string;
  status: number;
  broken: boolean;
  path: string;
  request: Text;
  headers: Record<string, string[]>;
  chunks: Text[];
  want: { refused?: string; reserved_micro: string; charged_micro: string; model: Text; estimated: boolean; unknown_cost: boolean };
};

test("requests are reserved, charged and refused as Go recorded", () => {
  for (const { want, ...x } of golden<{ exchanges: Exchange[] }>("charges").exchanges) {
    const meter = new Meter({ prices: new Prices(pinned()), monotonic: () => 0 });
    const profile = profileOf(x.profile);
    const body = bytes(x.request);
    const got = meter.reserve(t0, {
      keyId: "k", upstreamId: "", preset: x.preset, multiplierPPM: BigInt(x.multiplier_ppm), meters: profile.meters, ...profile.ask(body), requestBytes: body.length,
      dailyCapMicro: BigInt(x.daily_cap_micro), monthlyCapMicro: 0n, strict: x.strict,
    });
    if (want.refused) {
      assert.equal(got, want.refused, x.name);
      continue;
    }
    if (typeof got === "string") assert.fail(`${x.name}: ${got}`);
    assert.equal(meter.spend("k", t0).day.reservedMicro, BigInt(want.reserved_micro), `${x.name}: reserved`);
    const reader = profile.usageReader(nodeHeaders(x.headers));
    for (const chunk of x.chunks) reader?.feed(bytes(chunk));
    const charge = meter.settle(t0, got, { status: x.status, usage: reader?.usage(), broken: x.broken, free: profile.free(x.path) });
    assert.deepEqual(charge, { micro: BigInt(want.charged_micro), estimated: want.estimated, unknown: want.unknown_cost, model: bytes(want.model).toString() }, x.name);
    const { costMicro, estimatedMicro, reservedMicro } = meter.spend("k", t0).day;
    assert.deepEqual([costMicro, estimatedMicro, reservedMicro], [charge.micro, charge.estimated ? charge.micro : 0n, 0n], x.name);
  }
});

test("a reservation is held until the request is settled at its cost", () => {
  const { meter } = aMeter();
  const reservation = reserved(meter);
  const nothing = { costMicro: 0n, estimatedMicro: 0n, reservedMicro: 0n, requests: 0, unmetered: 0 };
  const open = { ...nothing, reservedMicro: 2100n };
  assert.deepEqual(meter.spend("k", t0), { day: { label: "2026-11-11", ...open }, month: { label: "2026-11", ...open } });
  assert.deepEqual(meter.settle(t0, reservation, outcome()), { micro: 70n, estimated: false, unknown: false, model: "m" });
  // And once.
  meter.settle(t0, reservation, outcome());
  const spent = { ...nothing, costMicro: 70n, requests: 1 };
  assert.deepEqual(meter.spend("k", t0), { day: { label: "2026-11-11", ...spent }, month: { label: "2026-11", ...spent } });
  assert.deepEqual(meter.spend("other", t0).day, { label: "2026-11-11", ...nothing });
});

test("a request that nothing came of costs nothing, and one that broke off costs its whole reservation", () => {
  const cases: [string, Partial<Outcome>, bigint, number][] = [
    ["refused by the upstream", { status: 429, usage: noUsage }, 0n, 1],
    ["failed upstream", { status: 500, usage: undefined }, 0n, 1],
    ["never answered", { status: 0, usage: undefined }, 0n, 0],
    ["free", { usage: undefined, free: true }, 0n, 1],
    ["broken", { usage: noUsage, broken: true }, 2100n, 1],
    ["broken after it reported some", { broken: true }, 2100n, 1],
    ["left before an answer", { status: 0, usage: undefined, broken: true }, 2100n, 1],
    ["silent about its usage", { usage: undefined }, 2100n, 1],
    ["failed, with usage", { status: 500 }, 70n, 1],
  ];
  for (const [what, change, cost, requests] of cases) {
    const { meter } = aMeter();
    const charge = meter.settle(t0, reserved(meter), outcome(change));
    const spent = meter.spend("k", t0).day;
    assert.deepEqual([charge.micro, charge.estimated, spent.costMicro, spent.reservedMicro, spent.requests], [cost, cost === 2100n, cost, 0n, requests], what);
  }
});

test("a cap holds what is spent, what is reserved and the new request together, up to the microdollar", () => {
  const { meter } = aMeter();
  const cap = capped(4300n);
  const [one, two] = [reserved(meter, cap), reserved(meter, cap)];
  assert.equal(meter.reserve(t0, cap), "cap reached");
  meter.settle(t0, one, outcome()); // 70 spent, 2100 open
  reserved(meter, cap);
  meter.settle(t0, two, outcome({ status: 503, usage: undefined }));
  assert.equal(meter.spend("k", t0).day.reservedMicro, 2100n);
  assert.ok(typeof meter.reserve(t0, capped(2100n, 0n, { keyId: "a" })) === "object");
  assert.equal(meter.reserve(t0, capped(2099n, 0n, { keyId: "b" })), "cap reached");
  assert.equal(meter.spend("b", t0).day.reservedMicro, 0n);
});

test("the month's cap holds when the day's has room, and its refusal holds nothing", () => {
  const { meter } = aMeter();
  reserved(meter, capped(21_000n, 2110n));
  assert.equal(meter.reserve(t0, capped(21_000n, 2110n)), "cap reached");
  const { day: today, month } = meter.spend("k", t0);
  assert.deepEqual([today.reservedMicro, month.reservedMicro], [2100n, 2100n]);
});

test("a cap counts what was spent before it was set, and one lowered under the requests in flight refuses the next", () => {
  const { meter } = aMeter();
  for (let i = 0; i < 3; i++) spendOnce(meter);
  assert.equal(meter.reserve(t0, capped(300n)), "cap reached");
  const open = [reserved(meter, capped(5000n)), reserved(meter, capped(5000n))];
  assert.equal(meter.reserve(t0, capped(1000n, 0n, { requestBytes: 4, maxTokens: 1 })), "cap reached"); // already over it
  for (const reservation of open) meter.settle(t0, reservation, outcome());
  assert.equal(meter.spend("k", t0).day.costMicro, 350n);
  reserved(meter, capped(1000n, 0n, { requestBytes: 4, maxTokens: 1 }));
});

test("a key that must be metered sends nothing that can't be, and another's is counted as an unknown cost", () => {
  const { meter } = aMeter();
  const [noModel, noPrice, notMetered] = [{ metered: false, model: "" }, { model: "gpt-9" }, { meters: false, metered: false, model: "" }];
  for (const cap of [capped(1_000_000n), ask({ strict: true })]) {
    assert.equal(meter.reserve(t0, { ...cap, ...noModel }), "unmetered");
    assert.equal(meter.reserve(t0, { ...cap, ...notMetered }), "unmetered");
    assert.equal(meter.reserve(t0, { ...cap, ...noPrice }), "unknown price");
  }
  assert.equal(meter.spend("k", t0).day.unmetered, 0);
  assert.equal(meter.reserve(t0, ask(notMetered)), undefined);
  assert.equal(meter.spend("k", t0).day.unmetered, 0);
  assert.equal(meter.reserve(t0, ask(noModel)), undefined);
  const unknown = { micro: 0n, estimated: false, unknown: true, model: "" };
  assert.deepEqual(meter.settle(t0, reserved(meter, ask(noPrice)), outcome()), unknown);
  assert.deepEqual(meter.settle(t0, reserved(meter, ask(noPrice)), outcome({ usage: used({ reportedMicro: 9n }), broken: true })), unknown);
  const { unmetered, costMicro, requests } = meter.spend("k", t0).month;
  assert.deepEqual([unmetered, costMicro, requests], [3, 0n, 0]);
  assert.equal(meter.settle(t0, reserved(meter, ask(noPrice)), outcome({ usage: used({ reportedMicro: 99n }) })).micro, 99n);
});

test("prices set while a request runs apply from the next one", () => {
  const { meter, prices } = aMeter();
  const free: Override[] = [{ upstreamId: "", model: "m", input: 0, output: 0, maxOutput: 1 }];
  const before = reserved(meter);
  prices.setOverrides(free);
  const after = reserved(meter);
  assert.equal(meter.spend("k", t0).day.reservedMicro, 2100n);
  assert.deepEqual([meter.settle(t0, before, outcome()).micro, meter.settle(t0, after, outcome()).micro], [70n, 0n]);
  // Nor does a price that goes leave a request without one.
  prices.setOverrides([{ upstreamId: "", model: "own", input: 1_000_000, output: 1_000_000, maxOutput: 10 }]);
  const own = reserved(meter, ask({ model: "own" }));
  prices.setOverrides([]);
  assert.equal(meter.settle(t0, own, outcome()).micro, 60n);
});

test("a request over midnight gives back its reservation where it was taken, and is charged to the new day and month", () => {
  const { meter } = aMeter();
  meter.load("Europe/Berlin", []);
  const [late, after] = [Date.UTC(2026, 10, 30, 22, 30), Date.UTC(2026, 10, 30, 23, 0)]; // 23:30 and 00:00 in Berlin
  spendOnce(meter, late);
  const open = reserved(meter, ask(), late);
  assert.deepEqual([meter.spend("k", late).day.label, meter.spend("k", late).day.costMicro, meter.spend("k", late).day.reservedMicro], ["2026-11-30", 70n, 2100n]);
  assert.equal(typeof meter.reserve(after, capped(2100n, 2100n)), "object"); // a new day has all of its cap
  meter.settle(after, open, outcome());
  const [old, now] = [meter.spend("k", late), meter.spend("k", after)];
  assert.deepEqual([old.day.reservedMicro, old.month.reservedMicro, old.month.costMicro], [0n, 0n, 70n]);
  assert.deepEqual([now.day.label, now.month.label, now.day.costMicro, now.month.costMicro, now.day.reservedMicro], ["2026-12-01", "2026-12", 70n, 70n, 2100n]);
  assert.deepEqual(meter.takeUnsaved(), [row({ day: "2026-11-30", costMicro: 70n, requests: 1 }), row({ day: "2026-12-01", costMicro: 70n, requests: 1 })]);
});

test("the days of a month add up, whatever hours daylight saving gives them", () => {
  const { meter } = aMeter();
  meter.load("America/New_York", []);
  // 25 hours, from 04:00 to 05:00 UTC.
  const [start, end] = [Date.UTC(2026, 10, 1, 4), Date.UTC(2026, 10, 2, 5)];
  for (const at of [start - 1, start, end - 1, end]) spendOnce(meter, at);
  assert.deepEqual([start - 1, end - 1, end].map((at) => [meter.spend("k", at).day.label, meter.spend("k", at).day.requests, meter.spend("k", at).month.requests]), [["2026-10-31", 1, 1], ["2026-11-01", 2, 3], ["2026-11-02", 1, 3]]);
});

test("what an earlier kman spent this month counts, and is not saved again", () => {
  const { meter } = aMeter();
  meter.load("UTC", [row({ costMicro: 100n, estimatedMicro: 40n, requests: 2, unmetered: 1 }), row({ day: "2026-11-02", costMicro: 900n, requests: 9 }), row({ keyId: "other", costMicro: 7n, requests: 1 })]);
  assert.equal(meter.takeUnsaved(), undefined);
  assert.equal(meter.reserve(t0, capped(2199n)), "cap reached");
  assert.equal(meter.reserve(t0, capped(5000n, 3099n)), "cap reached");
  meter.settle(t0, reserved(meter, capped(2200n, 3100n)), outcome());
  const { day: today, month } = meter.spend("k", t0);
  assert.deepEqual([today.costMicro, today.estimatedMicro, today.requests, today.unmetered], [170n, 40n, 3, 1]);
  assert.deepEqual([month.costMicro, month.requests], [1070n, 12]);
  assert.deepEqual(meter.takeUnsaved(), [row({ costMicro: 70n, requests: 1 })]);
});

test("each save holds only what is new since the last one, and what one failed to save goes into the next", () => {
  const { meter } = aMeter();
  spendOnce(meter);
  meter.settle(t0, reserved(meter), outcome({ broken: true }));
  meter.reserve(t0, ask({ metered: false }));
  const first = meter.takeUnsaved()!;
  assert.deepEqual(first, [row({ costMicro: 2170n, estimatedMicro: 2100n, requests: 2, unmetered: 1 })]);
  spendOnce(meter);
  spendOnce(meter, t0, "other");
  assert.equal(meter.reserve(t0, capped(2240n)), "cap reached"); // which counts what is not saved yet
  meter.notSaved(first);
  const second = meter.takeUnsaved()!;
  assert.deepEqual(second, [row({ costMicro: 2240n, estimatedMicro: 2100n, requests: 3, unmetered: 1 }), row({ keyId: "other", costMicro: 70n, requests: 1 })]);
  meter.saved();
  assert.equal(meter.takeUnsaved(), undefined);
  assert.deepEqual([meter.spend("k", t0).day.costMicro, meter.spend("k", t0).day.requests], [2240n, 3]);
});

test("capped keys are refused once no save was confirmed for a minute, whether it failed or nobody said", () => {
  for (const fails of [true, false]) {
    const { meter, clock } = aMeter();
    spendOnce(meter);
    let rows = meter.takeUnsaved()!;
    const states: unknown[] = [];
    for (const at of [0, 30, 59.999, 60, 300]) {
      clock.at = at * second;
      if (fails) {
        meter.notSaved(rows);
        rows = meter.takeUnsaved()!;
      }
      states.push([meter.failedClosed(), typeof meter.reserve(t0, capped(1_000_000n)), typeof meter.reserve(t0, ask())]);
    }
    const [open, closed] = [[false, "object", "object"], [true, "string", "object"]];
    assert.deepEqual(states, [open, open, open, closed, closed]);
    assert.equal(meter.reserve(t0, capped(1_000_000n)), "store unavailable");
    meter.saved(); // late, but there
    assert.equal(meter.failedClosed(), false);
    reserved(meter, capped(1_000_000n));
    assert.equal(meter.takeUnsaved(), undefined);
  }
});

test("after a failed save the store is asked again, though nothing new was spent", () => {
  const { meter, clock } = aMeter();
  spendOnce(meter);
  meter.notSaved(meter.takeUnsaved()!);
  const again = meter.takeUnsaved()!;
  assert.equal(again.length, 1);
  meter.notSaved([]); // the store failed with nothing to lose
  clock.at = 60 * second;
  assert.deepEqual(meter.takeUnsaved(), []);
  assert.equal(meter.failedClosed(), true);
});

test("spend stops at the most the store holds, so one key can't keep the others' from being saved", () => {
  const { meter, prices } = aMeter();
  const most = 2n ** 63n - 1n;
  meter.load("UTC", [row({ costMicro: most - 100n })]);
  prices.setOverrides([{ upstreamId: "", model: "m", input: most, output: most, maxOutput: most }]);
  for (let i = 0; i < 2; i++) meter.settle(t0, reserved(meter), outcome({ broken: true }));
  assert.equal(meter.spend("k", t0).month.costMicro, most);
  assert.deepEqual(meter.takeUnsaved(), [row({ costMicro: 100n, estimatedMicro: 100n, requests: 2 })]);
  assert.equal(meter.reserve(t0, capped(most)), "cap reached");
});

test("days and months that are over are let go of, but not the spend in them that is still to save", () => {
  const { meter } = aMeter();
  spendOnce(meter);
  spendOnce(meter, t0 + 40 * day);
  assert.equal(meter.spend("k", t0).day.costMicro, 0n);
  assert.equal(meter.takeUnsaved()!.length, 2);
});

// The property of SPEC §17, over many mixed requests: spend plus reservations pass a cap by at most what one admitted request
// cost over its reservation, no reservation is left, and what was saved is what was charged.
test("whatever happens to its requests, a key's spend and reservations keep to its cap and its books balance", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const cap = 200_000n;
  const { meter } = aMeter();
  const [open, stored] = [[] as Reservation[], { cost: 0n, requests: 0 }];
  let [charged, admitted, refused, overshoot] = [0n, 0, 0, 0n];
  const keep = (rows: SpendRow[]) => {
    for (const { costMicro, requests } of rows) {
      stored.cost += costMicro;
      stored.requests += requests;
    }
  };
  for (let i = 0; i < 20_000 || open.length > 0; i++) {
    if (i < 20_000 && random(2) === 0) {
      const got = meter.reserve(t0, capped(cap, 0n, { requestBytes: random(2000), maxTokens: 1 + random(1500) }));
      if (typeof got === "object") {
        open.push(got);
        admitted++;
        const { costMicro, reservedMicro } = meter.spend("k", t0).day;
        assert.ok(costMicro + reservedMicro <= cap);
      } else refused++;
    } else if (open.length > 0) {
      const [reservation] = open.splice(random(open.length), 1);
      const before = meter.spend("k", t0).day;
      const ends: Partial<Outcome>[] = [{}, { broken: true }, { status: 429, usage: undefined }, { status: 0, usage: undefined }, { usage: used({ inputTokens: 900 }) }];
      charged += meter.settle(t0, reservation, outcome(ends[random(ends.length)])).micro;
      const { costMicro, reservedMicro } = meter.spend("k", t0).day;
      const more = costMicro + reservedMicro - (before.costMicro + before.reservedMicro);
      if (more > 0n) overshoot += more;
    }
    if (random(50) === 0) {
      const rows = meter.takeUnsaved();
      if (rows && random(3) === 0) meter.notSaved(rows);
      else if (rows) {
        keep(rows);
        meter.saved();
      }
    }
  }
  keep(meter.takeUnsaved() ?? []);
  const { costMicro, reservedMicro, requests } = meter.spend("k", t0).day;
  assert.ok(admitted > 100 && refused > 100);
  assert.ok(costMicro <= cap + overshoot);
  assert.deepEqual([reservedMicro, stored.cost, costMicro, stored.requests], [0n, charged, charged, requests]);
});

test("reload clears accounts, unsaved increments, and fail-closed state before loading restored rows", () => {
  const { meter, clock } = aMeter();
  spendOnce(meter);
  meter.notSaved(meter.takeUnsaved()!);
  meter.takeUnsaved();
  clock.at = 60 * second;
  assert.equal(meter.failedClosed(), true);
  meter.reload("UTC", [row({ keyId: "restored", costMicro: 42n, requests: 1 })]);
  assert.equal(meter.failedClosed(), false);
  assert.equal(meter.takeUnsaved(), undefined);
  assert.equal(meter.spend("k", t0).day.costMicro, 0n);
  assert.deepEqual([meter.spend("restored", t0).day.costMicro, meter.spend("restored", t0).month.requests], [42n, 1]);
});

test("regression F1: a strict key never forwards a request with no model", () => {
  const { meter } = aMeter();
  for (const strict of [capped(1_000_000n), capped(0n, 1_000_000n), ask({ strict: true })]) {
    assert.equal(meter.reserve(t0, { ...strict, metered: false, model: "" }), "unmetered");
    assert.equal(meter.reserve(t0, { ...strict, meters: false, metered: false, model: "" }), "unmetered");
    assert.equal(meter.reserve(t0, { ...strict, model: "unpriced-model" }), "unknown price");
  }
  const { costMicro, reservedMicro, requests, unmetered } = meter.spend("k", t0).day;
  assert.deepEqual([costMicro, reservedMicro, requests, unmetered], [0n, 0n, 0, 0]);
});

test("regression F2: an error with no usage charges nothing", () => {
  const { meter } = aMeter();
  const cap = capped(2100n);
  for (const status of [429, 500, 503]) {
    const r = reserved(meter, cap);
    const charge = meter.settle(t0, r, outcome({ status, usage: undefined }));
    assert.deepEqual([charge.micro, charge.estimated], [0n, false], `status ${status}`);
  }
  const { costMicro, estimatedMicro, reservedMicro, requests } = meter.spend("k", t0).day;
  assert.deepEqual([costMicro, estimatedMicro, reservedMicro, requests], [0n, 0n, 0n, 3]);
  assert.equal(typeof meter.reserve(t0, cap), "object");
});

test("regression F3: a cap added late counts what was spent before", () => {
  const { meter } = aMeter();
  for (let i = 0; i < 4; i++) spendOnce(meter); // 280 spent while uncapped
  assert.equal(meter.reserve(t0, capped(2379n)), "cap reached");
  assert.equal(meter.reserve(t0, capped(0n, 2379n)), "cap reached");
  const r = reserved(meter, capped(2380n, 2380n));
  meter.settle(t0, r, outcome());
  assert.equal(meter.spend("k", t0).day.costMicro, 350n);
});
