import { readJSON } from "../token/json.ts";
import type { Tx } from "./tx.ts";

// The key of the learning_period setting, a whole number of seconds (#89). detect reads it in the transaction that raises
// a location rule, so it is the one setting both modules know by name.
export const settingLearningPeriod = "learning_period";

// The learning period of an install that never set one.
export const defaultLearningPeriodMs = 7 * 24 * 60 * 60 * 1000;

// What an operator has changed while kman ran, as JSON by the setting's name. A setting that is not there has its default.
export function listSettings(tx: Tx): Map<string, string> {
  return new Map(tx.all<{ key: string; json: string }>("list settings", `SELECT key, value_json AS json FROM settings ORDER BY key`).map(({ key, json }) => [key, json]));
}

export function putSetting(tx: Tx, key: string, json: string, at: number): void {
  tx.run(
    `put setting ${key}`,
    `INSERT INTO settings (key, value_json, updated_at, generation) VALUES (?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, generation = excluded.generation`,
    key, json, at, tx.generation(),
  );
}

// Returns the install's learning period in milliseconds, or defaultLearningPeriodMs when none was set.
export function learningPeriod(tx: Tx): number {
  const row = tx.all<{ json: string }>("read the learning period", `SELECT value_json AS json FROM settings WHERE key = ?`, settingLearningPeriod)[0];
  if (!row) return defaultLearningPeriodMs;
  const raw = row.json;
  try {
    const { value, end } = readJSON(raw);
    if (/[^ \t\r\n]/.test(raw.slice(end)) || value.type !== "number" || !/^[0-9]{1,19}$/.test(value.text)) throw new Error("not a number of seconds");
    const secs = BigInt(value.text);
    if (BigInt.asIntN(64, secs) !== secs) throw new Error("out of range");
    return Number(secs) * 1000;
  } catch (err) {
    throw new Error(`store: read the learning period: the learning_period setting holds ${raw}`, { cause: err });
  }
}
