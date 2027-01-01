import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, refusal, type Refusal, type Text } from "../../testing/golden.ts";
import { decodeUTF8 } from "../token/json.ts";
import { parseAddress } from "../token/address.ts";
import { compile, evaluate, evaluateOrigin, type Compiled } from "./evaluate.ts";
import { modelOf } from "./model.ts";
import { checkPathRule, Paths } from "./paths.ts";
import { formatPeriod, parsePeriod } from "./period.ts";
import { keyRules, learningPeriodOf, locationRules, normalize, parsePolicy, requiresMetering, ruleEnabled } from "./policy.ts";

const recorded = golden<{
  normalize: { policy: Text; want: Refusal | { version: number; normalized: Text; requires_metering: boolean; learning_period_ns: string | null; rules_off: string[] } }[];
  compile: {
    version: number;
    policy: Text;
    refused: Refusal | null;
    want: { rpm_limit: number; daily_cap_micro: string; monthly_cap_micro: string; requires_metering: boolean; needs_model: boolean; address_locked: boolean; country_locked: boolean };
  }[];
  periods: { text: Text; want: Refusal | { ns: string; format: string } }[];
  path_rules: { rule: Text; want: Refusal | null }[];
  decisions: { name: string; policy_version: number; policy: Text; upstream_paths: string[] | null; method: string; path: Text; model: Text | null; want: string }[];
  origins: { name: string; policy_version: number; policy: Text; address: string; country: string; want: string }[];
  model_of: { name: string; body: Text; want: Text | null }[];
}>("policy");

const text = (t: Text) => decodeUTF8(bytes(t));

// Bad JSON is refused in this parser's own words, after the same start.
function assertRefused(run: () => unknown, want: Refusal, what: string): void {
  const got = refusal(run);
  if (!want.go_json_error) return assert.equal(got, want.error, what);
  assert.ok(got?.startsWith("the policy: "), `${what}: ${got}`);
}

test("policies are taken, refused and written as Go recorded", () => {
  assert.ok(recorded.normalize.length > 0);
  for (const { policy, want } of recorded.normalize) {
    const written = text(policy);
    if ("error" in want) {
      assertRefused(() => normalize(written), want, written);
      continue;
    }
    const got = normalize(written);
    const read = parsePolicy(got.policy);
    assert.deepEqual([got.version, got.policy], [want.version, text(want.normalized)], written);
    assert.deepEqual([requiresMetering(read), learningPeriodOf(read)?.toString() ?? null, keyRules.filter((rule) => !ruleEnabled(read, rule))], [want.requires_metering, want.learning_period_ns, want.rules_off], written);
    assert.deepEqual(normalize(got.policy), got, `${written}: written again`);
  }
});

test("stored policies are compiled as Go recorded", () => {
  assert.ok(recorded.compile.length > 0);
  for (const { version, policy, refused, want } of recorded.compile) {
    const c = compile(version, text(policy));
    const what = `version ${version}, ${text(policy)}`;
    if (refused) assertRefused(() => { throw c.error!; }, refused, what);
    else assert.equal(c.error, undefined, what);
    const got = {
      rpm_limit: c.rpm,
      daily_cap_micro: String(c.dailyCapMicro),
      monthly_cap_micro: String(c.monthlyCapMicro),
      requires_metering: c.requiresMetering,
      needs_model: c.needsModel,
      address_locked: c.addressLocked,
      country_locked: c.countryLocked,
    };
    assert.deepEqual(got, want, what);
  }
});

test("periods are read and written as Go recorded", () => {
  assert.ok(recorded.periods.length > 0);
  for (const { text: t, want } of recorded.periods) {
    if ("error" in want) assertRefused(() => parsePeriod(text(t)), want, text(t));
    else assert.deepEqual([String(parsePeriod(text(t))), formatPeriod(parsePeriod(text(t)))], [want.ns, want.format], text(t));
  }
});

test("path rules are taken or refused as Go recorded", () => {
  assert.ok(recorded.path_rules.length > 0);
  for (const { rule, want } of recorded.path_rules) assert.equal(refusal(() => checkPathRule(text(rule))), want?.error, text(rule));
});

test("requests are allowed or refused as Go recorded", () => {
  assert.ok(recorded.decisions.length > 0);
  for (const { name, policy_version, policy, upstream_paths, method, path, model, want } of recorded.decisions) {
    const facts = { method, path: bytes(path).toString("latin1"), model: model === null ? undefined : text(model), upstream: upstream_paths ? new Paths(upstream_paths) : undefined };
    assert.equal(evaluate(facts, compile(policy_version, text(policy))), want, name);
  }
});

test("addresses are allowed or refused as Go recorded", () => {
  assert.ok(recorded.origins.length > 0);
  for (const { name, policy_version, policy, address, country, want } of recorded.origins) {
    assert.equal(evaluateOrigin({ address: address === "" ? undefined : parseAddress(address)!, country }, compile(policy_version, text(policy))), want, name);
  }
});

test("the model of a request is the one Go recorded", () => {
  assert.ok(recorded.model_of.length > 0);
  for (const { name, body, want } of recorded.model_of) assert.equal(modelOf(bytes(body)), want === null ? undefined : bytes(want).toString(), name);
});

const locked = (policy: object): Compiled => compile(1, normalize(JSON.stringify(policy)).policy);

test("the path is judged before the model, and a policy judges alike each time", () => {
  const policy = locked({ allowed_models: ["gpt-4o"] });
  const upstream = new Paths(["POST /v1/x"]);
  for (let i = 0; i < 3; i++) {
    assert.equal(evaluate({ method: "GET", path: "/nope", model: "other", upstream }, policy), "path_not_allowed");
    assert.equal(evaluate({ method: "POST", path: "/v1/x", model: "gpt-4o", upstream }, policy), "allow");
  }
});

test("a key with a cap and paths of its own stays inside its upstream's", () => {
  const facts = { method: "POST", path: "/v1/batches", model: undefined, upstream: new Paths(["POST /v1/chat/completions"]) };
  const allowed_paths = ["POST /v1/batches"];
  for (const cap of [{ daily_cap_micro: 1 }, { monthly_cap_micro: 1 }]) assert.equal(evaluate(facts, locked({ allowed_paths, ...cap })), "path_not_allowed");
  assert.equal(evaluate(facts, locked({ allowed_paths, daily_budget_micro: 1 })), "allow", "a soft budget refuses nothing");
});

test("a path that isn't ASCII is matched by its bytes", () => {
  const paths = new Paths(["GET /v1/é"]);
  for (const path of ["/v1/%C3%A9", "/v1/%c3%a9", Buffer.from("/v1/é").toString("latin1")]) assert.equal(paths.match("GET", path), true, path);
  assert.equal(paths.match("GET", "/v1/%E9"), false);
});

test("a rule is on unless a key turns it off, and a policy that says nothing keeps every one on", () => {
  const policy = parsePolicy('{"detect":{"new_country":false,"new_asn":true}}');
  assert.deepEqual(keyRules.filter((rule) => !ruleEnabled(policy, rule)), ["new_country"]);
  assert.ok(locationRules.every((rule) => ruleEnabled(parsePolicy(""), rule)));
});

test("a list of rules with a bad one is refused, by its name", () => {
  assert.throws(() => new Paths(["GET /ok", "post /v1"]), { message: 'path rule "post /v1": use the form "METHOD /path", with the method in capitals or *' });
});

// Each shape here takes minutes where time grows with the square of a length, or doubles with a rule's wildcards.
test("hostile rules and long requests are judged in bounded time", { timeout: 10_000 }, () => {
  const n = 1 << 20;
  const segments = "/a".repeat(n);
  const rules = Array.from({ length: 64 }, (_, i) => `POST ${"/*".repeat(200 + i)}/b`);
  const policy = locked({ allowed_paths: rules, allowed_models: Array.from({ length: 256 }, (_, i) => `${"a".repeat(100)}${i}*`) });
  const paths = new Paths(["* /**", ...rules]);
  for (const path of [segments, `${segments}/b`, `/${"%61".repeat(n)}`, `/${"%".repeat(n)}`, `/${"%2".repeat(n)}`, "/".repeat(n), `${"/%2e%2".repeat(n / 8)}`, "/*".repeat(n)]) {
    evaluate({ method: "POST", path, model: "a".repeat(n), upstream: paths }, policy);
    for (const rule of rules) new Paths([rule]).match("POST", path.slice(0, 1 << 14));
  }
  for (const rule of [`GET ${segments}`, `GET ${"/*".repeat(n)}*`, `${"A".repeat(n)} `, `GET /${"*".repeat(n)}`]) refusal(() => checkPathRule(rule));
  for (const period of ["1".repeat(n), "1h".repeat(n), ".".repeat(n), `${"0".repeat(n)}h`, `0.${"1".repeat(n)}h`]) refusal(() => parsePeriod(period));
  for (const [start, repeated, end] of [
    ['{"model":"', "a", '"}'],
    ['{"model":"', "\\n", '"}'],
    ['{"model":"m","input":"', "line\\n", '"}'],
    ['{"model":"m","input":"\\x', "a", '"}'], // no good JSON, so it is read a byte at a time
    ['{"model":"m",', '"a":"b",', '"c":1}'],
    ['{"model":"m","a":[', '{"b":[1,"\\""]},', "1]}"],
    ['{"model":"m","a":', "[", ""],
    ["{", '"a', ""],
    ["{", " ", ""],
  ]) modelOf(Buffer.from(start + repeated.repeat(n) + end));
});

test("no broken body gives a model or an error but undefined", () => {
  const body = Buffer.from('{"a":[1,{"model":"x\\""},true],"model":"y\\u0041"}');
  assert.equal(modelOf(body), "yA");
  for (let end = 0; end < body.length; end++) assert.equal(modelOf(body.subarray(0, end)), undefined, `cut at ${end}`);
  for (let i = 0; i < body.length; i++) {
    for (const byte of [0, 0x22, 0x5c, 0x7b, 0x7d, 0x5d, 0x2c, 0xff]) {
      const broken = Buffer.from(body);
      broken[i] = byte;
      modelOf(broken);
    }
  }
});

test("a control character in a long string is found, as in a short one", () => {
  for (const length of [10, 1000]) {
    const body = (byte: number) => Buffer.concat([Buffer.from(`{"model":"m","a":"${"x".repeat(length)}`), Buffer.from([byte]), Buffer.from('"}')]);
    assert.deepEqual([0x00, 0x1f, 0x20, 0x7f, 0xff].map((byte) => modelOf(body(byte))), [undefined, undefined, "m", "m", "m"], `${length} long`);
  }
});
