import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { readJSON } from "../token/json.ts";
import { amount, array, boolean, describe, encode, int, int64, json, object, parseTime, read, secret, Secret, string, time, timeText, type Infer, type JSONSchema } from "./schema.ts";

const Owner = object("Owner", { name: string, since: time });
const Thing = object("Thing", {
  id: int64.doc("Its id."),
  label: string.omitempty,
  size: int.optional,
  spent: amount.omitempty,
  live: boolean,
  tags: array(string),
  owner: Owner.optional.doc("Who has it."),
  extra: json.omitempty,
  seen: time.optional,
});

const decode = (text: string): Infer<typeof Thing> => read(Thing, readJSON(text).value);
const nothing = { id: 0, label: "", spent: 0n, live: false, tags: [], extra: "" };

test("a field that is not given holds its zero value, and an optional one is missing", () => {
  assert.deepEqual(decode("{}"), nothing);
  assert.deepEqual(decode("null"), nothing);
  assert.deepEqual(decode(`{"id":null,"size":null,"tags":null,"owner":null}`), nothing);
  assert.deepEqual(decode(`{"extra":null}`), { ...nothing, extra: "null" });
  assert.deepEqual(decode(`{"size":0,"tags":["a",null],"owner":{"name":"me"}}`), { ...nothing, size: 0, tags: ["a", ""], owner: { name: "me", since: 0 } });
});

test("names match in either case, and the last of two counts", () => {
  assert.deepEqual(decode(`{"ID":1,"id":2,"Label":"x","size":3,"size":null}`), { ...nothing, id: 2, label: "x" });
});

test("what does not fit is refused, and says where", () => {
  for (const [text, message] of [
    [`{"nope":1}`, 'json: unknown field "nope"'],
    [`{"__proto__":1}`, 'json: unknown field "__proto__"'],
    [`{"owner":{"x":1}}`, 'owner: json: unknown field "x"'],
    [`[]`, "it is not an object"],
    [`{"id":"1"}`, "id: it is not a whole number"],
    [`{"id":1.0}`, "id: it is not a whole number"],
    [`{"id":9007199254740993}`, "id: it is not a whole number that kman can hold exactly"],
    [`{"spent":9223372036854775808}`, "spent: it is not a whole number"],
    [`{"live":0}`, "live: it is not true or false"],
    [`{"label":1}`, "label: it is not a string"],
    [`{"tags":"a"}`, "tags: it is not a list"],
    [`{"seen":"yesterday"}`, "seen: it is not a time in RFC 3339 form, such as 2026-11-24T09:30:00Z"],
  ]) {
    assert.throws(() => decode(text), { message }, text);
  }
});

test("a value is written in the order of its fields, without what may be left out, and reads back the same", () => {
  assert.equal(encode(Thing, decode("{}")), `{"id":0,"live":false,"tags":[]}`);
  const text = `{"id":1,"label":"\\u003ca\\u0026b\\u003e\\u2028","size":0,"spent":9223372036854775807,"live":true,"tags":["x"],"owner":{"name":"","since":"0001-01-01T00:00:00Z"},"extra":{"b":[1.50,null,true],"a":"\\u003c"},"seen":"2026-11-24T09:30:00.12Z"}`;
  assert.equal(encode(Thing, decode(text)), text);
});

test("times are read in RFC 3339 form only", () => {
  const at = Date.UTC(2026, 10, 24, 9, 30);
  assert.equal(parseTime("2026-11-24T09:30:00Z"), at);
  assert.equal(parseTime("2026-11-24T10:30:00.1239999+01:00"), at + 123);
  assert.equal(parseTime("2028-02-29T00:00:00Z"), Date.UTC(2028, 1, 29));
  for (const text of ["2026-11-24", "2026-11-24T09:30Z", "2026-11-24 09:30:00Z", "2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-11-24T24:00:00Z", "2026-11-24T09:30:00", "0"]) {
    assert.equal(parseTime(text), undefined, text);
  }
  assert.equal(timeText(at), "2026-11-24T09:30:00Z");
  assert.equal(timeText(at + 100), "2026-11-24T09:30:00.1Z");
  assert.equal(timeText(Date.UTC(2026, 10, 24, 10)), "2026-11-24T10:00:00Z");
});

test("a secret prints as a placeholder however it is printed", () => {
  const request = { secret: read(secret, { type: "string", text: "sk-real" }) };
  assert.equal(request.secret.reveal(), "sk-real");
  for (const text of [String(request.secret), inspect(request), JSON.stringify(request), inspect(new Secret("sk-real"), { showHidden: true })]) assert.doesNotMatch(text, /sk-real/);
  assert.throws(() => encode(secret, request.secret));
});

test("a type is described once, under its name", () => {
  const components: JSONSchema = {};
  assert.deepEqual(describe(array(Thing), components), { type: "array", items: { $ref: "#/components/schemas/Thing" } });
  assert.deepEqual(Object.keys(components).sort(), ["Owner", "Thing"]);
  const { properties, required } = components["Thing"] as { properties: JSONSchema; required: string[] };
  assert.deepEqual(required, ["id", "live", "tags"]);
  assert.deepEqual(properties["id"], { type: "integer", format: "int64", description: "Its id." });
  assert.deepEqual(properties["owner"], { description: "Who has it.", allOf: [{ $ref: "#/components/schemas/Owner" }] });
});
