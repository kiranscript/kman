// The price table: what models cost, from the built-in entries and the price overrides in front of them. The built-in
// ones change only with a release (ADR 0007): nothing here reaches the network, and how old the table is never changes
// what it answers.
import { quote } from "../token/text.ts";
import { charge, held, multiplied, pick, wholeTokens, type Int, type Usage } from "./price.ts";

// Token prices in microdollars per million tokens. An optional price that is absent bills at the one it falls back to,
// never at zero: an absent price and a published price of zero mean different things.
export type Rates = {
  input: Int;
  output: Int;
  cached?: Int; // falls back to input
  cacheWrite?: Int; // falls back to input
  cacheWrite1h?: Int; // falls back to cacheWrite
  audioInput?: Int; // falls back to input
  audioOutput?: Int; // falls back to output
  audioCached?: Int; // falls back to audioInput
};

// A long-context tier: a request whose input is over `above` tokens has all of its tokens billed at these rates, not
// only the tokens over it.
export type Band = Rates & { above: Int };

// One service tier's rates: the base band, then the long-context bands, rising.
export type Schedule = Rates & { long: readonly Band[] };

// What one model costs on one kind of upstream, and how much it can output in one response.
export type Entry = Schedule & {
  mode: string; // chat, responses, completion, embedding or realtime; empty on an override
  contextWindow: Int;
  maxOutput: Int;
  reviewed: boolean; // maxOutput was checked against the provider's docs, rather than taken from the price sources
  tiers: ReadonlyMap<string, Schedule>; // by service tier: batch, flex, priority, fast...
  perMinute: Int; // voice: microdollars per minute, billed per second
  perTextInput: Int; // voice: microdollars per text input
  toolFees: ReadonlyMap<string, Int>; // microdollars per server-tool call, by tool
};

// An operator's price for one model, whole: it replaces the entry, tiers and fees included.
export type Override = Rates & { upstreamId: string; model: string; maxOutput: Int }; // upstreamId is empty for the whole install

export type Origin = "upstream override" | "install override" | "preset" | "global";

// What is known about a request before it is forwarded.
export type Request = {
  upstreamId: string; // finds its overrides; empty sees only the install's
  preset: string;
  model: string;
  multiplierPPM: Int; // the upstream's price multiplier; 1,000,000 is ×1, as is 0
  requestBytes: Int;
  maxTokens: Int; // the request's own limit; 0 when unset
  serviceTier: string;
  durationNs?: Int; // voice: the stretch of session to reserve
};

// The size of a reservation, and what it assumed.
export type Estimate = {
  micro: bigint;
  inputTokens: bigint;
  outputTokens: bigint; // the output allowance
  serviceTier: string; // the tier it is priced at; empty for the base schedule
};

export type Cost = {
  micro: bigint;
  model: string; // the model charged; empty for a reported cost
  serviceTier: string; // the tier charged; empty for the base schedule
  reported: boolean; // the provider reported the cost
};

// A built-in row of the table. preset is empty for a global entry.
export type Listed = { preset: string; model: string; entry: Entry };

type Entries = ReadonlyMap<string, Entry>;

const day = 24 * 60 * 60 * 1000;

// How old the table gets before the status summary and the dashboard ask for an upgrade.
export const staleAfter = 60 * day;

const none: Entries = new Map();

// It never changes once made.
export class Table {
  readonly generatedAt: Date;
  readonly #global: Entries;
  readonly #presets: ReadonlyMap<string, Entries>;
  #install = none;
  #upstreams: ReadonlyMap<string, Entries> = new Map(); // by upstream id

  constructor(generatedAt: Date, global: Entries, presets: ReadonlyMap<string, Entries>) {
    this.generatedAt = generatedAt;
    this.#global = global;
    this.#presets = presets;
  }

  // In milliseconds, and never negative.
  age(now: Date): number {
    return Math.max(now.getTime() - this.generatedAt.getTime(), 0);
  }

  // This decides only what kman says, never what it enforces.
  stale(now: Date): boolean {
    return this.age(now) > staleAfter;
  }

  // The built-in entry for a model on an upstream made from preset: the preset's own, then the global one. Ids match
  // exactly: no date is stripped, and no prefix is enough. An empty preset, a custom upstream, sees only the global ones.
  builtinEntry(preset: string, model: string): Entry | undefined {
    return this.#builtin(preset, model)?.entry;
  }

  #builtin(preset: string, model: string): { entry: Entry; origin: Origin } | undefined {
    const own = this.#presets.get(preset)?.get(model);
    if (own) return { entry: own, origin: "preset" };
    const entry = this.#global.get(model);
    return entry && { entry, origin: "global" };
  }

  // The entry that prices a model on one upstream, and where it came from: that upstream's override, the install's, then
  // the built-in entries.
  resolve(upstreamId: string, preset: string, model: string): { entry: Entry; origin: Origin } | undefined {
    const upstream = this.#upstreams.get(upstreamId)?.get(model);
    if (upstream) return { entry: upstream, origin: "upstream override" };
    const install = this.#install.get(model);
    if (install) return { entry: install, origin: "install override" };
    return this.#builtin(preset, model);
  }

  // A table with the same built-in entries and exactly these overrides, in place of any it had. It throws for a set that
  // can't be enforced.
  withOverrides(overrides: readonly Override[]): Table {
    const install = new Map<string, Entry>();
    const upstreams = new Map<string, Map<string, Entry>>();
    for (const { upstreamId, model, maxOutput, ...rates } of overrides) {
      if (model === "") throw new Error("price override: no model");
      const entry = { ...rates, long: [], mode: "", contextWindow: 0, maxOutput, reviewed: false, tiers: new Map(), perMinute: 0, perTextInput: 0, toolFees: new Map() };
      const wrong = problem(entry);
      if (wrong) throw new Error(`price override of ${quote(model)}: ${wrong}`);
      let entries = install;
      if (upstreamId !== "") {
        entries = upstreams.get(upstreamId) ?? new Map();
        upstreams.set(upstreamId, entries);
      }
      if (entries.has(model)) throw new Error(`price override of ${quote(model)}: given twice`);
      entries.set(model, entry);
    }
    const next = new Table(this.generatedAt, this.#global, this.#presets);
    next.#install = install;
    next.#upstreams = upstreams;
    return next;
  }

  // Every built-in row: the global ones first, then by preset and model.
  all(): Listed[] {
    const sections: [string, Entries][] = [["", this.#global], ...[...this.#presets].sort(([a], [b]) => compare(a, b))];
    return sections.flatMap(([preset, entries]) =>
      Array.from(entries, ([model, entry]) => ({ preset, model, entry })).sort((a, b) => compare(a.model.toLowerCase(), b.model.toLowerCase()) || compare(a.model, b.model)),
    );
  }

  // Sizes a reservation: request bytes ÷ 4 at the input price, plus the output allowance at the output price. The
  // allowance is the request's limit capped at the model's max output, or the max output when it has none. With no tier
  // requested, or one the table doesn't know, it reserves at the dearest. It is undefined for a model the table doesn't
  // know.
  estimate(request: Request): Estimate | undefined {
    const found = this.resolve(request.upstreamId, request.preset, request.model);
    if (!found) return undefined;
    const inputTokens = wholeTokens(request.requestBytes);
    const most = BigInt(found.entry.maxOutput);
    const asked = BigInt(request.maxTokens);
    const outputTokens = asked > 0n && asked < most ? asked : most;
    const usage = { inputTokens, outputTokens, durationNs: request.durationNs };
    const { schedule, tier } = pick(found.entry, request.serviceTier, true, usage);
    return { micro: scaled(charge(found.entry, schedule, usage), found.origin, request.multiplierPPM), inputTokens, outputTokens, serviceTier: tier };
  }

  // Prices a response at what the upstream reports: its model when the table knows it, and else the requested one; the
  // band its actual input falls in; and its tier (the base schedule when it names none, and the dearest when the table
  // doesn't know it). A cost the provider reported is final and needs no price. It is undefined when the table knows
  // neither model.
  cost(usage: Usage): Cost | undefined {
    if (usage.reportedMicro !== undefined) return { micro: held(BigInt(usage.reportedMicro)), model: "", serviceTier: "", reported: true };
    let { model } = usage;
    let found = this.resolve(usage.upstreamId, usage.preset, model);
    if (!found && usage.requestedModel !== "") {
      model = usage.requestedModel;
      found = this.resolve(usage.upstreamId, usage.preset, model);
    }
    if (!found) return undefined;
    const { schedule, tier } = pick(found.entry, usage.serviceTier, false, usage);
    return { micro: scaled(charge(found.entry, schedule, usage), found.origin, usage.multiplierPPM), model, serviceTier: tier, reported: false };
  }
}

// An override of the upstream's own is that upstream's price already, so its multiplier leaves it as it is.
const scaled = (micro: bigint, origin: Origin, ppm: Int) => (origin === "upstream override" ? micro : multiplied(micro, ppm));

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// The table in force. A change of overrides puts a whole new table in place, so a request that holds one is priced by it
// throughout.
export class Prices {
  #table: Table;

  constructor(table: Table) {
    this.#table = table;
  }

  get table(): Table {
    return this.#table;
  }

  // Replaces every override. If it throws, for a set that can't be enforced, the table stays as it was.
  setOverrides(overrides: readonly Override[]): void {
    this.#table = this.#table.withOverrides(overrides);
  }
}

// What makes an entry one that can't be enforced, if anything does.
function problem(entry: Entry): string | undefined {
  if (entry.maxOutput <= 0 && entry.mode !== "embedding" && Number(entry.perMinute) === 0) return "no max output";
  if ([entry.perMinute, entry.perTextInput, ...entry.toolFees.values()].some((price) => price < 0)) return "negative price";
  for (const schedule of [entry, ...entry.tiers.values()]) {
    if (hasNegative(schedule)) return "negative price";
    for (const [i, band] of schedule.long.entries()) {
      if (i > 0 && band.above <= schedule.long[i - 1].above) return "long-context bands are not ascending";
      if (hasNegative(band)) return "negative price";
    }
  }
  return undefined;
}

const hasNegative = ({ input, output, cached = 0, cacheWrite = 0, cacheWrite1h = 0, audioInput = 0, audioOutput = 0, audioCached = 0 }: Rates) =>
  [input, output, cached, cacheWrite, cacheWrite1h, audioInput, audioOutput, audioCached].some((price) => price < 0);

// Reads a table's file, and throws for one that can't be enforced.
export function parse(text: string): Table {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch (err) {
    throw new Error(`price table: ${(err as Error).message}`);
  }
  return tableOf(file);
}

// The table a file's JSON holds. A field it doesn't know is refused, as a mistyped price would be no price.
export function tableOf(file: unknown): Table {
  try {
    const { schema, generated_at, global, presets } = fields(file, "the table", ["schema", "generated_at", "sources", "global", "presets"]);
    if (schema !== 1) throw new Error(`schema ${whole(schema, "schema")}, this kman reads 1`);
    const time = Date.parse(typeof generated_at === "string" ? generated_at : "");
    if (Number.isNaN(time) || time === zeroTime) throw new Error("no generated_at");
    return new Table(
      new Date(time),
      sectionOf("global", global),
      new Map(named(presets, "presets").map(([preset, entries]) => [preset, sectionOf(`preset ${preset}`, entries)])),
    );
  } catch (err) {
    throw new Error(`price table: ${(err as Error).message}`);
  }
}

const zeroTime = Date.parse("0001-01-01T00:00:00Z"); // what Go writes for no time

function sectionOf(where: string, entries: unknown): Entries {
  return new Map(
    named(entries, where).map(([model, value]) => {
      const at = `${where}, model ${quote(model)}`;
      const entry = entryOf(value, at);
      const wrong = problem(entry);
      if (wrong) throw new Error(`${at}: ${wrong}`);
      return [model, entry];
    }),
  );
}

const rateFields = ["input", "output", "cached", "cache_write", "cache_write_1h", "audio_input", "audio_output", "audio_cached"];

function entryOf(value: unknown, at: string): Entry {
  const e = fields(value, at, ["mode", "context", "max_output", "reviewed", ...rateFields, "long", "tiers", "per_minute", "per_text_input", "tools"]);
  return {
    ...scheduleOf(e, at),
    mode: typeof e.mode === "string" ? e.mode : "",
    contextWindow: whole(e.context, at),
    maxOutput: whole(e.max_output, at),
    reviewed: e.reviewed === true,
    tiers: new Map(named(e.tiers, at).map(([tier, schedule]) => [tier, scheduleOf(fields(schedule, at, [...rateFields, "long"]), at)])),
    perMinute: whole(e.per_minute, at),
    perTextInput: whole(e.per_text_input, at),
    toolFees: new Map(named(e.tools, at).map(([tool, fee]) => [tool, whole(fee, at)])),
  };
}

function scheduleOf(s: Fields, at: string): Schedule {
  if (s.long !== undefined && !Array.isArray(s.long)) throw new Error(`${at}: long is not a list`);
  const bands = (s.long ?? []) as unknown[];
  return {
    ...ratesOf(s, at),
    long: bands.map((band) => {
      const b = fields(band, at, ["above", ...rateFields]);
      return { above: whole(b.above, at), ...ratesOf(b, at) };
    }),
  };
}

function ratesOf(r: Fields, at: string): Rates {
  const optional = (value: unknown) => (value === undefined ? undefined : whole(value, at));
  return {
    input: whole(r.input, at),
    output: whole(r.output, at),
    cached: optional(r.cached),
    cacheWrite: optional(r.cache_write),
    cacheWrite1h: optional(r.cache_write_1h),
    audioInput: optional(r.audio_input),
    audioOutput: optional(r.audio_output),
    audioCached: optional(r.audio_cached),
  };
}

type Fields = Record<string, unknown>;

function fields(value: unknown, at: string, known: string[]): Fields {
  const all = named(value, at);
  const unknown = all.find(([name]) => !known.includes(name));
  if (unknown) throw new Error(`${at}: unknown field ${quote(unknown[0])}`);
  return Object.fromEntries(all);
}

function named(value: unknown, at: string): [string, unknown][] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${at}: not an object`);
  return Object.entries(value);
}

function whole(value: unknown, at: string): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value)) throw new Error(`${at}: ${JSON.stringify(value)} is not a whole number`);
  return value as number;
}
