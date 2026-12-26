import type { Tx } from "./tx.ts";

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
