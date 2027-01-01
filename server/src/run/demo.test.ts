import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { unknownPlace } from "../policy/geoip.ts";
import { parseAddress } from "../token/address.ts";
import { DemoClock, demoAbroad, demoGeo, demoHistoryMs, demoHome, demoModel, startDemoUpstream } from "./demo.ts";

test("DemoClock starts in the past, only moves forward, stays at or before now, and shares across views", () => {
  const clock = new DemoClock(undefined, -demoHistoryMs);
  const peer = new DemoClock(clock.buffer);

  const initial = clock.now();
  assert.ok(Math.abs(Date.now() - initial - demoHistoryMs) < 5_000, `initial offset wrong: ${Date.now() - initial}`);
  assert.ok(Math.abs(peer.now() - initial) < 1_000);

  const earlier = initial - 60_000;
  peer.at(earlier);
  assert.ok(Math.abs(clock.now() - initial) < 1_000, "clock must not move backward");

  const forward = Date.now() - 3 * 24 * 60 * 60 * 1000;
  peer.at(forward);
  assert.ok(Math.abs(clock.now() - forward) < 1_000, "peer update must be visible to clock");

  const future = Date.now() + 24 * 60 * 60 * 1000;
  clock.at(future);
  assert.ok(clock.now() <= Date.now() + 100, "clock must not move past real time");

  clock.reset();
  assert.ok(Math.abs(Date.now() - clock.now()) < 1_000);
});

test("demoGeo classifies the documentation home and abroad ranges and leaves other addresses unknown", () => {
  assert.equal(demoGeo.hasCountries, true);
  assert.deepEqual(demoGeo.lookup(parseAddress(`${demoHome}.10`)), { country: "US", asn: 64500, asOrg: "Example Cloud Inc" });
  assert.deepEqual(demoGeo.lookup(parseAddress(`::ffff:${demoHome}.20`)), { country: "US", asn: 64500, asOrg: "Example Cloud Inc" });
  assert.deepEqual(demoGeo.lookup(parseAddress(`${demoAbroad}.7`)), { country: "NL", asn: 64510, asOrg: "Example Hosting BV" });
  assert.deepEqual(demoGeo.lookup(parseAddress("127.0.0.1")), unknownPlace);
  assert.deepEqual(demoGeo.lookup(parseAddress("192.0.2.1")), unknownPlace);
  assert.deepEqual(demoGeo.lookup(undefined), unknownPlace);
});

test("startDemoUpstream answers OpenAI-shaped completions on loopback and closes cleanly", async (t) => {
  const upstream = await startDemoUpstream();
  t.after(() => upstream.close());

  const body = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: upstream.port, path: "/v1/chat/completions", method: "POST", headers: { "Content-Type": "application/json" } },
      (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["content-type"], "application/json");
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve(text));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model: demoModel, messages: [{ role: "user", content: "hi" }] }));
  });

  const parsed = JSON.parse(body) as { model: string; usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } };
  assert.equal(parsed.model, demoModel);
  assert.deepEqual(parsed.usage, { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 });
});
