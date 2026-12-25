import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeUTF8, foldName, readJSON, skipSpace, Strings, unquote, type Value } from "./json.ts";

function plain(v: Value): unknown {
  switch (v.type) {
    case "object":
      return { members: v.members.map(([name, value]) => [name, plain(value)]) };
    case "array":
      return v.items.map(plain);
    case "string":
      return v.text;
    case "number":
      return Number(v.text);
    case "boolean":
      return v.value;
    case "null":
      return null;
  }
}
const read = (text: string) => {
  const { value, end } = readJSON(text);
  return [plain(value), text.slice(end)];
};

test("every kind of value is read, and what follows is left", () => {
  assert.deepEqual(read(' {"a" : [1, -2.5e3,\t{}, [] ], "b":{"c":null},"a":"x\\n\\u00e9"} rest'), [{ members: [["a", [1, -2500, { members: [] }, []]], ["b", { members: [["c", null]] }], ["a", "x\né"]] }, " rest"]);
  assert.deepEqual(read("true}"), [true, "}"]);
  assert.deepEqual(readJSON("[9007199254740993, 1.10]").value, { type: "array", items: [{ type: "number", text: "9007199254740993" }, { type: "number", text: "1.10" }] });
});

test("what is not JSON is refused, as JSON.parse refuses it", () => {
  for (const text of ["", " ", "{", "[", '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', "[1,]", "[,1]", "{,}", "{a:1}", "{'a':1}", '"', '"a', '"\\', '"\\"', '"\\x"', '"\n"', "05x", "[05]", "[+1]", "[.5]", "[1.]", "[1e]", "-", "nul", "[truex]", "[1 2]", "{]", "[}", '{"a" 1}', "\ufeff{}", "[\u00a01]"]) {
    assert.throws(() => JSON.parse(text), text);
    const whole = () => assert.equal(readJSON(text).end, text.length);
    assert.throws(whole, text);
  }
});

test("text nested deep is read or refused, and never overflows", () => {
  const nested = (n: number) => "[".repeat(n) + "]".repeat(n);
  assert.equal(readJSON(nested(10_000)).end, 20_000);
  assert.throws(() => readJSON(nested(10_001)), /too deep/);
  assert.throws(() => readJSON("[".repeat(1 << 20)), /too deep/);
});

test("bytes that are not UTF-8 are replaced one by one, as in Go, or kept apart", () => {
  const cases: [string, string, string][] = [
    ["6d ff 78", "m\ufffdx", "m\udcffx"],
    ["e2 82 41", "\ufffd\ufffdA", "\udce2\udc82A"], // the start of a character
    ["ed a0 80", "\ufffd\ufffd\ufffd", "\udced\udca0\udc80"], // half of a surrogate pair
    ["c0 80 f5 f0 80 80 80", "\ufffd".repeat(7), "\udcc0\udc80\udcf5\udcf0\udc80\udc80\udc80"], // too long, too large
    ["f4 90 80 80", "\ufffd".repeat(4), "\udcf4\udc90\udc80\udc80"],
    ["ef bf bd c3 a9 e2 82 ac f0 9f 98 80 ff", "\ufffdé€😀\ufffd", "\ufffdé€😀\udcff"],
    ["ef bf bd", "\ufffd", "\ufffd"],
    ["ff f0 9f 98", "\ufffd".repeat(4), "\udcff\udcf0\udc9f\udc98"], // cut short
  ];
  for (const [hex, replaced, kept] of cases) {
    const b = Buffer.from(hex.replaceAll(" ", ""), "hex");
    assert.deepEqual([decodeUTF8(b), decodeUTF8(b, "keep")], [replaced, kept], hex);
  }
});

test("strings and names are read as Go reads them", () => {
  assert.deepEqual(['"\\ud800x"', '"\\ud83d\\ude00"', '"\\/"', '"\\x"', '"\t"', '"'].map(unquote), ["\ufffdx", "😀", "/", undefined, undefined, undefined]);
  assert.deepEqual(["RPM_Limit", "mode\u017f", "\u212aey"].map(foldName), ["rpm_limit", "modes", "key"]);
});

test("the end of a string is found, past its escapes", () => {
  const ends = (text: string) => {
    const b = Buffer.from(text);
    return new Strings(b).end(b.indexOf('"'));
  };
  assert.deepEqual(['"a"', ' "a\\"b" "', '"\\\\"', '"\\', '"a', '"a\\"', '""'].map(ends), [2, 6, 3, -1, -1, -1, 1]);
  assert.equal(skipSpace(Buffer.from(" \t\r\nx"), 0), 4);
});

test("a long string full of escapes takes time in proportion to its length", { timeout: 5000 }, () => {
  const b = Buffer.from(`"${"line\\n".repeat(2 << 20)}"`);
  assert.equal(new Strings(b).end(0), b.length - 1);
});
