import type { Tx } from "./tx.ts";

export const installScope = "install"; // of an override that is not one upstream's

// An operator's price for one model, in millionths of a dollar per million tokens.
export type PriceOverride = {
  scope: string; // installScope or an upstream's id
  model: string;
  input: number;
  output: number;
  maxOutput: number;
  extraJSON: string; // the other rates; admin owns its form
  actor: string; // who last set it
  updatedAt: number;
  generation: number;
};

const columns = `scope, model, input, output, max_output AS maxOutput, extra_json AS extraJSON, actor, updated_at AS updatedAt, generation`;

// Every override, by scope and model.
export function listPriceOverrides(tx: Tx): PriceOverride[] {
  return tx.all("list price overrides", `SELECT ${columns} FROM price_overrides ORDER BY scope, model`);
}

export function deletePriceOverride(tx: Tx, scope: string, model: string): void {
  tx.generation();
  tx.one(`delete price override ${model}`, `DELETE FROM price_overrides WHERE scope = ? AND model = ? RETURNING model`, scope, model);
}
