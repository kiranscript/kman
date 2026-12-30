// All spend: reservations, settlement, counters, spend periods, and failing closed.
//
// Every key on a metered upstream has spend for the day and the month, capped or not, so that a cap added late counts what
// was spent before it. The gateway thread has the only one that counts, and nothing here waits, so a check against a cap and
// the reservation that follows can't be split by another request. What is spent goes to the store as increments, by
// whoever calls takeUnsaved.
import { held, type Int } from "../pricing/price.ts";
import type { Prices, Table } from "../pricing/table.ts";
import type { Usage } from "../profiles/profile.ts";
import { spendLabels, type Labels, type SpendRow } from "../store/spend.ts";

// How often spend is to be saved (SPEC §8), which is also the most of it that a crash can lose.
export const saveEveryMs = 5000;

// How long capped keys go on without a confirmed save.
const failClosedAfterMs = 60_000;

export type MeterOptions = {
  prices: Prices; // read once for each request
  monotonic: () => number; // milliseconds, from a clock that nobody sets
};

// A request, as far as the meter needs to know it.
export type Ask = {
  keyId: string;
  // The upstream's, as the price table wants them: it finds an upstream's overrides by id and its built-in prices by
  // preset, never by name.
  upstreamId: string;
  preset: string;
  multiplierPPM: Int;
  meters: boolean; // the upstream is metered: every request has spend
  metered: boolean; // the request names a model, which one that can be priced does
  model: string;
  maxTokens: Int;
  serviceTier: string;
  requestBytes: Int;
  dailyCapMicro: bigint; // 0 for none
  monthlyCapMicro: bigint;
  strict: boolean; // the key may send only requests that can be metered: it has a cap or a model allowlist
};

// Why a request is refused. A refusal reserves nothing.
export type Refused =
  | "cap reached" // spend, open reservations and this request's together would pass a cap
  | "unmetered" // it can't be metered, and its key may send only requests that can
  | "unknown price" // the same, because its model has no price
  | "store unavailable"; // spend hasn't reached the store for too long to be sure of what a capped key has spent

// A claim on a key's spend, held from before a request is forwarded until it is settled.
export type Reservation = {
  readonly ask: Ask;
  readonly taken: Period; // the day and the month it was taken in
  readonly table: Table; // the prices then, which hold for the whole request
  readonly micro: bigint | undefined; // undefined for a model with no price
  settled: boolean;
};

// How a request ended.
export type Outcome = {
  status: number; // the upstream's, or 0 when it never answered
  usage: Usage | undefined; // what the response reported, as far as it came
  broken: boolean; // the upstream or the app broke off, so what was used can't be known
  free: boolean; // the route costs nothing and reports no usage
};

export type Charge = {
  micro: bigint;
  estimated: boolean; // it is the reservation, charged because the real cost is unknown
  unknown: boolean; // the model has no price and the response reported no cost. micro is then 0, which is not a cost of 0
  model: string; // the model charged, when it was priced by one
};

const free: Charge = Object.freeze({ micro: 0n, estimated: false, unknown: false, model: "" });

// A key's spend in one day or month.
export type Spent = {
  label: string; // 2026-11-11 for a day, 2026-11 for a month
  costMicro: bigint; // what has been charged, estimatedMicro of it as an estimate
  estimatedMicro: bigint;
  reservedMicro: bigint; // held for the requests in flight
  requests: number; // charged
  unmetered: number; // forwarded, at a cost that is not known
};

type Period = { day: Spent; month: Spent };

const nothing = (label: string): Spent => ({ label, costMicro: 0n, estimatedMicro: 0n, reservedMicro: 0n, requests: 0, unmetered: 0 });

const minute = 60_000;
const twoDays = 2 * 24 * 60 * minute;

export class Meter {
  readonly #prices: Prices;
  readonly #monotonic: () => number;
  #labelsOf = spendLabels("UTC");
  #today: Labels & { minute: number } = { day: "", month: "", minute: NaN };
  // Each key's days and months by label, and the ones its last request was in.
  readonly #accounts = new Map<string, { periods: Map<string, Spent>; last: Period | undefined }>();
  #unsaved = new Map<string, SpendRow>(); // by key and day
  #unconfirmedSince: number | undefined; // when the first save since the last confirmed one began

  constructor({ prices, monotonic }: MeterOptions) {
    this.#prices = prices;
    this.#monotonic = monotonic;
  }

  // Sets the zone in which days and months begin at 00:00, and brings in what an earlier kman saved this month, so that a
  // restart neither empties a cap nor loses what a key has spent. It is for a meter that has not taken a request yet.
  load(timeZone: string, rows: readonly SpendRow[]): void {
    this.#labelsOf = spendLabels(timeZone);
    for (const { keyId, day, ...amounts } of rows) {
      const { periods } = this.#account(keyId);
      for (const label of [day, day.slice(0, "2026-11".length)]) add(periodIn(periods, label), amounts);
    }
  }

  // Replaces every in-memory spend counter, unsaved increment, and fail-closed timer with rows (as after a restore).
  reload(timeZone: string, rows: readonly SpendRow[]): void {
    this.#accounts.clear();
    this.#unsaved = new Map();
    this.#unconfirmedSince = undefined;
    this.#today = { day: "", month: "", minute: NaN };
    this.load(timeZone, rows);
  }

  // Takes a reservation for a request, or says why it is refused. It is undefined when there is nothing to reserve: the
  // upstream isn't metered, or the request can't be and its key may send such a one.
  reserve(now: number, ask: Ask): Reservation | Refused | undefined {
    const { dailyCapMicro: dailyCap, monthlyCapMicro: monthlyCap, strict } = ask;
    if (!ask.meters) return strict ? "unmetered" : undefined;
    if ((dailyCap > 0n || monthlyCap > 0n) && this.failedClosed()) return "store unavailable";
    if (!ask.metered) {
      if (strict) return "unmetered";
      this.#count(now, ask.keyId, { ...none, unmetered: 1 });
      return undefined;
    }
    const { table } = this.#prices;
    const micro = table.estimate(ask)?.micro;
    if (micro === undefined && strict) return "unknown price";
    const taken = this.#period(now, ask.keyId);
    if (micro !== undefined) {
      if (!fits(taken.day, micro, dailyCap) || !fits(taken.month, micro, monthlyCap)) return "cap reached";
      for (const period of [taken.day, taken.month]) period.reservedMicro += micro;
    }
    return { ask, taken, table, micro, settled: false };
  }

  // Puts what a request cost in place of its reservation, and says what that was. It takes effect once.
  //
  // A response that reported usage is charged for it, whatever its status: at the model, the service tier and the cost it
  // reported. A broken stream, or an app that left, is charged the whole reservation as an estimate: how much ran is
  // unknown. So is any other 2xx that reported nothing, unless its route is free: it ran, and may have cost anything, so to
  // let it through for nothing would put a cap one route away. Any other response costs nothing.
  settle(now: number, reservation: Reservation | undefined, outcome: Outcome): Charge {
    if (!reservation || reservation.settled) return free;
    reservation.settled = true;
    const { taken, micro, ask } = reservation;
    // A request over midnight gives back what it held in the old day, and is charged to the new one.
    if (micro !== undefined) for (const period of [taken.day, taken.month]) period.reservedMicro -= micro;
    const charge = chargeOf(reservation, outcome);
    const requests = !charge.unknown && (outcome.status !== 0 || outcome.broken) ? 1 : 0;
    this.#count(now, ask.keyId, { costMicro: charge.micro, estimatedMicro: charge.estimated ? charge.micro : 0n, requests, unmetered: charge.unknown ? 1 : 0 });
    return charge;
  }

  // What a key has spent today and this month, saved or not.
  spend(keyId: string, now: number): Readonly<Period> {
    const { day, month } = this.#labels(now);
    const periods = this.#accounts.get(keyId)?.periods;
    return { day: { ...(periods?.get(day) ?? nothing(day)) }, month: { ...(periods?.get(month) ?? nothing(month)) } };
  }

  // Whether no save has been confirmed for so long that capped keys are refused. The next one that is ends it.
  failedClosed(): boolean {
    return this.#unconfirmedSince !== undefined && this.#monotonic() - this.#unconfirmedSince >= failClosedAfterMs;
  }

  // Hands over what has been spent since it was last called, as increments, or undefined when there is nothing to save.
  // Each increment is handed over once, so whoever takes it says how the save went, and for one that may yet succeed says
  // nothing: to save it again could count it twice. After a failure there may be no increments and still a save to make: a
  // refused request adds no spend, so nothing else would show that the store is back.
  takeUnsaved(): SpendRow[] | undefined {
    if (this.#unsaved.size === 0 && this.#unconfirmedSince === undefined) return undefined;
    this.#unconfirmedSince ??= this.#monotonic();
    const rows = [...this.#unsaved.values()];
    this.#unsaved = new Map();
    return rows;
  }

  saved(): void {
    this.#unconfirmedSince = undefined;
  }

  // Takes back the increments of a save that did not happen.
  notSaved(rows: readonly SpendRow[]): void {
    for (const { keyId, day, ...amounts } of rows) add(this.#increment(keyId, day), amounts);
  }

  #count(now: number, keyId: string, amounts: Amounts): void {
    const { day, month } = this.#period(now, keyId);
    const added = add(day, amounts);
    add(month, added);
    add(this.#increment(keyId, day.label), added);
  }

  #increment(keyId: string, day: string): SpendRow {
    const id = `${keyId} ${day}`;
    let row = this.#unsaved.get(id);
    if (!row) this.#unsaved.set(id, (row = { keyId, day, ...none }));
    return row;
  }

  #account(keyId: string) {
    let account = this.#accounts.get(keyId);
    if (!account) this.#accounts.set(keyId, (account = { periods: new Map(), last: undefined }));
    return account;
  }

  #period(now: number, keyId: string): Period {
    const { day, month } = this.#labels(now);
    const account = this.#account(keyId);
    if (account.last?.day.label !== day) account.last = { day: periodIn(account.periods, day), month: periodIn(account.periods, month) };
    return account.last;
  }

  // Every zone's days begin on a whole minute, so a label holds for the rest of it.
  #labels(now: number): Labels {
    const at = Math.floor(now / minute);
    if (at === this.#today.minute) return this.#today;
    const before = this.#today.day;
    this.#today = { ...this.#labelsOf(now), minute: at };
    if (this.#today.day !== before) this.#forgetBefore(this.#labelsOf(now - twoDays).day);
    return this.#today;
  }

  // Lets go of days and months that are over, so that a key's memory doesn't grow for as long as kman runs. A clock that is
  // set back a little still finds its day.
  #forgetBefore(oldest: string): void {
    for (const [keyId, account] of this.#accounts) {
      for (const label of account.periods.keys()) if (label < oldest.slice(0, label.length)) account.periods.delete(label);
      if (account.periods.size === 0) this.#accounts.delete(keyId);
    }
  }
}

type Amounts = Pick<Spent, "costMicro" | "estimatedMicro" | "requests" | "unmetered">;

const none: Amounts = Object.freeze({ costMicro: 0n, estimatedMicro: 0n, requests: 0, unmetered: 0 });

// Adds to a total, and returns what it added. A cost stops at the most that the store holds: past it a save would fail, and
// every other key's with it.
function add(total: Amounts, { costMicro, estimatedMicro, requests, unmetered }: Amounts): Amounts {
  const room = held(total.costMicro + costMicro) - total.costMicro;
  const added = { costMicro: room, estimatedMicro: estimatedMicro < room ? estimatedMicro : room, requests, unmetered };
  total.costMicro += added.costMicro;
  total.estimatedMicro += added.estimatedMicro;
  total.requests += requests;
  total.unmetered += unmetered;
  return added;
}

const fits = ({ costMicro, reservedMicro }: Spent, micro: bigint, cap: bigint) => cap === 0n || costMicro + reservedMicro + micro <= cap;

function periodIn(periods: Map<string, Spent>, label: string): Spent {
  let period = periods.get(label);
  if (!period) periods.set(label, (period = nothing(label)));
  return period;
}

function chargeOf({ micro, table, ask }: Reservation, { status, usage, broken, free: isFree }: Outcome): Charge {
  if (micro === undefined) {
    // The model has no price, so only a cost that the provider reported can be charged.
    if (usage?.reportedMicro === undefined || broken) return { ...free, unknown: true };
    return { ...free, micro: held(usage.reportedMicro) };
  }
  const estimate = { ...free, micro, estimated: true };
  if (broken) return estimate;
  if (usage && (usage.seen || usage.reportedMicro !== undefined)) {
    const cost = table.cost({ ...usage, upstreamId: ask.upstreamId, preset: ask.preset, multiplierPPM: ask.multiplierPPM, model: usage.model || ask.model, requestedModel: ask.model, serviceTier: usage.serviceTier || ask.serviceTier });
    return cost ? { ...free, micro: cost.micro, model: cost.model } : estimate;
  }
  return !isFree && status >= 200 && status <= 299 ? estimate : free;
}
