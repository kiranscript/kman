import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, type Text } from "../../testing/golden.ts";
import { gotUsage, nodeHeaders, recordedUsage, type RecordedUsage } from "../../testing/usage.ts";
import { profileOf, type Usage } from "./profile.ts";

const recorded = golden<{ responses: { name: string; profile: string; headers: Record<string, string[]>; chunks: Text[]; want: RecordedUsage | null }[] }>("usage");

const json = { "content-type": "application/json" };
const events = { "content-type": "text/event-stream; charset=utf-8" };

function read(profile: string, headers: Record<string, string | string[]>, chunks: Iterable<Buffer>): Usage | undefined {
  const reader = profileOf(profile).usageReader(headers);
  for (const chunk of chunks) {
    reader?.feed(chunk);
    if (chunk.length < 64) chunk.fill(0x22); // nothing of a chunk may be needed once it has been read
  }
  return reader?.usage();
}

function* pieces(body: Buffer, size: number): Generator<Buffer> {
  for (let i = 0; i < body.length; i += size) yield Buffer.from(body.subarray(i, i + size));
}

test("every response is read as Go recorded, however it is cut", () => {
  assert.ok(recorded.responses.length > 0);
  for (const { name, profile, headers, chunks, want } of recorded.responses) {
    const body = Buffer.concat(chunks.map(bytes));
    const cuts: [string, Iterable<Buffer>][] = [["as it came", chunks.map(bytes)], ["whole", [Buffer.from(body)]], ...[1, 2, 3, 7, 16, 61].map((n): [string, Iterable<Buffer>] => [`${n} bytes at a time`, pieces(body, n)])];
    for (const [cut, parts] of cuts) {
      const usage = read(profile, nodeHeaders(headers), parts);
      assert.deepEqual(usage && gotUsage(usage), want === null ? undefined : recordedUsage(want), `${profile}, ${name}, ${cut}`);
    }
  }
});

test("a header given twice counts as its first, as in Go", () => {
  assert.ok(profileOf("openai").usageReader({ "content-type": ["application/json", "text/html"], "content-encoding": ["identity", "gzip"] }));
  assert.equal(profileOf("openai").usageReader({ "content-type": ["text/html", "application/json"] }), undefined);
});

test("usage is there as soon as it is reported", () => {
  const reader = profileOf("anthropic").usageReader(events)!;
  reader.feed(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}'));
  assert.deepEqual([reader.usage().inputTokens, reader.usage().outputTokens], [25, 1]);
  reader.feed(Buffer.from('}\n\ndata: {"usage":{"output_tokens":42'));
  assert.equal(reader.usage().outputTokens, 1, "half an event's usage is no usage");
  reader.feed(Buffer.from("}}\n\n"));
  assert.deepEqual([reader.usage().inputTokens, reader.usage().outputTokens], [25, 42]);
});

test("a wanted field is held up to 64 KiB, and one byte more is given up on", () => {
  const usage = (length: number) => `{"prompt_tokens":1,"pad":"${"x".repeat(length - 28)}"}`;
  assert.equal(usage(1000).length, 1000);
  for (const size of [1 << 20, 1000]) {
    for (const [length, seen] of [[64 << 10, true], [(64 << 10) + 1, false]] as const) {
      const got = read("openai", json, pieces(Buffer.from(`{"usage":${usage(length)},"model":"m"}`), size))!;
      assert.deepEqual([got.seen, got.model], [seen, "m"], `${length} bytes in chunks of ${size}`);
    }
  }
});

test("a long response is skipped, not held", () => {
  const huge = Buffer.alloc(1 << 20, "x");
  const reader = profileOf("openai").usageReader(json)!;
  reader.feed(Buffer.from('{"data":"'));
  const before = process.memoryUsage();
  for (let i = 0; i < 256; i++) reader.feed(huge);
  const after = process.memoryUsage();
  reader.feed(Buffer.from('","model":"m","usage":{"prompt_tokens":1}}'));
  assert.equal(reader.usage().inputTokens, 1);
  assert.ok(after.arrayBuffers - before.arrayBuffers < 4 << 20 && after.heapUsed - before.heapUsed < 8 << 20, "256 MiB went through, and some of it stayed");
});

// Each shape here takes minutes when a chunk is searched again from every place in it.
test("a hostile response takes time in proportion to its length", { timeout: 10_000 }, () => {
  for (const [headers, start, repeated] of [
    [json, "{", '"a":"b",'],
    [json, '{"a":"', "\\n"],
    [json, '{"usage":{"a":"', "\\n"],
    [events, 'data: {"a":"\n', "data:\n"],
    [events, "data: {", '"a":0,'],
    [events, "", "data:{}\n\n"],
    [json, "", "{}"],
    [json, '{"a":', "["],
  ] as const) {
    const reader = profileOf("openai").usageReader(headers)!;
    reader.feed(Buffer.from(start));
    reader.feed(Buffer.from(repeated.repeat((8 << 20) / repeated.length)));
    reader.usage();
  }
});

test("the answer does not depend on where broken text is cut", () => {
  const parts = ['{"model":"m",', '"usage":{"prompt_tokens":5', ',"cost":1e-7}', "}", "\\", '"', "\n\n", "\r", "data:", "data: ", "[", "]", ",", ' "output":[{"type":"web_search_call"}', "é", "\xff", "7"];
  let seed = 1;
  const next = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
  for (let i = 0; i < 3000; i++) {
    const body = Buffer.from(Array.from({ length: next(12) }, () => parts[next(parts.length)]).join(""), i % 2 === 0 ? "utf8" : "latin1");
    for (const headers of [json, events]) {
      const profile = i % 3 === 0 ? "anthropic" : "openai";
      const whole = read(profile, headers, [Buffer.from(body)])!;
      const at = next(body.length + 1);
      assert.deepEqual(read(profile, headers, [Buffer.from(body.subarray(0, at)), Buffer.from(body.subarray(at))]), whole, `${JSON.stringify(body.toString("latin1"))} cut at ${at}`);
      assert.deepEqual(read(profile, headers, pieces(body, 1)), whole, JSON.stringify(body.toString("latin1")));
      for (const n of Object.values(whole)) if (typeof n === "number" || typeof n === "bigint") assert.ok(n >= 0);
    }
  }
});
