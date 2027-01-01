// The rules of the merge, each on small datasets in their real shapes. Expected values are worked by hand.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { generate, type Inputs, readReviewed, type Report } from "./generate.ts";
import { micro, toInt64 } from "./rates.ts";
import { checkDatasets, readDatasets, splitKey } from "./sources.ts";
import { checkTable, encodeTable, entryParts, readTable, type Table } from "./table.ts";

const now = new Date("2026-11-06T00:00:00Z");

function inputs({ litellm = {}, genai = [], modelsdev = {}, reviewed = {} }: { litellm?: unknown; genai?: unknown; modelsdev?: unknown; reviewed?: unknown }): Inputs {
  const file = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
  return { litellm: file(litellm), "genai-prices": file(genai), "models.dev": file(modelsdev), reviewed: file(reviewed) };
}

function gen(datasets: Parameters<typeof inputs>[0]): { table: Table; report: Report } {
  const made = generate(inputs(datasets), now);
  checkTable(made.table);
  return made;
}

// An entry as the table writes it, parsed.
function entry(table: Table, model: string, preset?: string): Record<string, unknown> | undefined {
  const found = (preset === undefined ? table.global : table.presets.get(preset))?.get(model);
  return found && Object.fromEntries(entryParts(found).map(([name, value]) => [name, JSON.parse(value) as unknown]));
}

const chat = (provider: string, more = {}) => ({ litellm_provider: provider, mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, max_output_tokens: 5, ...more });
const genaiModel = (id: string, prices: unknown, more = {}) => ({ id, prices, ...more });

test("a LiteLLM row becomes an entry with its bands, tiers and tool fees", () => {
  const { table } = gen({
    litellm: {
      "gpt-5.4": {
        litellm_provider: "openai", mode: "chat", max_input_tokens: 1050000, max_output_tokens: 128000,
        input_cost_per_token: 2.5e-6, output_cost_per_token: 1.5e-5, cache_read_input_token_cost: 2.5e-7,
        input_cost_per_token_above_272k_tokens: 5e-6, output_cost_per_token_above_272k_tokens: 2.25e-5, cache_read_input_token_cost_above_272k_tokens: 5e-7,
        input_cost_per_token_flex: 1.25e-6, output_cost_per_token_flex: 7.5e-6,
        input_cost_per_token_above_272k_tokens_batches: 2.5e-6, input_cost_per_token_batches: 1.25e-6,
        search_context_cost_per_query: { search_context_size_low: 0.01, search_context_size_high: 0.03 },
      },
    },
  });
  assert.deepEqual(entry(table, "gpt-5.4"), {
    mode: "chat", context: 1050000, max_output: 128000, input: 2500000, output: 15000000, cached: 250000,
    long: [{ above: 272000, input: 5000000, output: 22500000, cached: 500000 }],
    tiers: {
      flex: { input: 1250000, output: 7500000, cached: 250000, long: [{ above: 272000, input: 1250000, output: 7500000, cached: 500000 }] },
      batch: { input: 1250000, output: 15000000, cached: 250000, long: [{ above: 272000, input: 2500000, output: 22500000, cached: 500000 }] },
    },
    tools: { web_search: 30000 },
  });
});

test("audio and cache-write prices come through", () => {
  const { table } = gen({
    litellm: {
      "gpt-realtime-2.1": {
        litellm_provider: "openai", mode: "realtime", max_output_tokens: 32000, input_cost_per_token: 4e-6, output_cost_per_token: 2.4e-5,
        cache_read_input_token_cost: 4e-7, input_cost_per_audio_token: 3.2e-5, output_cost_per_audio_token: 6.4e-5, cache_read_input_audio_token_cost: 4e-7,
      },
      "claude-opus-5-5": chat("anthropic", { cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6 }),
    },
  });
  assert.deepEqual(entry(table, "gpt-realtime-2.1"), {
    mode: "realtime", max_output: 32000, input: 4000000, output: 24000000, cached: 400000, audio_input: 32000000, audio_output: 64000000, audio_cached: 400000,
  });
  assert.deepEqual(entry(table, "claude-opus-5-5"), { mode: "chat", max_output: 5, input: 1000000, output: 1000000, cache_write: 5000000, cache_write_1h: 8000000 });
});

test("voice is priced per minute and per text input", () => {
  const { table } = gen({
    litellm: { "xai/grok-voice-3.0": { litellm_provider: "xai", mode: "realtime", input_cost_per_second: 0.001333333333333, input_cost_per_text_message: 0.004 } },
    genai: [{ id: "openai", models: [genaiModel("gpt-live-2", { audio_hours: 6, input_text_messages_kcount: 5 })] }],
  });
  assert.deepEqual(entry(table, "grok-voice-3.0", "xai"), { mode: "realtime", per_minute: 80000, per_text_input: 4000 });
  assert.deepEqual(entry(table, "gpt-live-2"), { mode: "realtime", per_minute: 100000, per_text_input: 5000 }); // $6 an hour
});

test("the highest price and the largest limit are kept, and each difference is reported", () => {
  const { table, report } = gen({
    litellm: { "groq/llama-9": chat("groq", { output_cost_per_token: 3e-6, cache_read_input_token_cost: 5e-7, max_input_tokens: 1000, max_output_tokens: 100 }) },
    genai: [{ id: "groq", models: [genaiModel("llama-9", { input_mtok: 2, output_mtok: 1, cache_read_mtok: 0.25 }, { context_window: 2000 })] }],
    modelsdev: { groq: { models: { "llama-9": { cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 3 }, limit: { context: 1500, output: 200 } } } } },
  });
  assert.deepEqual(entry(table, "llama-9", "groq"), { mode: "chat", context: 2000, max_output: 200, input: 2000000, output: 3000000, cached: 500000, cache_write: 3000000 });
  // One source stating a cache-write price is not a disagreement.
  assert.deepEqual(report.disagreements.map((d) => [d.value, d.kept]), [["max_output", 200n], ["input", 2000000n], ["output", 3000000n], ["cached", 500000n]]);
});

test("where long-context thresholds differ, the lower one wins", () => {
  // xAI bills "at or above 200K": genai-prices says over 199,999, the others over 200,000.
  const { table } = gen({
    litellm: { "xai/grok-4.7": chat("xai", { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, input_cost_per_token_above_200k_tokens: 4e-6, output_cost_per_token_above_200k_tokens: 1.2e-5 }) },
    genai: [{ id: "x-ai", models: [genaiModel("grok-4.7", { input_mtok: { base: 2, tiers: [{ start: 199999, price: 4 }] }, output_mtok: { base: 6, tiers: [{ start: 199999, price: 12 }] } })] }],
  });
  assert.deepEqual(entry(table, "grok-4.7", "xai")?.long, [{ above: 199999, input: 4000000, output: 12000000 }]);
});

test("models.dev's context_over_200k is a tier at 200K, unless the real tier is listed", () => {
  const over = { input: 5, output: 22.5 };
  const cost = { input: 2.5, output: 15, context_over_200k: over };
  const { table } = gen({
    modelsdev: {
      google: { models: { "gemini-9": { limit: { output: 9 }, cost } } },
      openai: { models: { "gpt-5.4": { limit: { output: 9 }, cost: { ...cost, tiers: [{ ...over, tier: { type: "context", size: 272000 } }] }, experimental: { modes: { fast: { cost: { input: 3, output: 6 } } } } } } },
    },
  });
  assert.deepEqual(entry(table, "gemini-9", "gemini")?.long, [{ above: 200000, input: 5000000, output: 22500000 }]);
  assert.deepEqual(entry(table, "gpt-5.4")?.long, [{ above: 272000, input: 5000000, output: 22500000 }]);
  assert.deepEqual(entry(table, "gpt-5.4")?.tiers, { fast: { input: 3000000, output: 6000000 } });
});

test("an alias takes the limits of the model it names, and a prefix names no id", () => {
  const { table, report } = gen({
    litellm: { "gpt-a": chat("openai", { max_input_tokens: 50 }) },
    genai: [
      {
        id: "openai",
        models: [
          genaiModel("gpt-a", { input_mtok: 1, output_mtok: 2 }, { match: { or: [{ equals: "gpt-a" }, { equals: "gpt-a-2026-01-01" }, { starts_with: "gpt-a-" }] } }),
          genaiModel("gpt-orphan", { input_mtok: 1, output_mtok: 2 }),
        ],
      },
    ],
  });
  assert.deepEqual([...table.global.keys()], ["gpt-a", "gpt-a-2026-01-01"]);
  assert.deepEqual(entry(table, "gpt-a-2026-01-01"), { mode: "chat", context: 50, max_output: 5, input: 1000000, output: 2000000 });
  assert.deepEqual(report.dropped, ["openai/gpt-orphan: no max output"]);
});

test("DeepSeek is priced at peak, and never from models.dev", () => {
  const { table } = gen({
    genai: [
      {
        id: "deepseek",
        models: [genaiModel("both", [{ constraint: { start_time: "01:00:00Z", end_time: "04:00:00Z" }, prices: { input_mtok: 2, output_mtok: 4 } }, { prices: { input_mtok: 1, output_mtok: 2 } }])],
      },
    ],
    modelsdev: { deepseek: { models: { both: { cost: { input: 1, output: 2 }, limit: { output: 99 } }, "off-peak": { cost: { input: 0.5, output: 1 }, limit: { output: 99 } } } } },
  });
  assert.deepEqual(entry(table, "both", "deepseek"), { mode: "chat", max_output: 99, input: 2000000, output: 4000000 });
  assert.equal(entry(table, "off-peak", "deepseek"), undefined);
});

test("the newest price already in force applies, to each tier apart", () => {
  const { table } = gen({
    genai: [
      {
        id: "openai",
        models: [
          genaiModel(
            "gpt-h",
            [
              { prices: { input_mtok: 9, output_mtok: 9 } },
              { constraint: { start_date: "2026-01-01" }, prices: { input_mtok: 1, output_mtok: 2 } },
              { constraint: { start_date: "2099-01-01" }, prices: { input_mtok: 50, output_mtok: 50 } },
            ],
            {
              price_variants: [
                { when: { service_tier: "default" }, prices: {} },
                { when: { service_tier: "flex" }, prices: { input_mtok: 0.5 }, constraint: { start_date: "2026-02-01" } },
                { when: { service_tier: "fast" }, prices: { input_mtok: 70 }, constraint: { start_date: "2099-01-01" } },
                { when: { processing: "batch" }, prices: { input_mtok: 0.25 } },
                { when: { route: "mistral/eu" }, prices: { input_mtok: 80 } },
              ],
            },
          ),
        ],
      },
    ],
    modelsdev: { openai: { models: { "gpt-h": { limit: { output: 1 } } } } },
  });
  assert.deepEqual(entry(table, "gpt-h"), {
    mode: "chat", max_output: 1, input: 1000000, output: 2000000,
    tiers: { batch: { input: 250000, output: 2000000 }, flex: { input: 500000, output: 2000000 } },
  });
});

test("each preset has its own section, and a host with no preset has none", () => {
  const providers = { gemini: "gemini", groq: "groq", mistral: "mistral", deepseek: "deepseek", xai: "xai", together_ai: "together", fireworks_ai: "fireworks", cerebras: "cerebras", openrouter: "openrouter" };
  const { table } = gen({
    litellm: {
      ...Object.fromEntries(Object.keys(providers).map((provider) => [`${provider}/maker/model`, chat(provider)])),
      "azure/gpt-5.4": chat("azure"), "claude-9": chat("anthropic"), "openai/gpt-prefixed": chat("openai"),
    },
  });
  assert.deepEqual([...table.presets].map(([preset, models]) => [preset, [...models.keys()]]), Object.values(providers).sort().map((preset) => [preset, ["maker/model"]]));
  assert.deepEqual([...table.global.keys()], ["claude-9", "gpt-prefixed"]);
});

test("what kman doesn't meter is left out, whatever the other sources say", () => {
  const { table, report } = gen({
    litellm: { "dall-e-9": chat("openai", { mode: "image_generation" }), "embed-9": { litellm_provider: "openai", mode: "embedding", input_cost_per_token: 1e-7 } },
    modelsdev: { openai: { models: { "dall-e-9": { cost: { input: 1, output: 1 }, limit: { output: 5 } } } } },
  });
  assert.deepEqual([...table.global.keys()], ["embed-9"]);
  assert.deepEqual(report.dropped, []);
});

test("a chat model with no output price is left out; a price of zero is a price", () => {
  // Its reservation would charge nothing for its output, so a cap could be overshot by the whole allowance.
  const { table, report } = gen({
    litellm: { half: chat("openai", { output_cost_per_token: undefined }), free: chat("openai", { input_cost_per_token: 0, output_cost_per_token: 0 }) },
  });
  assert.deepEqual([...table.global.keys()], ["free"]);
  assert.deepEqual(report.dropped, ["openai/half: no output price"]);
});

test("the reviewed max output wins in both directions", () => {
  const review = (max_output: number) => ({ max_output, checked: "2026-11-03", source: "https://example.test" });
  const { table, report } = gen({
    litellm: { "gpt-4.1": chat("openai", { max_output_tokens: 1000000 }), "cerebras/oss": chat("cerebras", { max_output_tokens: 32768 }), other: chat("openai") },
    reviewed: { openai: { "gpt-4.1": review(32768), gone: review(1) }, cerebras: { oss: review(40960) } },
  });
  assert.deepEqual([table.global.get("gpt-4.1")?.maxOutput, table.global.get("gpt-4.1")?.reviewed], [32768n, true]);
  assert.deepEqual([table.presets.get("cerebras")?.get("oss")?.maxOutput, table.global.get("other")?.reviewed], [40960n, false]);
  assert.deepEqual(report.reviewedMissing, ["openai/gone"]);
});

test("a reviewed entry must say when and where it was checked", () => {
  const good = { max_output: 5, checked: "2026-11-03", source: "https://example.test" };
  const read = (preset: string, entryOf: unknown) => readReviewed(Buffer.from(JSON.stringify({ [preset]: { "gpt-x": entryOf } })));
  assert.equal(read("openai", good).size, 1);
  for (const bad of [{ ...good, checked: undefined }, { ...good, source: undefined }, { ...good, max_output: undefined }, { ...good, typo: 1 }]) {
    assert.throws(() => read("openai", bad), /^Error: reviewed file: /);
  }
  assert.throws(() => read("nowhere", good), /"nowhere" is not an LLM preset/);
});

test("a source with no rows is refused, and so is one whose format changed", () => {
  const full = { litellm: { "gpt-x": chat("openai") }, genai: [{ id: "openai", models: [genaiModel("gpt-x", { input_mtok: 1 })] }], modelsdev: { openai: { models: { "gpt-x": {} } } } };
  const check = (datasets: Parameters<typeof inputs>[0]) => checkDatasets(readDatasets(inputs(datasets), now));
  check(full);
  assert.throws(() => check({ ...full, litellm: {} }), /^Error: litellm has no rows/);
  assert.throws(() => check({ ...full, litellm: { sample_spec: { mode: "one of: chat" } } }), /litellm has no rows/);
  assert.throws(() => check({ ...full, genai: [] }), /genai-prices has no rows/);
  assert.throws(() => check({ ...full, modelsdev: {} }), /models\.dev has no rows/);
  assert.throws(() => check({ ...full, genai: { not: "a list" } }), /^Error: genai-prices: found an object where a list belongs/);
});

test("a price past 64 bits is one no table can hold", () => {
  assert.equal(micro(1e30, 1e12), -(2n ** 63n));
  assert.equal(toInt64(2 ** 63), -(2n ** 63n));
  assert.throws(() => gen({ litellm: { "gpt-x": chat("openai", { input_cost_per_token: 1e30 }) } }), /model "gpt-x": negative price/);
});

test("a table reads back as it was written, one model to a line", () => {
  const { table } = gen({ litellm: { b: chat("openai"), a: chat("openai", { max_input_tokens: 7 }), "groq/c": chat("groq") } });
  const text = encodeTable(table);
  assert.equal(encodeTable(readTable(Buffer.from(text), true)), text);
  for (const id of ["a", "b", "c"]) assert.equal(text.split("\n").filter((line) => line.startsWith(`"${id}": {`)).length, 1);
  assert.deepEqual(table.sources.map((s) => [s.url.startsWith("https://"), s.sha256.length]), Array(3).fill([true, 64]));
});

test("the committed table holds every reviewed value", () => {
  const pricing = path.join(import.meta.dirname, "../../../internal/pricing");
  const table = readTable(fs.readFileSync(path.join(pricing, "table.json")), true);
  checkTable(table);
  for (const [key, review] of readReviewed(fs.readFileSync(path.join(pricing, "pricegen/maxoutput.json")))) {
    const { preset, model } = splitKey(key);
    const found = table.presets.get(preset)?.get(model) ?? table.global.get(model);
    assert.deepEqual([found?.maxOutput, found?.reviewed], [review.maxOutput, true], `${preset}/${model}: rerun scripts/update-price-data.sh`);
  }
});
