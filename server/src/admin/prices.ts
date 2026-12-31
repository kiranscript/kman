// The built-in price table as the admin API shows it, and how old it is. The composition root adapts the table, because
// admin may not import pricing.
import { listedOverrides } from "./priceoverrides.ts";
import type { Infer } from "./schema.ts";
import { PriceBand, PriceDataStatus, PriceList, PriceModel, PriceQuery, PriceToolFee } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { PriceBand, PriceDataStatus, PriceList, PriceModel, PriceQuery, PriceToolFee };

export type PriceTable = {
  generatedAt: number;
  staleAfterMs: number; // past this age, ask for an upgrade
  models: readonly Infer<typeof PriceModel>[]; // the global ones first, then by preset
};

const second = 1000;
const day = 24 * 60 * 60 * second;

// How old the table is never changes what kman enforces.
export function priceDataStatus(admin: Admin): Infer<typeof PriceDataStatus> {
  const { generatedAt, staleAfterMs } = tableOf(admin);
  const age = Math.max(admin.options.now() - generatedAt, 0);
  const [days, stale] = [Math.floor(age / day), age > staleAfterMs];
  return { generated_at: generatedAt, age_seconds: Math.floor(age / second), age_days: days, stale, notice: stale ? `price data is ${days} days old, upgrade kman` : "" };
}

// The price table and the overrides in front of it.
export function listPrices(admin: Admin, caller: Caller, { preset, model }: Infer<typeof PriceQuery>): Infer<typeof PriceList> {
  const wanted = model.toLowerCase();
  return {
    status: priceDataStatus(admin),
    models: tableOf(admin).models.filter((row) => (preset === "" || preset === (row.preset || "global")) && row.model.toLowerCase().includes(wanted)),
    overrides: admin.read(caller, (tx) => listedOverrides(admin, tx, preset, wanted)),
  };
}

function tableOf({ options: { prices } }: Admin): PriceTable {
  if (!prices) throw new Error("admin: there is no price table");
  return prices();
}
