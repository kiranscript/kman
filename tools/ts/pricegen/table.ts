// The price table's file: what it holds, how it is written, and what makes one unusable. Everything is in microdollars:
// token prices per million tokens, fees per call.
import { byBytes, entries, fields, flag, integer, list, optional, parseJSON, quoted, sortedNames, text, type Value, WrongKind } from "./json.ts";

export const schema = 1n;

// The kinds of token price, in the order the table writes them.
export const priceNames = ["input", "output", "cached", "cache_write", "cache_write_1h", "audio_input", "audio_output", "audio_cached"] as const;

// One price per name in priceNames. A price nobody states is undefined, which is not zero: it is billed at the price it
// falls back to. Input and output have nothing to fall back to, and are 0n.
export type Rates = (bigint | undefined)[];

// A request with more input than above is billed at these rates, all of it.
export type Band = { above: bigint; rates: Rates };

export type Schedule = { rates: Rates; long: Band[] };

export type Entry = {
  mode: string;
  context: bigint;
  maxOutput: bigint;
  reviewed: boolean; // maxOutput came from the reviewed file
  base: Schedule;
  tiers: Map<string, Schedule>;
  perMinute: bigint;
  perText: bigint;
  tools: Map<string, bigint>;
};

export type Section = Map<string, Entry>;

export type Table = {
  schema: bigint;
  generatedAt: string; // RFC 3339
  sources: { name: string; url: string; sha256: string }[];
  global: Section; // models under their maker's own id
  presets: Map<string, Section>;
};

function readRates(at: Partial<Record<string, Value>>): Rates {
  const price = optional(integer);
  return priceNames.map((name) => (name === "input" || name === "output" ? integer(at[name]) : price(at[name])));
}

function readSchedule(at: Partial<Record<string, Value>>, strict: boolean): Schedule {
  const long = list(at.long).map((value) => {
    const band = fields(value, ["above", ...priceNames], strict);
    return { above: integer(band.above), rates: readRates(band) };
  });
  return { rates: readRates(at), long };
}

function readEntry(value: Value, strict: boolean): Entry {
  const at = fields(value, ["mode", "context", "max_output", "reviewed", ...priceNames, "long", "tiers", "per_minute", "per_text_input", "tools"], strict);
  return {
    mode: text(at.mode),
    context: integer(at.context),
    maxOutput: integer(at.max_output),
    reviewed: flag(at.reviewed),
    base: readSchedule(at, strict),
    tiers: new Map(entries(at.tiers).map(([name, tier]) => [name, readSchedule(fields(tier, [...priceNames, "long"], strict), strict)])),
    perMinute: integer(at.per_minute),
    perText: integer(at.per_text_input),
    tools: new Map(entries(at.tools).map(([name, fee]) => [name, integer(fee)])),
  };
}

// Reads a table. strict refuses fields this version doesn't know.
export function readTable(raw: Buffer, strict: boolean): Table {
  const at = fields(parseJSON(raw), ["schema", "generated_at", "sources", "global", "presets"], strict);
  const section = (value: Value | undefined): Section => new Map(entries(value).map(([model, entry]) => [model, readEntry(entry, strict)]));
  return {
    schema: integer(at.schema),
    generatedAt: time(at.generated_at),
    sources: list(at.sources).map((value) => {
      const source = fields(value, ["name", "url", "sha256"], strict);
      return { name: text(source.name), url: text(source.url), sha256: text(source.sha256) };
    }),
    global: section(at.global),
    presets: new Map(entries(at.presets).map(([preset, models]) => [preset, section(models)])),
  };
}

// A time in RFC 3339, empty when it isn't there.
function time(value: Value | undefined): string {
  const at = text(value);
  if (at !== "" && (!rfc3339.test(at) || Number.isNaN(Date.parse(at)))) throw new WrongKind(`${quoted(at)} is not a time`);
  return at;
}

const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// Refuses a table that can't be enforced, as kman does when it starts.
export function checkTable(table: Table): void {
  if (table.schema !== schema) throw new Error(`price table: schema ${table.schema}, this kman reads ${schema}`);
  if (table.generatedAt === "") throw new Error("price table: no generated_at");
  checkSection("global", table.global);
  for (const [preset, section] of table.presets) checkSection(`preset ${preset}`, section);
}

function checkSection(where: string, section: Section): void {
  for (const [model, entry] of section) {
    const problem = entryProblem(entry);
    if (problem) throw new Error(`price table: ${where}, model ${quoted(model)}: ${problem}`);
  }
}

function entryProblem(e: Entry): string | undefined {
  if (e.maxOutput <= 0n && e.mode !== "embedding" && e.perMinute === 0n) return "no max output";
  const schedules = [e.base, ...e.tiers.values()];
  const prices = [e.perMinute, e.perText, ...e.tools.values(), ...schedules.flatMap((s) => [s.rates, ...s.long.map((band) => band.rates)]).flat()];
  if (prices.some((price) => price !== undefined && price < 0n)) return "negative price";
  if (schedules.some((s) => s.long.some((band, i) => i > 0 && band.above <= s.long[i - 1].above))) return "long-context bands are not ascending";
  return undefined;
}

const object = (parts: [string, string][]): string => `{${parts.map(([name, value]) => `${quoted(name)}:${value}`).join(",")}}`;

function rateParts(rates: Rates): [string, string][] {
  return priceNames.flatMap((name, i) => {
    const price = rates[i];
    const unstated = price === undefined || (price === 0n && (name === "input" || name === "output"));
    return unstated ? [] : [[name, String(price)] as [string, string]];
  });
}

function scheduleParts(s: Schedule): [string, string][] {
  const long = s.long.map((band) => object([["above", String(band.above)], ...rateParts(band.rates)]));
  return [...rateParts(s.rates), ...(long.length > 0 ? [["long", `[${long.join(",")}]`] as [string, string]] : [])];
}

// An entry's fields, each with the value as the table writes it.
export function entryParts(e: Entry): [string, string][] {
  const parts: [string, string][] = [["mode", quoted(e.mode)]];
  const whole = (name: string, value: bigint): void => {
    if (value !== 0n) parts.push([name, String(value)]);
  };
  whole("context", e.context);
  whole("max_output", e.maxOutput);
  if (e.reviewed) parts.push(["reviewed", "true"]);
  parts.push(...scheduleParts(e.base));
  if (e.tiers.size > 0) parts.push(["tiers", object(inOrder(e.tiers).map(([name, tier]) => [name, object(scheduleParts(tier))]))]);
  whole("per_minute", e.perMinute);
  whole("per_text_input", e.perText);
  if (e.tools.size > 0) parts.push(["tools", object(inOrder(e.tools).map(([name, fee]) => [name, String(fee)]))]);
  return parts;
}

function inOrder<T>(map: Map<string, T>): [string, T][] {
  return [...map].sort(([a], [b]) => byBytes(a, b));
}

// Writes a table with one model on a line, so that its diff reads as a list of changed models.
export function encodeTable(table: Table): string {
  const sources = table.sources.map((s) => object([["name", quoted(s.name)], ["url", quoted(s.url)], ["sha256", quoted(s.sha256)]]));
  const section = (models: Section): string => `{${inOrder(models).map(([model, entry]) => `\n${quoted(model)}: ${object(entryParts(entry))}`).join(",")}\n}`;
  const presets = sortedNames(table.presets.keys()).map((preset) => `\n${quoted(preset)}: ${section(table.presets.get(preset)!)}`);
  return `{\n"schema": ${table.schema},\n"generated_at": ${quoted(table.generatedAt)},\n"sources": [${sources.join(",")}],\n"global": ${section(table.global)},\n"presets": {${presets.join(",")}\n}\n}\n`;
}
