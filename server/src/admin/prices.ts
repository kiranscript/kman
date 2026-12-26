// The built-in price table as the admin API shows it, and how old it is. The composition root adapts the table, because
// admin may not import pricing.
import { listedOverrides, PriceOverride } from "./priceoverrides.ts";
import { amount, array, boolean, int64, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

const PriceBand = object("PriceBand", { above_tokens: amount, input_micro: amount, output_micro: amount });

const PriceToolFee = object("PriceToolFee", { tool: string, micro: amount });

// One model in the price table. Prices are per million tokens unless a field says otherwise.
export const PriceModel = object("PriceModel", {
  preset: string.omitempty.doc("The preset this entry belongs to. Absent for a global entry, which every upstream falls back to."),
  model: string.doc("The model id, matched exactly."),
  mode: string.doc("chat, responses, completion, embedding or realtime."),
  input_micro: amount,
  output_micro: amount,
  cached_micro: amount.optional.doc("Cached input. Absent: billed at the input price."),
  cache_write_micro: amount.optional.doc("Cache writes. Absent: billed at the input price."),
  audio_input_micro: amount.optional.doc("Audio input. Absent: billed at the input price."),
  audio_output_micro: amount.optional.doc("Audio output. Absent: billed at the output price."),
  max_output: amount.doc("The most tokens one response can output, which sizes reservations."),
  reviewed: boolean.doc("Whether a person checked max_output against the provider's docs."),
  context_window: amount.omitempty,
  long_context: array(PriceBand).omitempty.doc("Prices for a whole request whose input is over a size."),
  service_tiers: array(string).omitempty.doc("The service tiers with their own prices."),
  per_minute_micro: amount.omitempty.doc("Voice: per minute, billed per second."),
  per_text_input_micro: amount.omitempty.doc("Voice: per text input."),
  tool_fees: array(PriceToolFee).omitempty.doc("Server-tool fees, per call."),
});

export type PriceTable = {
  generatedAt: number;
  staleAfterMs: number; // past this age, ask for an upgrade
  models: readonly Infer<typeof PriceModel>[]; // the global ones first, then by preset
};

export const PriceQuery = object("PriceQuery", {
  preset: string.doc("Only this preset's entries, or global for the global ones, and the overrides that reach them: install-wide ones and those on an upstream built from it."),
  model: string.doc("Only models whose id contains this, in any case. It narrows the overrides too."),
});

export const PriceDataStatus = object("PriceDataStatus", {
  generated_at: time,
  age_seconds: int64,
  age_days: int64,
  stale: boolean.doc("Whether the table is past 60 days old."),
  notice: string.omitempty.doc("What to tell the operator when it is stale."),
});

export const PriceList = object("PriceList", {
  status: PriceDataStatus,
  models: array(PriceModel).doc("The built-in entries. An override below may hide one."),
  overrides: array(PriceOverride).doc("The price overrides, which win over the built-in entries until removed."),
});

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
