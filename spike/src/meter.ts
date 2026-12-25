// A port of internal/meter. It has one owner, the gateway thread, so a check and the
// reservation that follows it can't be split by another request.
import type { Prices } from "./pricing.ts";
import type { Usage } from "./usage.ts";

export interface Ask {
  keyId: string; upstreamId: string; preset: string; ppm: number; meters: boolean;
  model: string; metered: boolean; maxTokens: number; tier: string; bytes: number;
  dailyCap: bigint; monthlyCap: bigint; strict: boolean;
}
export class Bucket { label: string; held = 0n; cost = 0n; estimated = 0n; requests = 0; unmetered = 0; constructor(label: string) { this.label = label; } }
interface Window { day: Bucket; month: Bucket }
export interface Reservation { ask: Ask; win: Window; amount: bigint; priced: boolean; done: boolean }
export interface Outcome { status: number; usage: Usage | null; broken: boolean; free: boolean }
export interface Charge { micro: bigint; estimated: boolean; unknown: boolean }
export type Refusal = "spend_cap_reached" | "unmetered_request" | "unknown_model_price" | "store_unavailable";
export interface Increment { keyId: string; day: string; cost: bigint; estimated: bigint; requests: number; unmetered: number }
const NONE: Charge = { micro: 0n, estimated: false, unknown: false };

export class Meter {
  private prices: Prices;
  private accounts = new Map<string, Map<string, Bucket>>();
  private unsaved = new Map<string, Increment>();
  private dayStart = 0; private dayEnd = 0; private day = ""; private month = "";
  failingSince = 0;
  constructor(prices: Prices) { this.prices = prices; }

  private roll(now: number) {
    if (now >= this.dayStart && now < this.dayEnd) return;
    this.day = new Date(now).toISOString().slice(0, 10); this.month = this.day.slice(0, 7);
    this.dayStart = Date.parse(this.day + "T00:00:00Z"); this.dayEnd = this.dayStart + 86_400_000;
  }
  private bucket(keyId: string, label: string): Bucket {
    let a = this.accounts.get(keyId);
    if (!a) this.accounts.set(keyId, (a = new Map()));
    let b = a.get(label);
    if (!b) a.set(label, (b = new Bucket(label)));
    return b;
  }
  private window(keyId: string, now: number): Window { this.roll(now); return { day: this.bucket(keyId, this.day), month: this.bucket(keyId, this.month) }; }
  private increment(keyId: string): Increment {
    const id = keyId + this.day;
    let i = this.unsaved.get(id);
    if (!i) this.unsaved.set(id, (i = { keyId, day: this.day, cost: 0n, estimated: 0n, requests: 0, unmetered: 0 }));
    return i;
  }

  load(keyId: string, day: string, cost: bigint, requests: number) {
    for (const label of [day, day.slice(0, 7)]) { const b = this.bucket(keyId, label); b.cost += cost; b.requests += requests; }
  }

  reserve(now: number, a: Ask): Reservation | null | Refusal {
    if (!a.meters) return a.strict ? "unmetered_request" : null;
    if ((a.dailyCap > 0n || a.monthlyCap > 0n) && this.failingSince !== 0 && now - this.failingSince >= 60_000) return "store_unavailable";
    const win = this.window(a.keyId, now);
    if (!a.metered) {
      if (a.strict) return "unmetered_request";
      win.day.unmetered++; win.month.unmetered++; this.increment(a.keyId).unmetered++;
      return null;
    }
    const amount = this.prices.estimate(a.preset, a.model, a.ppm, a.bytes, a.maxTokens, a.tier);
    if (amount === null) return a.strict ? "unknown_model_price" : { ask: a, win, amount: 0n, priced: false, done: false };
    if (a.dailyCap > 0n && win.day.cost + win.day.held + amount > a.dailyCap) return "spend_cap_reached";
    if (a.monthlyCap > 0n && win.month.cost + win.month.held + amount > a.monthlyCap) return "spend_cap_reached";
    win.day.held += amount; win.month.held += amount;
    return { ask: a, win, amount, priced: true, done: false };
  }

  settle(now: number, r: Reservation | null, o: Outcome): Charge {
    if (!r || r.done) return NONE;
    r.done = true;
    let c = NONE;
    let counted = o.status !== 0 || o.broken;
    const u = o.usage;
    if (!r.priced) {
      if (u?.reported && !o.broken) c = { micro: u.reportedMicro, estimated: false, unknown: false };
      else { counted = false; c = { micro: 0n, estimated: false, unknown: true }; }
    } else if (o.broken) c = { micro: r.amount, estimated: true, unknown: false };
    else if (u?.reported) c = { micro: u.reportedMicro, estimated: false, unknown: false };
    else if (u?.seen) {
      const cost = this.prices.cost(r.ask.preset, u.model || r.ask.model, r.ask.model, r.ask.ppm, u.tier || r.ask.tier, u);
      c = cost === null ? { micro: r.amount, estimated: true, unknown: false } : { micro: cost, estimated: false, unknown: false };
    } else if (!o.free && o.status >= 200 && o.status < 300) c = { micro: r.amount, estimated: true, unknown: false };
    r.win.day.held -= r.amount; r.win.month.held -= r.amount;
    const win = this.window(r.ask.keyId, now), inc = this.increment(r.ask.keyId);
    for (const b of [win.day, win.month]) {
      b.cost += c.micro; if (c.estimated) b.estimated += c.micro; if (counted) b.requests++; if (c.unknown) b.unmetered++;
    }
    inc.cost += c.micro; if (c.estimated) inc.estimated += c.micro; if (counted) inc.requests++; if (c.unknown) inc.unmetered++;
    return c;
  }

  forget(keyId: string) { this.accounts.delete(keyId); for (const [id, i] of this.unsaved) if (i.keyId === keyId) this.unsaved.delete(id); }
  spend(keyId: string, now: number): Window { return this.window(keyId, now); }
  /** What has not been saved. The caller gives it back if the save fails. */
  take(): Increment[] { const out = [...this.unsaved.values()]; this.unsaved.clear(); return out; }
  giveBack(incs: Increment[]) {
    for (const i of incs) {
      const id = i.keyId + i.day, cur = this.unsaved.get(id);
      if (!cur) { this.unsaved.set(id, i); continue; }
      cur.cost += i.cost; cur.estimated += i.estimated; cur.requests += i.requests; cur.unmetered += i.unmetered;
    }
  }
}
