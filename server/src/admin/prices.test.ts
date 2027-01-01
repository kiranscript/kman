import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, priceTable, start, type Bench } from "../../testing/admin.ts";
import { importPriceOverrides, PriceOverrideSet, publishedOverrides, removePriceOverride, setPriceOverride } from "./priceoverrides.ts";
import { listPrices, priceDataStatus } from "./prices.ts";
import type { Infer } from "./schema.ts";
import { addUpstream, AddUpstreamRequest } from "./upstreams.ts";

type Setting = Infer<typeof PriceOverrideSet>;

const day = 24 * 60 * 60 * 1000;
const ci = { ...owner, actor: "ci" };
const table = priceTable(["", "gpt-5.4"], ["groq", "openai/gpt-oss-120b"], ["together", "openai/gpt-oss-120b"]);

// An install with an upstream from the preset groq, "g", and a custom one, "acme".
async function priced(t: TestContext, generatedAt = start) {
  const b = await bench(t, { prices: () => ({ ...table, generatedAt }) });
  const add = (request: object) => addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), ...request });
  const [g, acme] = [await add({ name: "g", preset: "groq" }), await add({ name: "acme", host: "api.example.com", path_allowlist: ["GET /v1/things"] })];
  b.published.length = 0;
  return { ...b, g, acme };
}

const setting = (upstream: string, model: string, change: Partial<Setting> = {}): Setting => ({ upstream, model, input_micro: 3_000_000n, output_micro: 9_000_000n, max_output: 2000n, ...change });
const set = ({ admin }: Pick<Bench, "admin">, ...args: Parameters<typeof setting>) => setPriceOverride(admin, owner, setting(...args));
const list = ({ admin }: Pick<Bench, "admin">, preset = "", model = "") => listPrices(admin, owner, { preset, model });
const said = ({ audit }: Pick<Bench, "audit">) => audit().map(({ actor, action, targetKind, targetId }) => `${actor} ${action} ${targetKind}/${targetId}`);

test("the price table's age is told, and past 60 days it asks for an upgrade", async (t) => {
  const cases: [age: number, expected: object][] = [
    [3 * day + 3_600_000, { age_seconds: 3 * 86_400 + 3600, age_days: 3, stale: false, notice: "" }],
    [60 * day, { age_seconds: 60 * 86_400, age_days: 60, stale: false, notice: "" }],
    [60 * day + 1000, { age_seconds: 60 * 86_400 + 1, age_days: 60, stale: true, notice: "price data is 60 days old, upgrade kman" }],
    [73 * day, { age_seconds: 73 * 86_400, age_days: 73, stale: true, notice: "price data is 73 days old, upgrade kman" }],
    [-2 * day, { age_seconds: 0, age_days: 0, stale: false, notice: "" }], // a clock behind the table
  ];
  for (const [age, expected] of cases) {
    const b = await priced(t, start - age);
    assert.deepEqual(priceDataStatus(b.admin), { generated_at: start - age, ...expected });
    assert.deepEqual(list(b).status, priceDataStatus(b.admin));
  }
});

test("the table is narrowed by preset and by part of a model's id, in any case", async (t) => {
  const b = await priced(t);
  const models = (...query: [string, string?]) => list(b, ...query).models.map(({ preset, model }) => `${preset}|${model}`);
  assert.deepEqual(models(""), ["|gpt-5.4", "groq|openai/gpt-oss-120b", "together|openai/gpt-oss-120b"]);
  assert.deepEqual([models("groq"), models("global"), models("", "GPT-OSS"), models("nope")], [["groq|openai/gpt-oss-120b"], ["|gpt-5.4"], ["groq|openai/gpt-oss-120b", "together|openai/gpt-oss-120b"], []]);
  assert.deepEqual(list(b).overrides, []);
});

test("an override is set for the whole install or for one upstream, by name or id", async (t) => {
  const b = await priced(t);
  assert.deepEqual(await setPriceOverride(b.admin, ci, setting("", "new-model")), {
    upstream: "", upstream_id: "", model: "new-model", input_micro: 3_000_000n, output_micro: 9_000_000n, max_output: 2000n, hides: [], actor: "ci", updated_at: start,
  });
  for (const ref of ["acme", b.acme.id]) {
    const { upstream, upstream_id } = await set(b, ref, `m-${ref}`);
    assert.deepEqual([upstream, upstream_id], ["acme", b.acme.id]);
  }
  await assert.rejects(set(b, "nope", "m"), { code: "not_found", message: "upstream nope does not exist" });
});

test("a price that is left out is not one of zero, and none is rounded", async (t) => {
  const b = await priced(t);
  const most = 2n ** 63n - 1n;
  await set(b, "", "m", { input_micro: most, output_micro: 0n, cached_micro: 0n, audio_input_micro: 2n ** 53n + 1n });
  const [got] = list(b).overrides;
  assert.deepEqual([got.input_micro, got.output_micro, got.cached_micro, got.audio_input_micro, got.cache_write_micro, got.audio_cached_micro], [most, 0n, 0n, 2n ** 53n + 1n, undefined, undefined]);
  assert.deepEqual(b.published.at(-1)!.overrides, [
    {
      upstreamId: "", model: "m", maxOutput: 2000n, input: most, output: 0n, cached: 0n, cacheWrite: undefined, cacheWrite1h: undefined, audioInput: 2n ** 53n + 1n, audioOutput: undefined,
      audioCached: undefined,
    },
  ]);
});

test("an override that can't be enforced is refused, and nothing is published", async (t) => {
  const b = await priced(t);
  const cases: [Partial<Setting>, string][] = [
    [{ input_micro: undefined }, "the override of m needs input_micro"],
    [{ output_micro: undefined }, "the override of m needs output_micro"],
    [{ max_output: undefined }, "the override of m needs max_output"],
    [{ max_output: 0n }, "the override of m needs a max_output of at least 1"],
    [{ input_micro: -1n }, "the override of m has a negative input_micro"],
    [{ output_micro: -1n }, "the override of m has a negative output_micro"],
    [{ cache_write_1h_micro: -1n }, "the override of m has a negative cache_write_1h_micro"],
    [{ model: "" }, "an override needs a model"],
    [{ model: "gpt 5" }, 'the model id "gpt 5" holds a space or a control character'],
    [{ model: "gpt\n5" }, 'the model id "gpt\\n5" holds a space or a control character'],
    [{ model: "é".repeat(129) }, "the model id is over 256 bytes"],
  ];
  for (const [change, message] of cases) await assert.rejects(set(b, "", "m", change), { code: "invalid", message });
  assert.deepEqual([b.published, list(b).overrides], [[], []]);
});

test("a change is audited with what was there, and the prices an override has already change nothing", async (t) => {
  const b = await priced(t);
  const first = await set(b, "", "m");
  await setPriceOverride(b.admin, ci, setting("", "m", { input_micro: 4_000_000n }));
  assert.deepEqual(said(b).slice(-2), ["owner price_override.set price_override/install/m", "ci price_override.set price_override/install/m"]);
  const [one, two] = b.audit().slice(-2);
  assert.deepEqual([one.beforeJSON, two.beforeJSON], ["", one.afterJSON]);
  assert.equal(one.afterJSON, '{"model":"m","input_micro":3000000,"output_micro":9000000,"max_output":2000,"actor":"owner","updated_at":"2026-11-24T09:30:00Z"}');
  assert.match(two.afterJSON, /"input_micro":4000000/);
  const [entries, published] = [b.audit().length, b.published.length];
  assert.equal((await set(b, "", "m", { input_micro: 4_000_000n })).actor, "ci"); // who really set it
  assert.deepEqual([b.audit().length, b.published.length, first.actor], [entries, published, "owner"]);
});

test("a removed override says what it was, and is gone", async (t) => {
  const b = await priced(t);
  await set(b, "", "m");
  const it = await set(b, "acme", "m");
  assert.deepEqual(await removePriceOverride(b.admin, ci, { upstream: "acme", model: "m" }), it);
  assert.equal(said(b).at(-1), `ci price_override.delete price_override/${b.acme.id}/m`);
  assert.deepEqual([JSON.parse(b.audit().at(-1)!.beforeJSON).upstream, b.audit().at(-1)!.afterJSON], ["acme", ""]);
  assert.deepEqual(list(b).overrides.map(({ upstream }) => upstream), [""]);
  await assert.rejects(removePriceOverride(b.admin, owner, { upstream: "acme", model: "m" }), { code: "not_found", message: "price override of m does not exist" });
  await assert.rejects(removePriceOverride(b.admin, owner, { upstream: "", model: "" }), { code: "invalid", message: "an override needs a model" });
});

test("every change publishes all the overrides, none left included", async (t) => {
  const b = await priced(t);
  const last = () => b.published.at(-1)!.overrides!.map(({ upstreamId, model }) => [upstreamId, model]);
  await set(b, "", "a");
  await set(b, "acme", "b");
  assert.deepEqual(last(), [["", "a"], [b.acme.id, "b"]]);
  assert.deepEqual(b.store.do(publishedOverrides), b.published.at(-1)!.overrides); // as at the next start
  await removePriceOverride(b.admin, owner, { upstream: "", model: "a" });
  await removePriceOverride(b.admin, owner, { upstream: "acme", model: "b" });
  assert.deepEqual(last(), []);
});

test("an override says which built-in prices it hides", async (t) => {
  const b = await priced(t);
  const cases: [upstream: string, model: string, hides: string[]][] = [
    ["", "gpt-5.4", ["global"]],
    ["", "openai/gpt-oss-120b", ["groq", "together"]],
    ["", "fresh", []],
    ["g", "openai/gpt-oss-120b", ["groq"]], // its preset's
    ["g", "gpt-5.4", ["global"]], // its preset has none
    ["acme", "gpt-5.4", ["global"]],
    ["acme", "openai/gpt-oss-120b", []], // a custom upstream can't see a preset's
  ];
  for (const [upstream, model, hides] of cases) assert.deepEqual((await set(b, upstream, model)).hides, hides, `${upstream} ${model}`);
  const listed = new Map(list(b).overrides.map(({ upstream, model, hides }) => [`${upstream} ${model}`, hides]));
  assert.deepEqual(listed, new Map(list(b).overrides.map(({ upstream, model }) => [`${upstream} ${model}`, cases.find(([u, m]) => u === upstream && m === model)![2]])));
  assert.equal(listed.size, cases.length);
});

test("overrides are listed by the preset they reach and by part of a model's id", async (t) => {
  const b = await priced(t);
  for (const [upstream, model] of [["", "alpha"], ["g", "beta"], ["acme", "gamma"]]) await set(b, upstream, model);
  const models = (...query: [string, string?]) => list(b, ...query).overrides.map(({ model }) => model).sort();
  assert.deepEqual([models(""), models("", "ETA"), models("groq"), models("global")], [["alpha", "beta", "gamma"], ["beta"], ["alpha", "beta"], ["alpha", "gamma"]]);
});

test("an import sets many overrides, with an entry for each that changed and published once", async (t) => {
  const b = await priced(t);
  await set(b, "", "same");
  await set(b, "", "changed");
  const published = b.published.length;
  const result = await importPriceOverrides(b.admin, ci, { overrides: [setting("", "same"), setting("", "changed", { input_micro: 1n }), setting("acme", "new")] });
  assert.deepEqual([result.changed, result.unchanged, result.overrides.map(({ model }) => model)], [2, 1, ["same", "changed", "new"]]);
  assert.equal(b.published.length, published + 1);
  assert.deepEqual(said(b).slice(-2), ["ci price_override.set price_override/install/changed", `ci price_override.set price_override/${b.acme.id}/new`]);
});

test("an import with one that is refused sets none", async (t) => {
  const b = await priced(t);
  const good = setting("", "good");
  const cases: [Setting[], object][] = [
    [[good, setting("", "bad", { max_output: undefined })], { code: "invalid", message: "the override of bad needs max_output" }],
    [[good, setting("nope", "m")], { code: "not_found", message: "upstream nope does not exist" }],
    [[good, good], { code: "invalid", message: "the override of good is given twice" }],
    [[setting("acme", "m"), setting(b.acme.id, "m")], { code: "invalid", message: "the override of m is given twice" }],
    [[], { code: "invalid", message: "there are no overrides to set" }],
  ];
  for (const [overrides, refusal] of cases) await assert.rejects(importPriceOverrides(b.admin, owner, { overrides }), refusal);
  assert.deepEqual([list(b).overrides, b.published], [[], []]);
});
