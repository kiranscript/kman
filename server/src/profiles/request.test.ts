import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, type Text } from "../../testing/golden.ts";
import { gotAsked, recordedAsked, type RecordedAsked } from "../../testing/usage.ts";
import { profileOf, type Headers } from "./profile.ts";

const recorded = golden<{
  requests: { name: string; profile: string; body: Text; want: RecordedAsked }[];
  free_routes: { profile: string; path: string; want: boolean }[];
  prepared: { name: string; profile: string; path: string; inject_usage: boolean; body: Text; want: Text; accept_encoding: string }[];
}>("usage");

const chat = "/v1/chat/completions";
const prepared = (body: string) => profileOf("openai").prepare({}, chat, Buffer.from(body), true).toString();

test("requests are read as Go recorded", () => {
  assert.ok(recorded.requests.length > 0);
  for (const { name, profile, body, want } of recorded.requests) assert.deepEqual(gotAsked(profileOf(profile).ask(bytes(body))), recordedAsked(want), `${profile}, ${name}`);
});

test("routes are free as Go recorded, and only generic isn't metered", () => {
  assert.ok(recorded.free_routes.length > 0);
  for (const { profile, path, want } of recorded.free_routes) assert.equal(profileOf(profile).free(path), want, `${profile} ${path}`);
  assert.deepEqual(["openai", "anthropic", "generic", "other"].map((name) => profileOf(name).meters), [true, true, false, false]);
});

test("requests are sent on as Go recorded", () => {
  assert.ok(recorded.prepared.length > 0);
  for (const { name, profile, path, inject_usage, body, want, accept_encoding } of recorded.prepared) {
    const headers: Headers = { "accept-encoding": "gzip, br" };
    const given = bytes(body);
    const sent = profileOf(profile).prepare(headers, path, given, inject_usage);
    assert.equal(sent.toString("latin1"), bytes(want).toString("latin1"), `${profile}, ${name}`);
    assert.equal(headers["accept-encoding"], accept_encoding, `${profile}, ${name}`);
    assert.ok(given.equals(bytes(body)), "the body given was changed");
    if (given.equals(bytes(want))) assert.equal(sent, given, "a body left alone was copied");
  }
});

test("a rewritten body keeps its bytes, and names come in the order of their bytes", () => {
  const raw = Buffer.concat([Buffer.from('{ "stream": true,"stream_options":{ "x" : "a b"} ,"b\\u2028":"\\" \\\\", "\u{1f600}":1,"\uffee":[1, 2 ],"bad":"'), Buffer.from([0xff, 0x20]), Buffer.from('" }')]);
  const want = Buffer.concat([Buffer.from('{"bad":"'), Buffer.from([0xff, 0x20]), Buffer.from('","b\\u2028":"\\" \\\\","stream":true,"stream_options":{"include_usage":true,"x":"a b"},"\uffee":[1,2],"\u{1f600}":1}')]);
  assert.equal(profileOf("openai").prepare({}, chat, raw, true).toString("latin1"), want.toString("latin1"));
});

test("names an object has of its own are fields like any other", () => {
  assert.equal(prepared('{"__proto__":{"stream":false},"stream":true,"stream_options":{"__proto__":1}}'), '{"__proto__":{"stream":false},"stream":true,"stream_options":{"__proto__":1,"include_usage":true}}');
  assert.deepEqual(profileOf("openai").ask(Buffer.from('{"constructor":1,"model":"m"}')), { model: "m", metered: true, maxTokens: 0, serviceTier: "" });
});

test("a limit is read as Go reads a number", () => {
  const limits: Record<string, number> = {
    "0x1p4": 16, "0X1.8P1": 3, "0x.8p0": 1, "0x1p-2000": 0, "0x1p53": 2 ** 53, "0x1p54": 0, "-0x1p4": 0, "0x10": 0, "0xp1": 0, "0x1p": 0, "0x_1p4": 16, "0x1_0p0": 16, "0x1__0p0": 0,
    "1_0": 10, "_1": 0, "1_": 0, "1__0": 0, "1_.5": 0, "1._5": 0, "1.5_5": 2, "0x1_p4": 0, "0x1p_4": 0, "0x1p1_0": 1024, "0x_p1": 0, "0_x1p1": 0, "0_1": 1, "1e1_0": 10_000_000_000, "1e_1": 0, "1.": 1, ".": 0, "+.5": 1, "1e": 0, "1E+2": 100, "0b1": 0, "0o7": 0, inf: 0, NaN: 0, "9007199254740993": 2 ** 53, "1 ": 1, "true": 0, "--1": 0,
  };
  for (const [limit, want] of Object.entries(limits)) assert.equal(profileOf("openai").ask(Buffer.from(`{"max_tokens":${limit}}`)).maxTokens, want, limit);
});

// Each shape here takes minutes when the body is searched again from every place in it.
test("a large request takes time in proportion to its length", { timeout: 10_000 }, () => {
  const times = 4 << 20;
  for (const body of [
    `{"model":"m","input":"${"line\\n".repeat(times)}","stream":true}`,
    `{"model":"m",${'"a":"b",'.repeat(times)}"stream":true}`,
    `{"model":"m","max_tokens":${"1".repeat(times)}x,"stream":true}`,
    `{"model":"m","max_tokens":${"1_".repeat(times)},"stream":true}`,
    `{"model":"m","max_tokens":0x${"1".repeat(times)},"stream":true}`,
    `{"model":"m","input":${"[".repeat(times)}`,
    `{"model":"m","stream":true,"stream_options":{},"input":[${"1 ,".repeat(times / 4)}1]}`,
  ]) {
    assert.equal(profileOf("openai").ask(Buffer.from(body)).model, "m");
    prepared(body);
  }
});
