import assert from "node:assert/strict";
import { test } from "node:test";
import { mint, newKeyId } from "../token/token.ts";
import { warmUp } from "./warm.ts";

const now = () => performance.now();
const refused = (port: number) => assert.rejects(fetch(`http://127.0.0.1:${port}/`));

test("the warm-up sends requests through the whole path, and accepts no key but its own", async () => {
  const port = Promise.withResolvers<number>();
  const warming = warmUp({ now, ms: 300, stop: new AbortController().signal, listening: port.resolve });
  const url = `http://127.0.0.1:${await port.promise}/v1/chat/completions`;
  for (const headers of [undefined, { Authorization: `Bearer ${mint("virtual key", newKeyId()).reveal()}` }]) {
    const answer = await fetch(url, { method: "POST", headers, body: "{}" });
    assert.deepEqual([answer.status, answer.headers.get("x-kman-error")], [401, "invalid_key"]);
    await answer.text();
  }
  const answered = await warming;
  assert.ok(answered >= 48, `${answered} answers`);
  await refused(await port.promise);
});

test("a warm-up ends when kman is asked to stop", async () => {
  const [stop, port] = [new AbortController(), Promise.withResolvers<number>()];
  const warming = warmUp({ now, ms: 3_600_000, stop: stop.signal, listening: port.resolve });
  await port.promise;
  stop.abort();
  await warming;
  await refused(await port.promise);
});
