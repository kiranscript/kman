// Merges the datasets into the price table, and writes what a person should review besides it (ADR 0007).
import { createHash } from "node:crypto";
import { byBytes, entries, fields, integer, parseJSON, sortedNames, text } from "./json.ts";
import { type Curves, larger, mergeRows, Row, thresholds, toSchedule } from "./rates.ts";
import { type Datasets, type Key, keyOf, presets, readDatasets, type SourceName, splitKey, urls } from "./sources.ts";
import { type Entry, priceNames, schema, type Table } from "./table.ts";

// The presets whose rows are the table's global section.
export const globalPresets = ["openai", "anthropic"];

export type Inputs = Record<SourceName | "reviewed", Buffer>;

// A model's max output, checked by a person against the provider's docs.
export type Reviewed = {
  maxOutput: bigint;
  // Why this max output is right even though it equals the context window, which CI otherwise refuses for a reviewed
  // model. Usually: the provider publishes no separate limit.
  equalsContext: string;
};

export function readReviewed(raw: Buffer): Map<Key, Reviewed> {
  const out = new Map<Key, Reviewed>();
  try {
    for (const [preset, models] of entries(parseJSON(raw))) {
      if (!presets.has(preset)) throw new Error(`"${preset}" is not an LLM preset`);
      for (const [model, value] of entries(models)) {
        const at = fields(value, ["max_output", "checked", "source", "equals_context"], true);
        const maxOutput = integer(at.max_output);
        if (maxOutput <= 0n || !/^\d{4}-\d{2}-\d{2}$/.test(text(at.checked)) || text(at.source) === "") {
          throw new Error(`${preset}/${model} needs max_output, checked (a date) and source`);
        }
        out.set(keyOf(preset, model), { maxOutput, equalsContext: text(at.equals_context) });
      }
    }
  } catch (err) {
    throw new Error(`reviewed file: ${(err as Error).message}`, { cause: err });
  }
  return out;
}

// A value the datasets state differently.
type Disagreement = {
  preset: string;
  model: string;
  tier: string; // empty for the base prices
  value: string; // a price, with its threshold when over one, or max_output
  stated: Map<SourceName, bigint>;
  kept: bigint;
};

export type Report = {
  disagreements: Disagreement[];
  dropped: string[]; // models the datasets list that can't be enforced
  reviewedMissing: string[]; // reviewed models no dataset prices
};

// In the order that decides a model's mode where the datasets state several.
const sourceNames = Object.keys(urls).sort(byBytes) as SourceName[];

// Makes the table, keeping the conservative value wherever the datasets differ, and taking max output from the reviewed
// file where it has the model.
export function generate(inputs: Inputs, now: Date, datasets: Datasets = readDatasets(inputs, now)): { table: Table; report: Report } {
  const reviewed = readReviewed(inputs.reviewed);
  const all = sourceNames.map((name) => ({ name, dataset: datasets[name] }));
  const excluded = new Set(all.flatMap(({ dataset }) => [...dataset.excluded]));
  const listed = new Set(all.flatMap(({ dataset }) => [...dataset.rows.keys()]));

  const seen = new Map<Key, Map<SourceName, Row>>();
  const merged = new Map<Key, Row>();
  for (const key of listed) {
    if (excluded.has(key)) continue;
    const rows = new Map(all.flatMap(({ name, dataset }) => (dataset.rows.has(key) ? [[name, dataset.rows.get(key)!] as const] : [])));
    seen.set(key, rows);
    merged.set(key, [...rows.values()].reduce(mergeRows));
  }
  for (const { dataset } of all) shareLimits(merged, dataset.aliases);

  const table: Table = {
    schema,
    generatedAt: now.toISOString().replace(/\.\d+Z$/, "Z"),
    sources: (Object.keys(urls) as SourceName[]).map((name) => ({ name, url: urls[name], sha256: createHash("sha256").update(inputs[name]).digest("hex") })),
    global: new Map(),
    presets: new Map(),
  };
  const report: Report = { disagreements: [], dropped: [], reviewedMissing: [] };
  for (const key of sortedNames(merged.keys())) {
    const { preset, model } = splitKey(key);
    const row = merged.get(key)!;
    const entry = toEntry(row);
    const review = reviewed.get(key);
    if (review) [entry.maxOutput, entry.reviewed] = [review.maxOutput, true];
    const problem = priceProblem(row) ?? (entry.maxOutput <= 0n && entry.mode !== "embedding" && entry.perMinute === 0n ? "no max output" : undefined);
    if (problem) {
      report.dropped.push(`${preset}/${model}: ${problem}`);
      continue;
    }
    report.disagreements.push(...disagreements(key, seen.get(key)!, row, entry.maxOutput));
    if (globalPresets.includes(preset)) {
      table.global.set(model, entry);
      continue;
    }
    if (!table.presets.has(preset)) table.presets.set(preset, new Map());
    table.presets.get(preset)!.set(model, entry);
  }
  for (const key of sortedNames(reviewed.keys())) {
    if (!merged.has(key)) report.reviewedMissing.push(key.replace("\0", "/"));
  }
  return { table, report };
}

// Gives each id of a model the limits another of its ids has, where a dataset lists a dated id or alias without any.
function shareLimits(merged: Map<Key, Row>, aliases: Key[][]): void {
  for (const group of aliases) {
    const rows = group.flatMap((key) => (merged.has(key) ? [{ key, row: merged.get(key)! }] : []));
    const context = rows.reduce((most, { row }) => larger(most, row.context), 0n);
    const maxOutput = rows.reduce((most, { row }) => larger(most, row.maxOutput), 0n);
    for (const { key, row } of rows) {
      if (row.context !== 0n && row.maxOutput !== 0n) continue;
      const filled = Object.assign(new Row(), row); // the ids of a model share one row
      filled.context ||= context;
      filled.maxOutput ||= maxOutput;
      merged.set(key, filled);
    }
  }
}

// Why a row can't price a request. A row with no output price would reserve nothing for its output, so a cap could be
// overshot by the whole allowance.
function priceProblem(row: Row): string | undefined {
  if (row.perMinute > 0n) return undefined;
  const [input, output] = row.base;
  if (input.base === undefined) return "no price";
  if (output.base === undefined && row.mode !== "embedding") return "no output price";
  return undefined;
}

function toEntry(row: Row): Entry {
  return {
    mode: row.mode || (row.perMinute > 0n ? "realtime" : "chat"),
    context: row.context,
    maxOutput: row.maxOutput,
    reviewed: false,
    base: toSchedule(row.base),
    tiers: new Map([...row.tiers].map(([name, curves]) => [name, toSchedule(curves)])),
    perMinute: row.perMinute,
    perText: row.perText,
    tools: row.tools,
  };
}

// Where the datasets that state a value state it differently. The max output is the datasets', whatever the reviewed
// file says: a person checking the file wants to see how far they are off.
function disagreements(key: Key, seen: Map<SourceName, Row>, merged: Row, keptMax: bigint): Disagreement[] {
  const out: Disagreement[] = [];
  const add = (tier: string, value: string, stated: Map<SourceName, bigint>, kept: bigint): void => {
    if (new Set(stated.values()).size > 1) out.push({ ...splitKey(key), tier, value, stated, kept });
  };
  add("", "max_output", new Map([...seen].flatMap(([name, row]) => (row.maxOutput > 0n ? [[name, row.maxOutput]] : []))), keptMax);

  const compare = (tier: string, curvesOf: (row: Row) => Curves | undefined): void => {
    const all = [...seen].flatMap(([name, row]) => {
      const curves = curvesOf(row);
      return curves ? [{ name, curves }] : [];
    });
    for (const threshold of [-1n, ...thresholds(...all.map(({ curves }) => curves))]) {
      for (const [i, price] of priceNames.entries()) {
        const stated = new Map(
          all.flatMap(({ name, curves }) => {
            const value = curves[i].at(threshold);
            return value === undefined ? [] : [[name, value] as const];
          }),
        );
        add(tier, threshold >= 0n ? `${price} over ${threshold}` : price, stated, [...stated.values()].reduce(larger, 0n));
      }
    }
  };
  compare("", (row) => row.base);
  for (const tier of sortedNames(merged.tiers.keys())) compare(tier, (row) => row.tiers.get(tier));
  return out;
}

// The report is committed, so the weekly diff shows the new disagreements.
export function reportText({ disagreements, dropped, reviewedMissing }: Report): string {
  const rows = disagreements.map((d) => {
    const stated = (name: SourceName): string => String(d.stated.get(name) ?? "");
    return `| ${d.preset} | \`${d.model}\` | ${d.tier} | ${d.value} | ${stated("litellm")} | ${stated("genai-prices")} | ${stated("models.dev")} | ${d.kept} |\n`;
  });
  const list = (title: string, items: string[]): string => `\n## ${title} (${items.length})\n\n${items.map((item) => `- ${item}\n`).join("")}`;
  return (
    "# Price source disagreements\n\n" +
    "Generated by pricegen; do not edit. Each row is a value the sources state differently, in microdollars per million tokens (or tokens, for max output). The table keeps the conservative value, and a person reviews it against the provider's page. See docs/price-data.md.\n" +
    `\n## Disagreements (${rows.length})\n\n| Section | Model | Tier | Value | litellm | genai-prices | models.dev | Kept |\n|---|---|---|---|---|---|---|---|\n` +
    rows.join("") +
    list("Listed by a source but left out of the table", dropped) +
    list("In the reviewed file, but no source lists them", reviewedMissing)
  );
}
