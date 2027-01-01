// The warnings that spend and keys raise (SPEC §8, §9): a key that has spent a threshold's share of a cap or soft budget, a
// month that is on course to pass one, and a key about to expire. Each is sent once for its period, also across restarts,
// because the record that it was sent commits with the alert.
import { markWarned, unmarkWarned } from "../store/alerts.ts";
import type { VirtualKey } from "../store/keys.ts";
import { projectedMonth, projectionFrom, type Labels, type Projection } from "../store/spend.ts";
import type { Tx } from "../store/tx.ts";
import { keyPage, type Alert } from "./alert.ts";

// What a key's spend warnings count from, in microdollars, as its policy has it. 0 is none.
export type Limits = {
  dailyCapMicro: bigint;
  monthlyCapMicro: bigint;
  dailyBudgetMicro: bigint;
  monthlyBudgetMicro: bigint;
  softBudgetPercents: readonly number[]; // the key's own thresholds, or none for the install's
};

export type Period = Labels & { projection: Projection; from: string }; // from is the earliest day that a check reads

// The day and the month that a check is for.
export function periodOf(labels: Labels): Period {
  const projection = projectionFrom(labels.day);
  const [first, recent] = [`${labels.month}-01`, projection.recentDays[0]];
  return { ...labels, projection, from: first < recent ? first : recent };
}

// Queues an alert, and returns how many channels it is for.
export type Enqueue = (tx: Tx, alert: Alert) => number;

type Mark = [period: string, threshold: number];

// The warnings of one key, in one transaction.
export class KeyWarnings {
  readonly #tx: Tx;
  readonly #key: VirtualKey;
  readonly #now: number;
  readonly #enqueue: Enqueue;

  constructor(tx: Tx, key: VirtualKey, now: number, enqueue: Enqueue) {
    [this.#tx, this.#key, this.#now, this.#enqueue] = [tx, key, now, enqueue];
  }

  // percents are the install's thresholds, and days what each day has cost.
  spend(limits: Limits, percents: readonly number[], period: Period, days: ReadonlyMap<string, bigint>): void {
    const { day, month } = period;
    const own = limits.softBudgetPercents.length > 0 ? limits.softBudgetPercents : percents;
    let soFar = 0n;
    for (const [day, cost] of days) if (day.startsWith(month)) soFar += cost;
    const { dailyBudgetMicro, dailyCapMicro, monthlyBudgetMicro, monthlyCapMicro } = limits;
    this.#crossed(day, days.get(day) ?? 0n, dailyBudgetMicro || dailyCapMicro, dailyBudgetMicro ? "daily soft budget" : "daily cap", own);
    const [limit, what] = [monthlyBudgetMicro || monthlyCapMicro, monthlyBudgetMicro ? "monthly soft budget" : "monthly cap"];
    this.#crossed(month, soFar, limit, what, own);
    this.#projected(period, soFar, limit, what, days);
  }

  // One alert for the highest threshold newly reached, with a record of all that are, so that none of them follows.
  #crossed(period: string, spent: bigint, limit: bigint, what: string, percents: readonly number[]): void {
    if (limit <= 0n || spent <= 0n) return;
    const marks = this.#marked(percents.filter((percent) => percent > 0 && spent * 100n >= limit * BigInt(percent)).map((percent) => [period, percent]));
    if (marks.length === 0) return;
    const newest = Math.max(...marks.map(([, percent]) => percent));
    this.#warn(marks, {
      kind: "budget", severity: newest >= 100 ? "high" : "medium", title: `${this.#label} has used ${newest}% of its ${what}`,
      evidence: [{ label: "Period", value: period }, { label: "Spent", value: dollars(spent) }, { label: "Limit", value: `${dollars(limit)} (${what})` }],
    });
  }

  // A month past its limit had its threshold alerts, and says nothing more.
  #projected({ month, projection }: Period, soFar: bigint, limit: bigint, what: string, days: ReadonlyMap<string, bigint>): void {
    if (limit <= 0n || soFar >= limit) return;
    const { projected, average } = projectedMonth(projection, soFar, days);
    if (projected <= limit) return;
    const marks = this.#marked([[month, 0]]); // where a threshold has its percentage, which is never 0
    if (marks.length === 0) return;
    this.#warn(marks, {
      kind: "budget_projection", severity: "medium", title: `${this.#label} is projected to pass its ${what}`,
      evidence: [
        { label: "Period", value: month }, { label: "Projected", value: dollars(projected) }, { label: "Limit", value: `${dollars(limit)} (${what})` }, { label: "Spent so far", value: dollars(soFar) },
        { label: "Daily average, last 7 days", value: dollars(average) }, { label: "Days left", value: String(projection.daysLeft) },
      ],
    });
  }

  // One alert for the nearest threshold newly reached. A threshold that had passed when the key was made is no news, and one
  // is reached again when the expiry moves.
  expiry(): void {
    const { id, expiresAt, createdAt } = this.#key;
    if (expiresAt === 0) return;
    const reached = expiryDays.filter((days) => {
      const at = expiresAt - days * dayMs;
      return this.#now >= at && (days === 0 || at > createdAt);
    });
    const expires = new Date(expiresAt).toISOString();
    const marks = this.#marked(reached.map((days) => [`expiry:${expires.slice(0, 19)}Z`, days]));
    if (marks.length === 0) return;
    const days = Math.min(...marks.map(([, days]) => days));
    const evidence = [{ label: "Expires", value: `${expires.slice(0, 10)} ${expires.slice(11, 16)} UTC` }];
    if (days === 0) evidence.push({ label: "Effect", value: "its requests are refused with key_expired" });
    this.#warn(marks, {
      kind: "key_expiry", severity: days > 1 ? "medium" : "high", evidence, commands: [keyPage(id), `Extend TTL: PATCH /admin/v1/keys/${id}`],
      title: `${this.#label} ${days === 0 ? "has expired" : days === 1 ? "expires within a day" : `expires within ${days} days`}`,
    });
  }

  get #label(): string {
    return this.#key.name || this.#key.id;
  }

  // Records these warnings as sent, and returns those that were not before.
  #marked(marks: Mark[]): Mark[] {
    return this.#tx.quietly(() => marks.filter(([period, threshold]) => markWarned(this.#tx, this.#key.id, period, threshold, this.#now)));
  }

  // A warning that no channel got is still owed: one that is added later hears of it.
  #warn(marks: Mark[], alert: Omit<Alert, "time" | "commands"> & { commands?: string[] }): void {
    const { id, name } = this.#key;
    if (this.#enqueue(this.#tx, { commands: [keyPage(id)], ...alert, warning: true, keyId: id, keyName: name, time: this.#now }) > 0) return;
    this.#tx.quietly(() => {
      for (const [period, threshold] of marks) unmarkWarned(this.#tx, id, period, threshold);
    });
  }
}

const dayMs = 24 * 60 * 60 * 1000;
const expiryDays = [7, 1, 0]; // before a key expires, and at 0 when it has

// Microdollars as dollars, with no more digits than it takes: $10, $8.50, $0.025.
export function dollars(micro: bigint): string {
  const fraction = String(micro % 1_000_000n).padStart(6, "0").replace(/0+$/, "");
  return `$${micro / 1_000_000n}${fraction === "" ? "" : `.${fraction.padEnd(2, "0")}`}`;
}
