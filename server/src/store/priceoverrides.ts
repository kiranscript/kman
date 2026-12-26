import type { Tx } from "./tx.ts";

export const installScope = "install"; // of an override that is not one upstream's

// An operator's price for one model, in millionths of a dollar per million tokens.
export type PriceOverride = {
  scope: string; // installScope or an upstream's id
  model: string;
  input: bigint;
  output: bigint;
  maxOutput: bigint;
  extraJSON: string; // the other rates; admin owns its form
  actor: string; // who last set it
  updatedAt: number;
  generation: number;
};

// Amounts are read as text, because node:sqlite refuses a whole number past 2^53.
type Row = Omit<PriceOverride, "input" | "output" | "maxOutput"> & { input: string; output: string; maxOutput: string };

const columns = `scope, model, CAST(input AS TEXT) AS input, CAST(output AS TEXT) AS output, CAST(max_output AS TEXT) AS maxOutput, extra_json AS extraJSON,
  actor, updated_at AS updatedAt, generation`;

const exact = (row: Row): PriceOverride => ({ ...row, input: BigInt(row.input), output: BigInt(row.output), maxOutput: BigInt(row.maxOutput) });

// Every override, by scope and model.
export const listPriceOverrides = (tx: Tx): PriceOverride[] => tx.all<Row>("list price overrides", `SELECT ${columns} FROM price_overrides ORDER BY scope, model`).map(exact);

export const priceOverride = (tx: Tx, scope: string, model: string): PriceOverride =>
  exact(tx.one<Row>(`price override ${model}`, `SELECT ${columns} FROM price_overrides WHERE scope = ? AND model = ?`, scope, model));

// Sets the override of a model in a scope, in place of one it has, and returns it as stored.
export function putPriceOverride(tx: Tx, o: Omit<PriceOverride, "generation">): PriceOverride {
  return exact(
    tx.one<Row>(
      `put price override ${o.model}`,
      `INSERT INTO price_overrides (scope, model, input, output, max_output, extra_json, actor, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (scope, model) DO UPDATE SET input = excluded.input, output = excluded.output, max_output = excluded.max_output,
          extra_json = excluded.extra_json, actor = excluded.actor, updated_at = excluded.updated_at, generation = excluded.generation
        RETURNING ${columns}`,
      o.scope, o.model, o.input, o.output, o.maxOutput, o.extraJSON, o.actor, o.updatedAt, tx.generation(),
    ),
  );
}

export function deletePriceOverride(tx: Tx, scope: string, model: string): void {
  tx.generation();
  tx.one(`delete price override ${model}`, `DELETE FROM price_overrides WHERE scope = ? AND model = ? RETURNING model`, scope, model);
}
