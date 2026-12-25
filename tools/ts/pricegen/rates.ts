// What one dataset says a model costs, and how two such statements are merged.
import { priceNames, type Rates, type Schedule } from "./table.ts";

// One price as a function of a request's input tokens: a base, and the prices that replace it over each threshold. A
// dataset can state a long-context price with no base.
export class Curve {
  base: bigint | undefined;
  readonly steps = new Map<bigint, bigint>(); // threshold to the price for input over it

  get empty(): boolean {
    return this.base === undefined && this.steps.size === 0;
  }

  // The price for a request whose input is just over threshold; the base for a threshold of -1.
  at(threshold: bigint): bigint | undefined {
    let price = this.base;
    let best = -1n;
    for (const [above, step] of this.steps) {
      if (above <= threshold && above > best) [price, best] = [step, above];
    }
    return price;
  }

  // Sets the price for input over from, or the base when from is not a threshold.
  set(from: bigint, price: bigint | undefined): void {
    if (price === undefined) return;
    if (from <= 0n) this.base = price;
    else this.steps.set(from, price);
  }
}

// One service tier's prices, one curve per name in priceNames.
export type Curves = Curve[];

export const newCurves = (): Curves => priceNames.map(() => new Curve());

export type PriceName = (typeof priceNames)[number];

export const curveOf = (curves: Curves, name: PriceName): Curve => curves[priceNames.indexOf(name)];

// What one dataset says about one model.
export class Row {
  mode = ""; // empty when the dataset doesn't say
  context = 0n;
  maxOutput = 0n;
  base: Curves = newCurves();
  readonly tiers = new Map<string, Curves>();
  perMinute = 0n;
  perText = 0n;
  readonly tools = new Map<string, bigint>();

  tier(name: string): Curves {
    const have = this.tiers.get(name) ?? newCurves();
    this.tiers.set(name, have);
    return have;
  }

  addTool(name: string, fee: bigint): void {
    this.tools.set(name, larger(this.tools.get(name) ?? 0n, fee));
  }

  // Fills the prices a tier doesn't state from the base: a dataset listing only a flex input price still bills flex
  // output at the normal rate.
  inherit(): void {
    for (const curves of this.tiers.values()) {
      for (const [i, curve] of curves.entries()) if (curve.empty) curves[i] = this.base[i];
    }
  }
}

export const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export function higher(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : larger(a, b);
}

const ascending = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

export function thresholds(...all: Curves[]): bigint[] {
  return [...new Set(all.flat().flatMap((curve) => [...curve.steps.keys()]))].sort(ascending);
}

// The higher price at every point of the input range.
export function mergeCurves(a: Curve, b: Curve): Curve {
  if (a.empty) return b;
  if (b.empty) return a;
  const out = new Curve();
  out.base = higher(a.base, b.base);
  for (const above of [...a.steps.keys(), ...b.steps.keys()]) {
    const price = higher(a.at(above), b.at(above));
    if (price !== undefined) out.steps.set(above, price);
  }
  return out;
}

// The conservative value of everything two rows state: the higher price at every input size, the larger limit.
export function mergeRows(a: Row, b: Row): Row {
  const out = new Row();
  out.mode = a.mode || b.mode;
  out.context = larger(a.context, b.context);
  out.maxOutput = larger(a.maxOutput, b.maxOutput);
  out.perMinute = larger(a.perMinute, b.perMinute);
  out.perText = larger(a.perText, b.perText);
  out.base = a.base.map((curve, i) => mergeCurves(curve, b.base[i]));
  for (const row of [a, b]) {
    for (const [name, fee] of row.tools) out.addTool(name, fee);
    for (const [name, curves] of row.tiers) {
      const into = out.tier(name);
      for (const [i, curve] of curves.entries()) into[i] = mergeCurves(into[i], curve);
    }
  }
  return out;
}

// The prices as the table stores them, without bands that repeat the band below.
export function toSchedule(curves: Curves): Schedule {
  const rates = (threshold: bigint): Rates =>
    curves.map((curve, i) => curve.at(threshold) ?? (priceNames[i] === "input" || priceNames[i] === "output" ? 0n : undefined));
  const out: Schedule = { rates: rates(-1n), long: [] };
  let below = out.rates;
  for (const above of thresholds(curves)) {
    const band = rates(above);
    if (band.every((price, i) => price === below[i])) continue;
    out.long.push({ above, rates: band });
    below = band;
  }
  return out;
}

export const perToken = 1e12; // dollars per token to microdollars per million tokens
export const perMillion = 1e6; // dollars per million tokens to the same, and dollars to microdollars

// Converts dollars, rounding half away from zero.
export function micro(dollars: number, scale: number): bigint {
  const exact = dollars * scale;
  const whole = Math.trunc(exact);
  return toInt64(Math.abs(exact - whole) >= 0.5 ? whole + Math.sign(exact) : whole);
}

// A number past 64 bits becomes the lowest one, as in the Go generator on the machines that run it. A price is then
// negative, so it loses to any other source's, and a table that would hold it is refused.
export function toInt64(x: number): bigint {
  const inRange = x >= -(2 ** 63) && x < 2 ** 63;
  return inRange ? BigInt(Math.trunc(x)) : -(2n ** 63n);
}
