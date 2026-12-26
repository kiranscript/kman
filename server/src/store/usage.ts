// Usage added up for charts, from the tables that keep it by the hour and by the day, so that no event is read.
import { hourMs } from "./events.ts";
import type { Tx } from "./tx.ts";

// What every key, or one, used in one hour. Money is in microdollars.
export type HourlyUsage = { hour: number; requests: number; blocked: number; errors4xx: number; errors5xx: number; tokensIn: bigint; tokensOut: bigint; costMicro: bigint; unmetered: number };

// The hours that hold from and to, and those between that had any use, oldest first. keyId is empty for every key. Amounts
// are read as text, because node:sqlite refuses a whole number past 2^53.
export function hourlyUsage(tx: Tx, from: number, to: number, keyId: string): HourlyUsage[] {
  const hour = (at: number) => Math.floor(at / hourMs) * hourMs;
  return tx
    .all<Record<"tokensIn" | "tokensOut" | "costMicro", string> & Omit<HourlyUsage, "tokensIn" | "tokensOut" | "costMicro">>(
      "read usage",
      `SELECT hour, SUM(requests) AS requests, SUM(blocked) AS blocked, SUM(errors_4xx) AS errors4xx, SUM(errors_5xx) AS errors5xx, CAST(SUM(tokens_in) AS TEXT) AS tokensIn,
          CAST(SUM(tokens_out) AS TEXT) AS tokensOut, CAST(SUM(cost_micro) AS TEXT) AS costMicro, SUM(unmetered) AS unmetered
        FROM usage_hourly WHERE ${keyId === "" ? "?1 = ''" : "key_id = ?1"} AND hour >= ?2 AND hour <= ?3 GROUP BY hour ORDER BY hour`,
      keyId, hour(from), hour(to),
    )
    .map((row) => ({ ...row, tokensIn: BigInt(row.tokensIn), tokensOut: BigInt(row.tokensOut), costMicro: BigInt(row.costMicro) }));
}

// What every key, or one, spent in one day of the spend_timezone.
export type DailyUsage = { day: string; costMicro: bigint; estimatedMicro: bigint; requests: number; unmetered: number };

export function dailyUsage(tx: Tx, from: string, to: string, keyId: string): DailyUsage[] {
  return tx
    .all<Record<"costMicro" | "estimatedMicro", string> & Omit<DailyUsage, "costMicro" | "estimatedMicro">>(
      "read daily spend",
      `SELECT day, CAST(SUM(cost_micro) AS TEXT) AS costMicro, CAST(SUM(estimated_micro) AS TEXT) AS estimatedMicro, SUM(requests) AS requests, SUM(unmetered_requests) AS unmetered
        FROM spend_daily WHERE ${keyId === "" ? "?1 = ''" : "key_id = ?1"} AND day >= ?2 AND day <= ?3 GROUP BY day ORDER BY day`,
      keyId, from, to,
    )
    .map((row) => ({ ...row, costMicro: BigInt(row.costMicro), estimatedMicro: BigInt(row.estimatedMicro) }));
}
