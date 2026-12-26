import type { Tx } from "./tx.ts";

// What an operator has changed while kman ran, as JSON by the setting's name. A setting that is not there has its default.
export function listSettings(tx: Tx): Map<string, string> {
  return new Map(tx.all<{ key: string; json: string }>("list settings", `SELECT key, value_json AS json FROM settings ORDER BY key`).map(({ key, json }) => [key, json]));
}
