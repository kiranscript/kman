// Reads the three datasets the price table is made from (ADR 0007). It reads what it is given: only
// scripts/update-price-data.sh touches the network.
import { attempt, entries, fields, float, integer, list, optional, parseJSON, text, WrongKind, type Value } from "./json.ts";
import { Curve, type Curves, curveOf, higher, larger, mergeCurves, mergeRows, micro, newCurves, perMillion, perToken, type PriceName, Row, toInt64 } from "./rates.ts";

export const urls = {
  litellm: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  "genai-prices": "https://raw.githubusercontent.com/pydantic/genai-prices/main/prices/new_data/v2/data.json",
  "models.dev": "https://models.dev/api.json",
};

export type SourceName = keyof typeof urls;

// Which section of the table each dataset's provider feeds, by the preset names of SPEC §5. openai and anthropic are the
// global section: their ids are the models' own, and any upstream serving them falls back to these prices.
const presetOf: Record<SourceName, Map<string, string>> = {
  litellm: new Map([
    ["openai", "openai"], ["anthropic", "anthropic"], ["gemini", "gemini"], ["groq", "groq"], ["mistral", "mistral"], ["deepseek", "deepseek"],
    ["xai", "xai"], ["together_ai", "together"], ["fireworks_ai", "fireworks"], ["cerebras", "cerebras"], ["openrouter", "openrouter"],
  ]),
  "genai-prices": new Map([
    ["openai", "openai"], ["anthropic", "anthropic"], ["google", "gemini"], ["groq", "groq"], ["mistral", "mistral"], ["deepseek", "deepseek"],
    ["x-ai", "xai"], ["together", "together"], ["fireworks", "fireworks"], ["cerebras", "cerebras"], ["openrouter", "openrouter"],
  ]),
  "models.dev": new Map([
    ["openai", "openai"], ["anthropic", "anthropic"], ["google", "gemini"], ["groq", "groq"], ["mistral", "mistral"], ["deepseek", "deepseek"],
    ["xai", "xai"], ["togetherai", "together"], ["fireworks-ai", "fireworks"], ["cerebras", "cerebras"], ["openrouter", "openrouter"],
  ]),
};

export const presets = new Set(presetOf.litellm.values());

// The LiteLLM modes kman meters (SPEC §8). Any other mode, stated by LiteLLM, keeps the model out of the table whatever
// the other datasets say.
const metered = new Set(["chat", "responses", "completion", "embedding", "realtime"]);

// Names one model in one section of the table.
export type Key = string;
export const keyOf = (preset: string, model: string): Key => `${preset}\0${model}`;
export function splitKey(key: Key): { preset: string; model: string } {
  const at = key.indexOf("\0");
  return { preset: key.slice(0, at), model: key.slice(at + 1) };
}

// What one dataset says.
export class Dataset {
  readonly rows = new Map<Key, Row>();
  readonly excluded = new Set<Key>(); // models it says kman doesn't meter
  readonly aliases: Key[][] = []; // ids it says name one model

  // Keeps the conservative value where a dataset lists a model twice, as LiteLLM does with and without a prefix.
  add(key: Key, row: Row): void {
    const have = this.rows.get(key);
    this.rows.set(key, have ? mergeRows(have, row) : row);
  }
}

// A LiteLLM token price's name: a kind, then an optional long-context threshold, then an optional service tier.
const litellmPrice =
  /^(input_cost_per_token_cache_hit|input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost_above_1hr|cache_creation_input_token_cost|input_cost_per_audio_token|output_cost_per_audio_token|cache_read_input_audio_token_cost)(?:_above_(\d+)k_tokens)?(?:_(batches|flex|priority|fast|ultrafast|balanced))?$/;

const litellmKinds: Record<string, PriceName> = {
  input_cost_per_token: "input",
  output_cost_per_token: "output",
  cache_read_input_token_cost: "cached",
  input_cost_per_token_cache_hit: "cached",
  cache_creation_input_token_cost: "cache_write",
  cache_creation_input_token_cost_above_1hr: "cache_write_1h",
  input_cost_per_audio_token: "audio_input",
  output_cost_per_audio_token: "audio_output",
  cache_read_input_audio_token_cost: "audio_cached",
};

function parseLiteLLM(raw: Buffer): Dataset {
  const out = new Dataset();
  // Every model is read first, whatever its provider: one that isn't an object means the format changed.
  const models = entries(parseJSON(raw)).map(([name, value]) => [name, new Map(entries(value))] as const);
  for (const [name, stated] of models) {
    const provider = attempt(() => text(stated.get("litellm_provider"))) ?? "";
    const mode = attempt(() => text(stated.get("mode"))) ?? "";
    const preset = presetOf.litellm.get(provider);
    if (preset === undefined) continue;
    const key = keyOf(preset, name.startsWith(`${provider}/`) ? name.slice(provider.length + 1) : name);
    if (!metered.has(mode)) {
      out.excluded.add(key);
      continue;
    }
    const row = new Row();
    row.mode = mode;
    row.context = attempt(() => integer(stated.get("max_input_tokens"))) ?? 0n;
    row.maxOutput = attempt(() => integer(stated.get("max_output_tokens"))) ?? 0n;
    for (const [field, value] of stated) {
      const dollars = attempt(() => float(value));
      if (dollars !== undefined) litellmField(row, field, dollars);
    }
    const search = attempt(() => entries(stated.get("search_context_cost_per_query")).map(([, fee]) => float(fee)));
    for (const fee of search ?? []) row.addTool("web_search", micro(fee, perMillion));
    for (const band of attempt(() => list(stated.get("tiered_pricing")).map(litellmBand)) ?? []) {
      if (band.from === undefined) continue;
      curveOf(row.base, "input").set(band.from, band.input);
      curveOf(row.base, "output").set(band.from, band.output);
      curveOf(row.base, "cached").set(band.from, band.cached);
    }
    row.inherit();
    out.add(key, row);
  }
  return out;
}

function litellmField(row: Row, field: string, dollars: number): void {
  switch (field) {
    case "input_cost_per_second":
      if (row.mode === "realtime") row.perMinute = micro(dollars, 60 * perMillion);
      return;
    case "input_cost_per_text_message":
      row.perText = micro(dollars, perMillion);
      return;
    case "file_search_cost_per_1k_calls":
      return row.addTool("file_search", micro(dollars, 1e3));
    case "code_interpreter_cost_per_session":
      return row.addTool("code_interpreter", micro(dollars, perMillion));
    case "google_maps_grounding_cost_per_query":
      return row.addTool("maps_grounding", micro(dollars, perMillion));
  }
  const match = litellmPrice.exec(field);
  if (!match) return;
  const [, kind, thousands, tier] = match;
  const curve = curveOf(tier === undefined ? row.base : row.tier(tier === "batches" ? "batch" : tier), litellmKinds[kind]);
  const price = micro(dollars, perToken);
  if (thousands === undefined) {
    curve.base = higher(curve.base, price);
    return;
  }
  const threshold = BigInt(thousands) * 1000n;
  if (threshold >= 2n ** 63n) throw new Error(`${field}: the threshold is too large`);
  curve.steps.set(threshold, higher(curve.steps.get(threshold), price)!);
}

// Bands by range, which replace a flat price for a few providers.
function litellmBand(value: Value): { from?: bigint; input?: bigint; output?: bigint; cached?: bigint } {
  const at = fields(value, ["input_cost_per_token", "output_cost_per_token", "cache_read_input_token_cost", "range"]);
  const price = optional((v) => micro(float(v), perToken));
  const range = list(at.range).map(float);
  return {
    from: range.length > 0 ? toInt64(range[0]) : undefined,
    input: price(at.input_cost_per_token),
    output: price(at.output_cost_per_token),
    cached: price(at.cache_read_input_token_cost),
  };
}

const genaiKinds = new Map<string, PriceName>([
  ["input_mtok", "input"], ["output_mtok", "output"], ["cache_read_mtok", "cached"], ["cache_write_mtok", "cache_write"], ["cache_write_1h_mtok", "cache_write_1h"],
  ["input_audio_mtok", "audio_input"], ["output_audio_mtok", "audio_output"], ["cache_audio_read_mtok", "audio_cached"],
]);

// Adds one genai-prices price object to curves, keeping the higher where there is one already: prices that apply
// together, such as time windows, are all possible. row takes what isn't a token price; a tier has no row.
function applyPrices(prices: [string, Value][], curves: Curves, row?: Row): void {
  for (const [name, value] of prices) {
    const kind = genaiKinds.get(name);
    if (kind !== undefined) {
      const i = curves.indexOf(curveOf(curves, kind));
      curves[i] = mergeCurves(curves[i], genaiCurve(value));
      continue;
    }
    const amount = attempt(() => float(value));
    if (amount === undefined || row === undefined) continue;
    if (name === "audio_hours") row.perMinute = larger(row.perMinute, micro(amount / 60, perMillion));
    else if (name === "input_text_messages_kcount") row.perText = larger(row.perText, micro(amount / 1000, perMillion));
    else if (name === "web_searches_kcount") row.addTool("web_search", micro(amount / 1000, perMillion));
    else if (name === "storage_searches_kcount") row.addTool("file_search", micro(amount / 1000, perMillion));
  }
}

function genaiCurve(value: Value): Curve {
  const curve = new Curve();
  const flat = attempt(() => float(value));
  if (flat !== undefined) {
    curve.base = micro(flat, perMillion);
    return curve;
  }
  const at = fields(value, ["base", "tiers"]);
  curve.base = micro(float(at.base), perMillion);
  for (const tier of list(at.tiers)) {
    const { start, price } = fields(tier, ["start", "price"]);
    curve.steps.set(integer(start), micro(float(price), perMillion));
  }
  return curve;
}

// Prices, and when they apply. No date means always; a time makes it a daily window.
type Dated = { from: string; window: boolean; prices: [string, Value][] };

function genaiConstraint(value: Value | undefined): { from: string; window: boolean } {
  const at = fields(value, ["start_date", "start_time"]);
  return { from: text(at.start_date), window: text(at.start_time) !== "" };
}

// The prices that apply today from a model's history: the newest ones already started and, when those are only time
// windows, the all-day price they sit on. Time windows all count, so the peak one sets the price.
function inForce(history: Dated[], today: string): Dated[] {
  const started = history.filter((h) => h.from <= today);
  const latest = started.reduce((newest, h) => (h.from > newest ? h.from : newest), "");
  const out = started.filter((h) => h.from === latest);
  if (out.some((h) => !h.window)) return out;
  const allDay = started.filter((h) => !h.window);
  const base = allDay.findLast((h) => allDay.every((other) => other.from <= h.from));
  return base ? [...out, base] : out;
}

// The exact ids a match clause names. A prefix or substring match names no id, and kman matches exactly.
function genaiIds(match: Map<string, Value>): string[] {
  const equals = attempt(() => text(match.get("equals"))) ?? "";
  const either = attempt(() => list(match.get("or")).map((clause) => new Map(entries(clause)))) ?? [];
  return [...(equals === "" ? [] : [equals]), ...either.flatMap(genaiIds)];
}

function parseGenAI(raw: Buffer, now: Date): Dataset {
  const today = now.toISOString().slice(0, 10);
  const out = new Dataset();
  const providers = list(parseJSON(raw)).map((provider) => {
    const at = fields(provider, ["id", "models"]);
    return { id: text(at.id), models: list(at.models).map(genaiModel) };
  });
  for (const provider of providers) {
    const preset = presetOf["genai-prices"].get(provider.id);
    if (preset === undefined) continue;
    for (const model of provider.models) {
      const row = new Row();
      row.context = model.context;
      for (const prices of inForce(genaiHistory(model.prices), today)) applyPrices(prices.prices, row.base, row);
      const tierFrom = new Map<string, string>();
      for (const { tier, from, prices } of model.variants) {
        if (tier === "" || tier === "default" || prices.length === 0 || from > today || from < (tierFrom.get(tier) ?? "")) continue;
        tierFrom.set(tier, from);
        const curves = newCurves();
        applyPrices(prices, curves);
        row.tiers.set(tier, curves);
      }
      row.inherit();
      const keys = [...new Set([model.id, ...genaiIds(model.match)])].map((id) => keyOf(preset, id));
      for (const key of keys) out.add(key, row);
      out.aliases.push(keys);
    }
  }
  return out;
}

function genaiModel(value: Value) {
  const at = fields(value, ["id", "match", "context_window", "prices", "price_variants"]);
  return {
    id: text(at.id),
    match: new Map(entries(at.match)),
    context: integer(at.context_window),
    prices: at.prices,
    variants: list(at.price_variants).map((variant) => {
      const v = fields(variant, ["when", "constraint", "prices"]);
      const when = fields(v.when, ["service_tier", "processing"]);
      const [service, processing] = [text(when.service_tier), text(when.processing)];
      // Only a batch price is a tier among the ways of processing.
      const tier = processing === "" ? service : processing === "batch" && service === "" ? "batch" : "";
      return { tier, from: genaiConstraint(v.constraint).from, prices: entries(v.prices) };
    }),
  };
}

// A model has one price object, or a list of dated ones.
function genaiHistory(prices: Value | undefined): Dated[] {
  if (prices === undefined) throw new WrongKind("a model has no prices");
  if (!Array.isArray(prices)) return [{ from: "", window: false, prices: entries(prices) }];
  return prices.map((dated) => {
    const at = fields(dated, ["constraint", "prices"]);
    return { ...genaiConstraint(at.constraint), prices: entries(at.prices) };
  });
}

const modelsDevKinds: Record<string, PriceName> = {
  input: "input", output: "output", cache_read: "cached", cache_write: "cache_write", input_audio: "audio_input", output_audio: "audio_output",
};
const modelsDevCosts = Object.keys(modelsDevKinds);

type Costs = [PriceName, bigint | undefined][];

function modelsDevPrices(at: Partial<Record<string, Value>>): Costs {
  const price = optional((v) => micro(float(v), perMillion));
  return modelsDevCosts.map((name) => [modelsDevKinds[name], price(at[name])]);
}

function setCosts(curves: Curves, from: bigint, costs: Costs): void {
  for (const [name, price] of costs) curveOf(curves, name).set(from, price);
}

function parseModelsDev(raw: Buffer): Dataset {
  const out = new Dataset();
  const providers = entries(parseJSON(raw)).map(([name, provider]) => {
    const { models } = fields(provider, ["models"]);
    return { name, models: entries(models).map(([id, model]) => ({ id, ...modelsDevModel(model) })) };
  });
  for (const provider of providers) {
    const preset = presetOf["models.dev"].get(provider.name);
    if (preset === undefined) continue;
    for (const { id, context, maxOutput, cost, modes } of provider.models) {
      const row = new Row();
      row.context = context;
      row.maxOutput = maxOutput;
      // models.dev holds DeepSeek's off-peak price, half the peak one, so its DeepSeek prices are never used; its limits
      // are.
      if (cost && preset !== "deepseek") {
        setCosts(row.base, 0n, cost.base);
        // context_over_200k is an older spelling of a tier. Where the real tier is listed, its size is the threshold
        // (gpt-5.4's is 272K), and the name says nothing.
        if (cost.over200k && cost.tiers.length === 0) setCosts(row.base, 200000n, cost.over200k);
        for (const tier of cost.tiers) if (tier.type === "context") setCosts(row.base, tier.size, tier.costs);
        for (const mode of modes) if (mode.costs) setCosts(row.tier(mode.name), 0n, mode.costs);
      }
      row.inherit();
      out.add(keyOf(preset, id), row);
    }
  }
  return out;
}

function modelsDevModel(value: Value) {
  const at = fields(value, ["limit", "cost", "experimental"]);
  const limit = fields(at.limit, ["context", "output"]);
  const costs = optional((v: Value) => modelsDevPrices(fields(v, modelsDevCosts)));
  const cost = optional((v: Value) => {
    const c = fields(v, [...modelsDevCosts, "context_over_200k", "tiers"]);
    const tiers = list(c.tiers).map((tier) => {
      const t = fields(tier, [...modelsDevCosts, "tier"]);
      const { type, size } = fields(t.tier, ["type", "size"]);
      return { type: text(type), size: integer(size), costs: modelsDevPrices(t) };
    });
    return { base: modelsDevPrices(c), over200k: costs(c.context_over_200k), tiers };
  });
  const { modes } = fields(at.experimental, ["modes"]);
  return {
    context: integer(limit.context),
    maxOutput: integer(limit.output),
    cost: cost(at.cost),
    modes: entries(modes).map(([name, mode]) => ({ name, costs: costs(fields(mode, ["cost"]).cost) })),
  };
}

export type Datasets = Record<SourceName, Dataset>;

// Reads the three datasets, refusing one with no rows for kman's presets: its format has changed, or the download was
// cut short.
export function readDatasets(raw: Record<SourceName, Buffer>, now: Date): Datasets {
  const read = (name: SourceName, parse: () => Dataset): Dataset => {
    try {
      return parse();
    } catch (err) {
      throw new Error(`${name}: ${(err as Error).message}`, { cause: err });
    }
  };
  return {
    litellm: read("litellm", () => parseLiteLLM(raw.litellm)),
    "genai-prices": read("genai-prices", () => parseGenAI(raw["genai-prices"], now)),
    "models.dev": read("models.dev", () => parseModelsDev(raw["models.dev"])),
  };
}

export function checkDatasets(all: Datasets): void {
  const empty = Object.entries(all).filter(([, dataset]) => dataset.rows.size === 0);
  if (empty.length > 0) throw new Error(empty.map(([name]) => `${name} has no rows for any preset`).join("\n"));
}
