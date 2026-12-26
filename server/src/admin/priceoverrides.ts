// An operator's own prices, which win over the built-in table's.
import { deletePriceOverride, installScope, listPriceOverrides, priceOverride, putPriceOverride, type PriceOverride as Row } from "../store/priceoverrides.ts";
import type { Tx } from "../store/tx.ts";
import { listUpstreams, type Upstream } from "../store/upstreams.ts";
import { readJSON } from "../token/json.ts";
import { quote } from "../token/text.ts";
import { found, invalid, stored } from "./errors.ts";
import { upstreamByRef } from "./refs.ts";
import { amount, array, encode, int, object, read, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller, Command } from "./service.ts";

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

// Setting the prices that an override already has changes nothing and records nothing.
export const PriceOverrideSet = object("PriceOverrideSet", {
  upstream: string.omitempty.doc("The upstream to price it on, by name or id. Absent for the whole install."),
  model: string.doc("The model id, matched exactly."),
  input_micro: amount.expected.doc("Input, in microdollars per million tokens."),
  output_micro: amount.expected.doc("Output, in microdollars per million tokens."),
  max_output: amount.expected.doc("The most tokens one response can output, which sizes reservations."),
  ...PriceOverrideRates.fields,
});
type Setting = Infer<typeof PriceOverrideSet>;
type Shown = Infer<typeof PriceOverride>;

export const PriceOverrideRef = object("PriceOverrideRef", {
  upstream: string.doc("The upstream it is on, by name or id. Absent for an install-wide override."),
  model: string.doc("The model id, matched exactly."),
});

export const PriceOverrideImport = object("PriceOverrideImport", { overrides: array(PriceOverrideSet) });

export const PriceOverrideImportResult = object("PriceOverrideImportResult", {
  changed: int.doc("How many it added or changed, each with its own audit entry."),
  unchanged: int.doc("How many already had these prices."),
  overrides: array(PriceOverride).doc("Every override it named, as it now stands."),
});

// An override as requests are priced by it.
export type PublishedOverride = {
  upstreamId: string; // empty for the whole install
  model: string;
  maxOutput: bigint;
  input: bigint;
  output: bigint;
  cached: bigint | undefined;
  cacheWrite: bigint | undefined;
  cacheWrite1h: bigint | undefined;
  audioInput: bigint | undefined;
  audioOutput: bigint | undefined;
  audioCached: bigint | undefined;
};

const maxModelId = 256; // bytes, which is far longer than any

function checkModelId(model: string): void {
  if (model === "") throw invalid("an override needs a model");
  if (Buffer.byteLength(model) > maxModelId) throw invalid(`the model id is over ${maxModelId} bytes`);
  if (/[\p{White_Space}\p{Cc}]/u.test(model)) throw invalid(`the model id ${quote(model)} holds a space or a control character`);
}

// Refuses an override that can't be enforced. A price of zero is fine, as for a local model; no max output would leave a
// reservation with no size.
function check({ model, ...amounts }: Setting): void {
  checkModelId(model);
  for (const name of ["input_micro", "output_micro", "max_output"] as const) {
    if (amounts[name] === undefined) throw invalid(`the override of ${model} needs ${name}`);
  }
  if (amounts.max_output! <= 0n) throw invalid(`the override of ${model} needs a max_output of at least 1`);
  for (const name of ["input_micro", "output_micro", ...(Object.keys(PriceOverrideRates.fields) as (keyof typeof PriceOverrideRates.fields)[])] as const) {
    if ((amounts[name] ?? 0n) < 0n) throw invalid(`the override of ${model} has a negative ${name}`);
  }
}

export const setPriceOverride = async (admin: Admin, caller: Caller, setting: Setting): Promise<Shown> =>
  (await importPriceOverrides(admin, caller, { overrides: [setting] })).overrides[0];

// Sets many overrides, all or none. Those it does not name stay as they are.
export async function importPriceOverrides(admin: Admin, caller: Caller, { overrides }: Infer<typeof PriceOverrideImport>): Promise<Infer<typeof PriceOverrideImportResult>> {
  if (overrides.length === 0) throw invalid("there are no overrides to set");
  overrides.forEach(check);
  const sections = sectionsOf(admin);
  return admin.command(caller, (c) => {
    const seen = new Set<string>();
    let changed = 0;
    const now = overrides.map((setting) => {
      const upstream = setting.upstream === "" ? undefined : upstreamByRef(c.tx, setting.upstream);
      const id = target(upstream?.id ?? installScope, setting.model);
      if (seen.has(id)) throw invalid(`the override of ${setting.model} is given twice`);
      seen.add(id);
      const { override, isNew } = put(c, sections, setting, upstream);
      if (isNew) changed++;
      return override;
    });
    if (changed > 0) c.effects.overrides = publishedOverrides(c.tx);
    return { changed, unchanged: overrides.length - changed, overrides: now };
  });
}

function put({ tx, now, caller, audit }: Command, sections: Sections, setting: Setting, upstream: Upstream | undefined): { override: Shown; isNew: boolean } {
  const { model, input_micro: input, output_micro: output, max_output: maxOutput } = setting;
  const scope = upstream?.id ?? installScope;
  const extraJSON = encode(PriceOverrideRates, setting);
  const before = found(() => priceOverride(tx, scope, model));
  const was = before && shown(sections, before, upstream);
  if (was && before.input === input && before.output === output && before.maxOutput === maxOutput && before.extraJSON === extraJSON) return { override: was, isNew: false };
  const row = putPriceOverride(tx, { scope, model, input: input!, output: output!, maxOutput: maxOutput!, extraJSON, actor: caller.actor, updatedAt: now });
  const override = shown(sections, row, upstream);
  audit({ action: "price_override.set", kind: "price_override", id: target(scope, model), before: was && encode(PriceOverride, was), after: encode(PriceOverride, override) });
  return { override, isNew: true };
}

// Removes one override, and returns what it was. The model goes back to the price that is next in line.
export async function removePriceOverride(admin: Admin, caller: Caller, { upstream: ref, model }: Infer<typeof PriceOverrideRef>): Promise<Shown> {
  checkModelId(model);
  const sections = sectionsOf(admin);
  return admin.command(caller, (c) => {
    const upstream = ref === "" ? undefined : upstreamByRef(c.tx, ref);
    const row = stored(`price override of ${model}`, () => priceOverride(c.tx, upstream?.id ?? installScope, model));
    const removed = remove(c, sections, row, upstream);
    c.effects.overrides = publishedOverrides(c.tx);
    return removed;
  });
}

// Deletes an upstream's overrides, as part of the command that deletes the upstream.
export function removeOverridesOf(admin: Admin, c: Command, upstream: Upstream): void {
  const rows = listPriceOverrides(c.tx).filter(({ scope }) => scope === upstream.id);
  if (rows.length === 0) return;
  const sections = sectionsOf(admin);
  for (const row of rows) remove(c, sections, row, upstream);
  c.effects.overrides = publishedOverrides(c.tx);
}

function remove({ tx, audit }: Command, sections: Sections, row: Row, upstream: Upstream | undefined): Shown {
  const was = shown(sections, row, upstream);
  deletePriceOverride(tx, row.scope, row.model);
  audit({ action: "price_override.delete", kind: "price_override", id: target(row.scope, row.model), before: encode(PriceOverride, was) });
  return was;
}

const target = (scope: string, model: string) => `${scope}/${model}`;

// Every override, by scope and model, that reaches a preset (any, when empty) and whose model id contains model, which is in
// lower case.
export function listedOverrides(admin: Admin, tx: Tx, preset: string, model: string): Shown[] {
  const sections = sectionsOf(admin);
  const upstreams = new Map(listUpstreams(tx).map((upstream) => [upstream.id, upstream]));
  return listPriceOverrides(tx)
    .filter((row) => row.model.toLowerCase().includes(model) && (row.scope === installScope || preset === "" || preset === (upstreams.get(row.scope)?.preset || "global")))
    .map((row) => shown(sections, row, upstreams.get(row.scope)));
}

// Every override as requests are priced by it, which the gateway thread gets whole after any change.
export const publishedOverrides = (tx: Tx): PublishedOverride[] =>
  listPriceOverrides(tx).map((row) => {
    const rates = ratesOf(row);
    return {
      upstreamId: row.scope === installScope ? "" : row.scope, model: row.model, maxOutput: row.maxOutput, input: row.input, output: row.output,
      cached: rates.cached_micro, cacheWrite: rates.cache_write_micro, cacheWrite1h: rates.cache_write_1h_micro,
      audioInput: rates.audio_input_micro, audioOutput: rates.audio_output_micro, audioCached: rates.audio_cached_micro,
    };
  });

function ratesOf({ model, extraJSON }: Row): Infer<typeof PriceOverrideRates> {
  try {
    return read(PriceOverrideRates, readJSON(extraJSON).value);
  } catch (err) {
    throw new Error(`admin: override of ${model}: ${(err as Error).message}`, { cause: err });
  }
}

// The sections of the built-in price table that hold each model: global, then presets.
type Sections = ReadonlyMap<string, readonly string[]>;

function sectionsOf({ options: { prices } }: Admin): Sections {
  const byModel = Map.groupBy(prices?.().models ?? [], ({ model }) => model);
  return new Map(Array.from(byModel, ([model, rows]) => [model, rows.map(({ preset }) => preset || "global")]));
}

// upstream is undefined for an override of the whole install.
function shown(sections: Sections, row: Row, upstream: Upstream | undefined): Shown {
  // An install-wide override hides every built-in entry of the model. One on an upstream hides the entry the upstream would
  // otherwise use: its preset's, or else the global one.
  const having = sections.get(row.model) ?? [];
  const hides = row.scope === installScope ? [...having] : [upstream?.preset ?? "", "global"].filter((section) => having.includes(section)).slice(0, 1);
  return {
    upstream: upstream?.name ?? "", upstream_id: row.scope === installScope ? "" : row.scope, model: row.model, input_micro: row.input, output_micro: row.output,
    max_output: row.maxOutput, ...ratesOf(row), hides, actor: row.actor, updated_at: row.updatedAt,
  };
}
