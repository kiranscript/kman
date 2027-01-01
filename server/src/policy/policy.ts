// A key's policy: how it is written, checked and stored.
import { foldName, readJSON, type Value } from "../token/json.ts";
import { quote } from "../token/text.ts";
import { checkCountries, checkNetworks } from "./locks.ts";
import { checkPathRule, hasControl } from "./paths.ts";
import { day, formatPeriod, parsePeriod } from "./period.ts";

// The version of the policy format this kman writes. The store keeps it beside each key's policy, so that a later format
// can read an earlier one.
export const version = 1;

// What a key is held to. An empty list, a zero and an empty text hold it to nothing.
export type Policy = {
  // Path rules (checkPathRule). When there are any they are the key's allowlist in place of its upstream's, so a key can be
  // held to less than its upstream allows or, with no model allowlist, be given a route the upstream's default list leaves
  // out, such as batches.
  allowedPaths: string[];
  allowedModels: string[]; // exact model ids, or an id ending in * for a prefix
  // Where the key may be used from: networks in CIDR form, and ISO 3166-1 country codes, which need a GeoIP database. With
  // both, an address must satisfy both.
  allowedCIDRs: string[];
  allowedCountries: string[];
  rpmLimit: number; // the most requests in a minute
  // Spend caps in microdollars, counted in the period of the spend_timezone setting.
  dailyCapMicro: bigint;
  monthlyCapMicro: bigint;
  // Soft budgets warn and never refuse, with or without a cap (SPEC §7). Where a period has one, its warnings count from it
  // in place of the cap.
  dailyBudgetMicro: bigint;
  monthlyBudgetMicro: bigint;
  // The percentages of a cap or budget that warn when crossed, rising. None uses the install's soft_budget_defaults setting.
  softBudgetPercents: number[];
  // How long the key's baseline rules only record, from its first forwarded request, in the shortest of the forms 3d, 36h
  // and 1h30m. "0s" is a key with no learning period, and an empty text uses the install's learning_period setting.
  learningPeriod: string;
  rulesOff: string[]; // the detection rules turned off for this key, of keyRules
};

export type Normalized = { version: number; policy: string };

// The detection rules that watch where a key is used from (#89), by the names a policy's detect uses.
export const locationRules: readonly string[] = ["new_country", "new_asn", "new_network", "new_client"];

// The detection rules a key may turn off: the location rules, and the use of a rotated-out secret (#220). No rule that
// watches for a canary's use can be turned off.
export const keyRules: readonly string[] = [...locationRules, "retired_secret"];

// The longest a learning period may be, in a policy or as the install's setting.
export const maxLearningPeriod = 90n * day;

export const ruleEnabled = (policy: Policy, rule: string) => !policy.rulesOff.includes(rule);

// The key's own learning period in nanoseconds, or undefined when the install's applies.
export const learningPeriodOf = (policy: Policy) => (policy.learningPeriod === "" ? undefined : parsePeriod(policy.learningPeriod));

// Whether a key under this policy may send only requests kman can meter (SPEC §8, invariant 4). A cap needs the cost of
// every request it holds the key to, and a model allowlist the model of each.
export const requiresMetering = (policy: Policy) => policy.dailyCapMicro > 0n || policy.monthlyCapMicro > 0n || policy.allowedModels.length > 0;

// Reads a stored policy and checks it. An empty text is the empty policy.
export const parsePolicy = (stored: string) => read(stored === "" ? "{}" : stored);

// Checks a policy as JSON, and returns its version and the form to store. Only a JSON object is a policy.
export const normalize = (written: string): Normalized => ({ version, policy: write(read(written)) });

// Reads a policy, and throws for one that can't be kept. A field kman doesn't know is refused, since a mistyped limit that
// silently limits nothing is worse than an error.
function read(text: string): Policy {
  if (!/^[ \t\r\n]*\{/.test(text)) throw new Error("a policy is a JSON object");
  const { value, end } = within("the policy", () => readJSON(text));
  const wire = within("the policy", () => new Wire(value as ObjectValue));
  if (/[^ \t\r\n]/.test(text.slice(end))) throw new Error("the policy holds more than one JSON value");
  return within("the policy", () => {
    const policy: Policy = {
      allowedPaths: wire.lists.get("allowed_paths") ?? [],
      allowedModels: wire.lists.get("allowed_models") ?? [],
      learningPeriod: learningPeriod(wire.learningPeriod),
      rulesOff: rulesOff(wire.detect),
      allowedCIDRs: checkNetworks(wire.lists.get("allowed_cidrs") ?? []),
      allowedCountries: checkCountries(wire.lists.get("allowed_countries") ?? []),
      dailyCapMicro: wire.amount("daily_cap_micro"),
      monthlyCapMicro: wire.amount("monthly_cap_micro"),
      dailyBudgetMicro: wire.amount("daily_budget_micro"),
      monthlyBudgetMicro: wire.amount("monthly_budget_micro"),
      rpmLimit: Number(wire.rpmLimit),
      softBudgetPercents: (wire.percents ?? []).map(Number),
    };
    if (policy.dailyCapMicro > 0n && policy.monthlyCapMicro > 0n && policy.monthlyCapMicro < policy.dailyCapMicro) throw new Error("monthly_cap_micro is below daily_cap_micro, and a month holds a day");
    check(policy, wire.percents !== undefined);
    return policy;
  });
}

function within<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (err) {
    throw new Error(`${what}: ${(err as Error).message}`);
  }
}

type ObjectValue = Extract<Value, { type: "object" }>;

const lists = ["allowed_paths", "allowed_models", "allowed_cidrs", "allowed_countries"];
const amounts = ["daily_cap_micro", "monthly_cap_micro", "daily_budget_micro", "monthly_budget_micro"];

// A policy's fields as they were written, read as Go reads them into a struct: names in any case, and of a name that is
// there twice the last, but detect is added to. A null is as good as nothing, except where it is one of a list or learning_period.
class Wire {
  readonly lists = new Map<string, string[] | undefined>();
  readonly #amounts = new Map<string, bigint | undefined>();
  rpmLimit = 0n;
  percents: bigint[] | undefined;
  learningPeriod: Value | undefined;
  detect = new Map<string, boolean | undefined>();

  constructor({ members }: ObjectValue) {
    for (const [written, value] of members) {
      const name = foldName(written);
      if (lists.includes(name)) this.lists.set(name, itemsOf(name, value)?.map((item) => textOf(name, item)));
      else if (amounts.includes(name)) this.#amounts.set(name, value.type === "null" ? undefined : wholeOf(name, value));
      else if (name === "rpm_limit") {
        if (value.type !== "null") this.rpmLimit = wholeOf(name, value);
      } else if (name === "soft_budget_percents") this.percents = itemsOf(name, value)?.map((item) => (item.type === "null" ? 0n : wholeOf(name, item)));
      else if (name === "learning_period") this.learningPeriod = value;
      else if (name === "detect") this.#addRules(value);
      else throw new Error(`unknown field ${quote(written)}`);
    }
  }

  #addRules(value: Value): void {
    if (value.type === "null") this.detect = new Map();
    else if (value.type !== "object") throw new Error("detect is not an object");
    else {
      for (const [rule, on] of value.members) {
        if (on.type !== "boolean" && on.type !== "null") throw new Error(`detect ${quote(rule)} is true or false`);
        this.detect.set(rule, on.type === "null" ? undefined : on.value);
      }
    }
  }

  // An amount of money, 0 when there is none. One that isn't above zero would be read as none, or as a key that can spend
  // nothing, and nobody who types it means either.
  amount(name: string): bigint {
    const micro = this.#amounts.get(name);
    if (micro !== undefined && micro <= 0n) throw new Error(`${name} must be above 0 microdollars; leave it out for no cap`);
    return micro ?? 0n;
  }
}

function itemsOf(name: string, value: Value): Value[] | undefined {
  if (value.type === "null") return undefined;
  if (value.type !== "array") throw new Error(`${name} is not a list`);
  return value.items;
}

function textOf(name: string, value: Value): string {
  if (value.type === "null") return "";
  if (value.type !== "string") throw new Error(`${name} is a list of texts`);
  return value.text;
}

// A whole number that 64 bits hold.
function wholeOf(name: string, value: Value): bigint {
  if (value.type === "number" && /^-?[0-9]{1,19}$/.test(value.text)) {
    const n = BigInt(value.text);
    if (BigInt.asIntN(64, n) === n) return n;
  }
  throw new Error(`${name} is not a whole number`);
}

function learningPeriod(value: Value | undefined): string {
  if (value === undefined) return "";
  if (value.type !== "string" && value.type !== "null") throw new Error('learning_period is a text such as "3d", "36h" or "0s"');
  return within("learning_period", () => {
    const period = parsePeriod(value.type === "null" ? "" : value.text);
    if (period < 0n || period > maxLearningPeriod) throw new Error("use 0s to 90d, such as 3d or 36h");
    return formatPeriod(period);
  });
}

// A rule that is on is the default and isn't kept, but it must exist. The canary rule is always on, so to say so is true.
function rulesOff(detect: Map<string, boolean | undefined>): string[] {
  for (const [rule, on] of detect) {
    if (on === undefined) throw new Error(`detect ${quote(rule)} is true or false`);
    if (rule === "canary" ? on : keyRules.includes(rule)) continue;
    // What is wrong with a rule turned off is said after what else is wrong.
    if (on) throw new Error(noRule(rule));
  }
  return Array.from(detect).filter(([, on]) => on === false).map(([rule]) => rule).sort((a, b) => (a < b ? -1 : 1));
}

const noRule = (rule: string) => `detect: no rule ${quote(rule)}; the rules a key can turn off are ${keyRules.join(", ")}`;

const maxPaths = 64;
const maxModels = 256;
const maxModelLength = 128;
const maxRPM = 1_000_000;
// As many as the soft_budget_defaults setting takes, and as large.
const maxPercents = 10;
const maxPercent = 1000;

// Throws for the first thing wrong with a policy.
function check(policy: Policy, hasPercents: boolean): void {
  if (policy.allowedPaths.length > maxPaths) throw new Error(`allowed_paths: at most ${maxPaths} rules`);
  each("allowed_paths", policy.allowedPaths, (rule) => within(`allowed_paths rule ${quote(rule)}`, () => checkPathRule(rule)));
  if (policy.allowedModels.length > maxModels) throw new Error(`allowed_models: at most ${maxModels} models`);
  each("allowed_models", policy.allowedModels, (model) => within(`allowed_models ${quote(model)}`, () => checkModel(model)));
  if (policy.rpmLimit < 0 || policy.rpmLimit > maxRPM) throw new Error(`rpm_limit: use 1 to ${maxRPM}, or 0 for no limit`);
  for (const rule of policy.rulesOff) {
    if (rule === "canary") throw new Error("detect: the canary rule cannot be turned off");
    if (!keyRules.includes(rule)) throw new Error(noRule(rule));
  }
  if (hasPercents) checkPercents(policy.softBudgetPercents);
  checkBudget("daily", policy.dailyBudgetMicro, policy.dailyCapMicro);
  checkBudget("monthly", policy.monthlyBudgetMicro, policy.monthlyCapMicro);
  if (policy.dailyBudgetMicro > 0n && policy.monthlyBudgetMicro > 0n && policy.monthlyBudgetMicro < policy.dailyBudgetMicro) {
    throw new Error("monthly_budget_micro is below daily_budget_micro, and a month holds a day");
  }
}

function each(field: string, items: string[], checkItem: (item: string) => void): void {
  const seen = new Set<string>();
  for (const item of items) {
    checkItem(item);
    if (seen.has(item)) throw new Error(`${field}: ${quote(item)} is listed twice`);
    seen.add(item);
  }
}

function checkModel(model: string): void {
  if (model === "") throw new Error("a model id is not empty");
  if (model === "*") throw new Error("to allow every model, leave the allowlist out");
  if (Buffer.byteLength(model) > maxModelLength) throw new Error(`at most ${maxModelLength} bytes`);
  if (model.slice(0, -1).includes("*")) throw new Error("* may only end an id, as a prefix");
  if (model.includes(" ") || hasControl(model)) throw new Error("no spaces or control characters");
}

function checkPercents(percents: number[]): void {
  if (percents.length === 0 || percents.length > maxPercents) throw new Error(`soft_budget_percents: list 1 to ${maxPercents} percentages, or leave it out to use the install's`);
  for (const [i, percent] of percents.entries()) {
    if (percent <= (i === 0 ? 0 : percents[i - 1]) || percent > maxPercent) throw new Error(`soft_budget_percents: use rising percentages from 1 to ${maxPercent}`);
  }
}

function checkBudget(period: string, budget: bigint, cap: bigint): void {
  if (budget > 0n && cap > 0n && budget > cap) throw new Error(`${period}_budget_micro is above ${period}_cap_micro: a soft budget warns before the cap refuses, not after`);
}

// Writes a policy as Go's encoder does: its fields in this order, the empty ones left out, and what HTML could trip over
// escaped. The store compares policies as texts, and an install's were written by Go.
function write(policy: Policy): string {
  const fields: [string, string][] = [
    ["allowed_paths", list(policy.allowedPaths)],
    ["allowed_models", list(policy.allowedModels)],
    ["allowed_cidrs", list(policy.allowedCIDRs)],
    ["allowed_countries", list(policy.allowedCountries)],
    ["rpm_limit", amount(policy.rpmLimit)],
    ["daily_cap_micro", amount(policy.dailyCapMicro)],
    ["monthly_cap_micro", amount(policy.monthlyCapMicro)],
    ["daily_budget_micro", amount(policy.dailyBudgetMicro)],
    ["monthly_budget_micro", amount(policy.monthlyBudgetMicro)],
    ["soft_budget_percents", list(policy.softBudgetPercents)],
    ["learning_period", policy.learningPeriod === "" ? "" : JSON.stringify(policy.learningPeriod)],
    ["detect", policy.rulesOff.length === 0 ? "" : JSON.stringify(Object.fromEntries(policy.rulesOff.map((rule) => [rule, false])))],
  ];
  const json = fields.filter(([, value]) => value !== "").map(([name, value]) => `"${name}":${value}`);
  return `{${json.join(",")}}`.replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const list = (items: unknown[]) => (items.length === 0 ? "" : JSON.stringify(items));
const amount = (n: number | bigint) => (Number(n) === 0 ? "" : String(n));
