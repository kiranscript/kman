import { deletePriceOverride, installScope, listPriceOverrides, type PriceOverride as Row } from "../store/priceoverrides.ts";
import type { Upstream } from "../store/upstreams.ts";
import { readJSON } from "../token/json.ts";
import { amount, array, encode, object, read, string, time, type Infer } from "./schema.ts";
import type { Admin, Command } from "./service.ts";

// The rates that a price may leave out, which then follow another.
const PriceOverrideRates = object("PriceOverrideRates", {
  cached_micro: amount.optional.doc("Cached input. Absent: billed at the input price."),
  cache_write_micro: amount.optional.doc("Cache writes. Absent: billed at the input price."),
  cache_write_1h_micro: amount.optional.doc("One-hour cache writes. Absent: billed at the cache write price."),
  audio_input_micro: amount.optional.doc("Audio input. Absent: billed at the input price."),
  audio_output_micro: amount.optional.doc("Audio output. Absent: billed at the output price."),
  audio_cached_micro: amount.optional.doc("Cached audio input. Absent: billed at the audio input price."),
});

// An operator's price for one model, in the whole install or on one upstream. It wins over the built-in entries until it
// is removed, and replaces a whole entry: the built-in's long-context bands, service tiers and per-call fees do not apply.
export const PriceOverride = object("PriceOverride", {
  upstream: string.omitempty.doc("The upstream it applies to, by name. Absent for an install-wide override."),
  upstream_id: string.omitempty,
  model: string.doc("The model id, matched exactly."),
  input_micro: amount,
  output_micro: amount,
  max_output: amount.doc("The most tokens one response can output, which sizes reservations."),
  ...PriceOverrideRates.fields,
  hides: array(string).omitempty.doc("The sections of the price table whose built-in entry for this model it hides: global or a preset's name."),
  actor: string.doc("Who last set it."),
  updated_at: time,
});

// Deletes an upstream's overrides, as part of the command that deletes the upstream.
export function removeOverridesOf(admin: Admin, { tx, audit }: Command, upstream: Upstream): void {
  for (const row of listPriceOverrides(tx)) {
    if (row.scope !== upstream.id) continue;
    deletePriceOverride(tx, row.scope, row.model);
    audit({ action: "price_override.delete", kind: "price_override", id: `${row.scope}/${row.model}`, before: encode(PriceOverride, shown(admin, row, upstream)) });
  }
}

// upstream is undefined for an override of the whole install.
function shown({ options: { priceSections } }: Admin, row: Row, upstream: Upstream | undefined): Infer<typeof PriceOverride> {
  // An install-wide override hides every built-in entry of the model. One on an upstream hides the entry the upstream would
  // otherwise use: its preset's, or else the global one.
  const sections = priceSections?.(row.model) ?? [];
  const hidden = row.scope === installScope ? sections : [upstream?.preset, "global"].filter((section) => section !== undefined && sections.includes(section)).slice(0, 1);
  return {
    upstream: upstream?.name ?? "", upstream_id: upstream?.id ?? "", model: row.model, input_micro: BigInt(row.input), output_micro: BigInt(row.output),
    max_output: BigInt(row.maxOutput), ...read(PriceOverrideRates, readJSON(row.extraJSON).value), hides: hidden as string[], actor: row.actor, updated_at: row.updatedAt,
  };
}
