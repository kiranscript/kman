import type { Tx } from "./tx.ts";

// One key's spend in one day of the spend_timezone. When rows are added the amounts are increments, and when they are read
// totals. Money is in microdollars.
export type SpendRow = {
  keyId: string;
  day: string; // 2026-11-11
  costMicro: bigint;
  estimatedMicro: bigint; // the part of costMicro charged as an estimate
  requests: number;
  unmetered: number; // requests forwarded whose cost is unknown
};

// Adds each row's amounts to what its key has for its day. Spend is only ever added to. A row of a key that the store does
// not hold is left out, so that it can't stop every other key's spend from being kept.
export function addSpend(tx: Tx, rows: readonly SpendRow[]): void {
  for (const { keyId, day, costMicro, estimatedMicro, requests, unmetered } of rows) {
    tx.run(
      `add spend of key ${keyId}`,
      `INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM virtual_keys WHERE key_id = ?1)
        ON CONFLICT (key_id, day) DO UPDATE SET cost_micro = cost_micro + excluded.cost_micro, estimated_micro = estimated_micro + excluded.estimated_micro,
          requests = requests + excluded.requests, unmetered_requests = unmetered_requests + excluded.unmetered_requests`,
      keyId, day, costMicro, estimatedMicro, requests, unmetered,
    );
  }
}

// Every row whose day is not before day, by key and day, or those of one key. The amounts are read as text, because
// node:sqlite refuses a whole number past 2^53.
export function spendSince(tx: Tx, day: string, keyId = ""): SpendRow[] {
  const rows = tx.all<Omit<SpendRow, "costMicro" | "estimatedMicro"> & { cost: string; estimated: string }>(
    "read spend",
    `SELECT key_id AS keyId, day, CAST(cost_micro AS TEXT) AS cost, CAST(estimated_micro AS TEXT) AS estimated, requests, unmetered_requests AS unmetered
      FROM spend_daily WHERE day >= ?1 AND (?2 = '' OR key_id = ?2) ORDER BY key_id, day`,
    day, keyId,
  );
  return rows.map(({ cost, estimated, ...row }) => ({ ...row, costMicro: BigInt(cost), estimatedMicro: BigInt(estimated) }));
}

export type Labels = { day: string; month: string }; // 2026-11-04 and 2026-11

// Says what day and month a moment, in Unix milliseconds, is in: the labels that spend is kept under. What writes spend and
// what reads it both take them from here, so they never disagree on where a day ends. It throws for a zone that does not
// exist.
export function spendLabels(timeZone: string): (at: number) => Labels {
  const format = new Intl.DateTimeFormat("en", { timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" });
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
    const month = `${parts["year"].padStart(4, "0")}-${parts["month"]}`;
    return { day: `${month}-${parts["day"]}`, month };
  };
}

const dayMs = 24 * 60 * 60 * 1000;
const mostStored = 2n ** 63n - 1n;

// What a month's spend is on course to reach (SPEC §9), made on the day with this label: the spend so far, plus the daily
// average of the 7 days before today for each day left. Today is not in the average, since a day that is not over would
// make it low. The alerts that warn of it and the reads that show it share it.
export type Projection = {
  readonly recentDays: readonly string[]; // the 7 days before today, oldest first
  readonly daysLeft: number; // of the month, after today
};

export function projectionFrom(today: string): Projection {
  const at = Date.parse(`${today}T00:00:00Z`); // a date of the calendar, so counting days from it needs no zone
  const date = new Date(at);
  return {
    recentDays: [7, 6, 5, 4, 3, 2, 1].map((back) => new Date(at - back * dayMs).toISOString().slice(0, 10)),
    daysLeft: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate() - date.getUTCDate(),
  };
}

// The projected total of a month that has spent soFar, from what each day has cost.
export function projectedMonth({ recentDays, daysLeft }: Projection, soFar: bigint, byDay: ReadonlyMap<string, bigint>): { projected: bigint; average: bigint } {
  const recent = recentDays.reduce((sum, day) => sum + (byDay.get(day) ?? 0n), 0n);
  const average = recent / BigInt(recentDays.length);
  const projected = soFar + average * BigInt(daysLeft);
  return { projected: projected > mostStored ? mostStored : projected, average };
}
