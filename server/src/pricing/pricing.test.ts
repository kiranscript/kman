import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, refusal, type Refusal, type Text } from "../../testing/golden.ts";
import { override, pinned, recordedTable, request, usage, type RecordedOverride, type RecordedRequest, type RecordedTable, type RecordedUsage } from "../../testing/pricing.ts";
import { builtin } from "./builtin.ts";
import { parse, Prices, type Table } from "./table.ts";

type Wanted = { micro: string; service_tier: string };
const recorded = golden<{
  tables: RecordedTable[];
  parse: { name: string; text: Text; want: Refusal | null }[];
  override_sets: { name: string; table: string; overrides: RecordedOverride[]; want: Refusal | null }[];
  resolve: { name: string; table: string; upstream_id: string; preset: string; model: string; want: { origin: string; input: string; output: string; max_output: string } | null }[];
  estimates: { name: string; table: string; request: RecordedRequest; want: (Wanted & { input_tokens: string; output_tokens: string }) | null }[];
  costs: { name: string; table: string; usage: RecordedUsage; want: (Wanted & { model: string; reported: boolean }) | null }[];
  ages: { generated_at: string; now: string; age_ns: string; stale: boolean }[];
}>("pricing");
const tables = new Map(recorded.tables.map((t) => [t.name, recordedTable(t)]));
const table = (name: string): Table => tables.get(name)!;

function assertRefused(run: () => unknown, want: Refusal | null, name: string): void {
  const got = refusal(run);
  if (!want?.go_json_error) return assert.equal(got, want?.error, name);
  // Bad JSON is refused in this parser's own words, after the same start.
  assert.ok(got?.startsWith("price table: "), `${name}: ${got}`);
}

test("a table is taken or refused as Go recorded", () => {
  assert.ok(recorded.parse.length > 0);
  for (const { name, text, want } of recorded.parse) assertRefused(() => parse(bytes(text).toString()), want, name);
});

test("overrides are taken or refused as Go recorded", () => {
  assert.ok(recorded.override_sets.length > 0);
  for (const { name, table: on, overrides, want } of recorded.override_sets) assertRefused(() => table(on).withOverrides(overrides.map(override)), want, name);
});

test("the entry that prices a model is the one Go recorded", () => {
  assert.ok(recorded.resolve.length > 0);
  for (const { name, table: on, upstream_id, preset, model, want } of recorded.resolve) {
    const got = table(on).resolve(upstream_id, preset, model);
    const { input, output, maxOutput } = got?.entry ?? {};
    assert.deepEqual(got ? { origin: got.origin, input: String(input), output: String(output), max_output: String(maxOutput) } : null, want, name);
  }
});

test("reservations are as Go recorded", () => {
  assert.ok(recorded.estimates.length > 0);
  for (const { name, table: on, request: asked, want } of recorded.estimates) {
    const got = table(on).estimate(request(asked));
    assert.deepEqual(got ? { micro: String(got.micro), input_tokens: String(got.inputTokens), output_tokens: String(got.outputTokens), service_tier: got.serviceTier } : null, want, name);
  }
});

test("costs are as Go recorded", () => {
  assert.ok(recorded.costs.length > 0);
  for (const { name, table: on, usage: used, want } of recorded.costs) {
    const got = table(on).cost(usage(used));
    assert.deepEqual(got ? { micro: String(got.micro), model: got.model, service_tier: got.serviceTier, reported: got.reported } : null, want, name);
  }
});

test("a table's age is as Go recorded", () => {
  assert.ok(recorded.ages.length > 0);
  for (const { generated_at, now, age_ns, stale } of recorded.ages) {
    const made = parse(JSON.stringify({ schema: 1, generated_at }));
    assert.deepEqual([String(BigInt(made.age(new Date(now))) * 1_000_000n), made.stale(new Date(now))], [age_ns, stale], `${generated_at}, ${now}`);
  }
});

test("every row of the table, on every tier, is priced as Go recorded", () => {
  const { rows } = golden<{ rows: { preset: string; model: string; request: RecordedRequest; usage: RecordedUsage; tiers: { service_tier: string; estimate_micro: string; cost_micro: string; charged_as: string }[] }[] }>("pricing-rows");
  const prices = pinned();
  const priced = new Set<string>();
  for (const { preset, model, request: asked, usage: used, tiers } of rows) {
    priced.add(`${preset} ${model}`);
    for (const { service_tier, estimate_micro, cost_micro, charged_as } of tiers) {
      const estimate = prices.estimate(request({ ...asked, preset, model, service_tier }))!;
      const cost = prices.cost(usage({ ...used, preset, model, service_tier }))!;
      const at = `${preset} ${model}, tier ${JSON.stringify(service_tier)}, ${JSON.stringify(asked)}`;
      assert.equal(String(estimate.micro), estimate_micro, `estimate of ${at}`);
      assert.deepEqual([String(cost.micro), cost.serviceTier], [cost_micro, charged_as], `cost of ${at}`);
    }
  }
  assert.equal(priced.size, prices.all().length, "some rows have no recorded price");
});

const flat = (more: RecordedOverride = {}) => override({ model: "flat", max_output: "1", input: "7", ...more });

test("an override leaves the table it was put on alone, and the next set replaces it", () => {
  const base = table("sample");
  const once = base.withOverrides([flat(), flat({ upstream_id: "up_a", input: "8" })]);
  const again = once.withOverrides([]);
  assert.deepEqual([base, once, again].map((t) => t.resolve("up_a", "", "flat")?.entry.input), [2_000_000, 8n, 2_000_000]);
  assert.equal(once.builtinEntry("", "flat")?.input, 2_000_000, "the built-in entry is still there to show beside it");
});

test("a change of prices arrives whole or not at all, and not in a table a request holds", () => {
  const prices = new Prices(table("sample"));
  const before = prices.table;
  prices.setOverrides([flat()]);
  const held = prices.table;
  assert.throws(() => prices.setOverrides([flat({ input: "9" }), flat({ model: "" })]), { message: "price override: no model" });
  assert.equal(prices.table, held, "a refused set changed what is in force");
  prices.setOverrides([]);
  assert.deepEqual([before, held, prices.table].map((t) => t.resolve("", "", "flat")?.origin), ["global", "install override", "global"]);
});

test("the table's rows come with the global ones first, then by preset and model", () => {
  const entry = { mode: "chat", max_output: 1 };
  const rows = parse(JSON.stringify({ schema: 1, generated_at: "2026-11-01T00:00:00Z", global: { b: entry, a: entry, B: entry, A: entry }, presets: { y: { m: entry }, x: { m: entry, C: entry } } })).all();
  assert.deepEqual(rows.map(({ preset, model }) => `${preset}/${model}`), ["/A", "/a", "/B", "/b", "x/C", "x/m", "y/m"]);
});

test("a table with a price that is no whole number is refused", () => {
  for (const price of ["1.5", '"1"', "9007199254740993", "null"]) {
    assert.throws(() => parse(`{"schema":1,"generated_at":"2026-11-01T00:00:00Z","global":{"m":{"mode":"chat","max_output":1,"input":${price}}}}`), /^Error: price table: global, model "m": .* is not a whole number$/);
  }
  assert.throws(() => parse('{"schema":1,"generated_at":"0001-01-01T00:00:00Z"}'), { message: "price table: no generated_at" });
});

// These prices were read from the providers' pages (docs/research on the research/model-price-sources branch, and
// rechecked 2026-11-06). They are not derived from the table: a weekly data pull that moves one of them should make a
// person look, and then update it here.
test("the built-in table agrees with the provider pages", () => {
  const cases: [string, string, string, RecordedUsage, number][] = [
    ["gpt-5.4: $2.50 in, $15 out", "openai", "gpt-5.4", { input_tokens: "1000", output_tokens: "1000" }, 2500 + 15000],
    ["gpt-5.4: $0.25 cached", "openai", "gpt-5.4", { cached_tokens: "1000" }, 250],
    ["gpt-5.4 at 272K stays in the base band", "openai", "gpt-5.4", { input_tokens: "272000" }, 680000],
    ["gpt-5.4 over 272K: $5 in, $22.50 out", "openai", "gpt-5.4", { input_tokens: "272001", output_tokens: "1000" }, 1360005 + 22500],
    ["a dated id has its own price: gpt-4o-2024-05-13 at $5/$15", "openai", "gpt-4o-2024-05-13", { input_tokens: "1000", output_tokens: "1000" }, 5000 + 15000],
    ["gpt-4o at $2.50/$10", "openai", "gpt-4o", { input_tokens: "1000", output_tokens: "1000" }, 2500 + 10000],
    ["gpt-realtime-2.1 text $4/$24, audio $32/$64", "openai", "gpt-realtime-2.1", { input_tokens: "1000", output_tokens: "1000", audio_input_tokens: "1000", audio_output_tokens: "1000" }, 4000 + 24000 + 32000 + 64000],
    ["gpt-live-1: $0.05 per minute, billed per second", "openai", "gpt-live-1", { duration_ns: "90000000000" }, 75000],
    ["claude-opus-5-5: $4 in, $20 out", "anthropic", "claude-opus-5-5", { input_tokens: "1000", output_tokens: "1000" }, 4000 + 20000],
    ["claude-opus-5-5: $0.20 hit, $5 write, $8 one-hour write", "anthropic", "claude-opus-5-5", { cached_tokens: "1000", cache_write_tokens: "1000", cache_write_1h_tokens: "1000" }, 200 + 5000 + 8000],
    ["claude-opus-5-5 fast: $8 in, $40 out", "anthropic", "claude-opus-5-5", { service_tier: "fast", input_tokens: "1000", output_tokens: "1000" }, 8000 + 40000],
    ["claude-opus-5-5: $10 per 1,000 web searches", "anthropic", "claude-opus-5-5", { tools: [{ name: "web_search", calls: "3" }] }, 30000],
    ["claude-haiku-5-5 over 100K: $0.50 in, $2.50 out", "anthropic", "claude-haiku-5-5", { input_tokens: "100001", output_tokens: "1000" }, 50001 + 2500],
    ["gemini-2.5-pro over 200K: $2.50 in, $15 out", "gemini", "gemini-2.5-pro", { input_tokens: "200001", output_tokens: "1000" }, 500003 + 15000],
    ["deepseek-v4-pro at the peak $1.32/$3.96", "deepseek", "deepseek-v4-pro", { input_tokens: "1000", output_tokens: "1000" }, 1320 + 3960],
    ["deepseek-v4-pro: a $0.044 hit at peak", "deepseek", "deepseek-v4-pro", { cached_tokens: "1000" }, 44],
    ["grok-4.7 at or above 200K: $4 in, $12 out", "xai", "grok-4.7", { input_tokens: "200000", output_tokens: "1000" }, 800000 + 12000],
    ["grok-voice-3.0: $0.08 per minute, $0.004 per text input", "xai", "grok-voice-3.0", { duration_ns: "60000000000", text_inputs: "1" }, 80000 + 4000],
    ["groq's gpt-oss-120b: $0.33/$0.71", "groq", "openai/gpt-oss-120b", { input_tokens: "1000", output_tokens: "1000" }, 330 + 710],
    ["fireworks' kimi-k3: $3/$15", "fireworks", "accounts/fireworks/models/kimi-k3", { input_tokens: "1000", output_tokens: "1000" }, 3000 + 15000],
  ];
  for (const [name, preset, model, used, want] of cases) assert.equal(builtin().cost(usage({ ...used, preset, model }))?.micro, BigInt(want), name);
});

test("the built-in max outputs agree with the provider pages, and were reviewed", () => {
  for (const [preset, model, want] of [
    ["openai", "gpt-5.4", 128000],
    ["openai", "gpt-4.1", 32768], // LiteLLM's context window would reserve about $8
    ["anthropic", "claude-opus-5-5", 128000],
    ["gemini", "gemini-2.5-pro", 65536],
    ["groq", "openai/gpt-oss-120b", 65536],
    ["cerebras", "gpt-oss-120b", 40960], // the paid tier; LiteLLM has the free tier's 32,768
    ["deepseek", "deepseek-v4-pro", 393216],
  ] as const) {
    const { maxOutput, reviewed } = builtin().builtinEntry(preset, model)!;
    assert.deepEqual([maxOutput, reviewed], [want, true], `${preset}/${model}`);
  }
});

test("dated ids and aliases are in the built-in table, and an id no source lists is not", () => {
  for (const [preset, model] of [["openai", "gpt-5.4-2026-03-05"], ["openai", "gpt-5-4"], ["openai", "gpt-4o-2024-05-13"], ["anthropic", "claude-haiku-4-5-20251001"]]) {
    assert.ok(builtin().builtinEntry(preset, model), `${preset}/${model}`);
  }
  assert.equal(builtin().builtinEntry("openai", "gpt-5.4-unknown"), undefined);
});
