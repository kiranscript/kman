// Go's recorded results are the source of truth (go run ./spike/goldengen).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ask, usageReader, isFree } from "../src/usage.ts";
import { Meter } from "../src/meter.ts";
import { Prices } from "../src/pricing.ts";

const cases = JSON.parse(fs.readFileSync(new URL("../out/golden.json", import.meta.url), "utf8"));
const prices = new Prices(JSON.parse(fs.readFileSync(new URL("../../internal/pricing/table.json", import.meta.url), "utf8")));
const now = Date.UTC(2026, 11, 25, 12);

const usageOf = (u: any) => ({
  Seen: u.seen, Model: u.model, ServiceTier: u.tier, InputTokens: u.input, OutputTokens: u.output, CachedTokens: u.cached,
  CacheWriteTokens: u.cacheWrite, CacheWrite1hTokens: u.cacheWrite1h, AudioInputTokens: u.audioIn, AudioOutputTokens: u.audioOut,
  AudioCachedTokens: u.audioCached, Tools: u.tools.length ? u.tools.map((t: any) => ({ Name: t.name, Calls: t.calls })) : null,
  ReportedCost: u.reported, ReportedMicro: Number(u.reportedMicro),
});

test("every recorded response is read and charged as Go does, whole and a byte at a time", () => {
  assert.ok(cases.length > 1000);
  for (const c of cases) {
    const body = Buffer.from(c.request);
    const asked = ask(body);
    assert.deepEqual(asked, { model: c.asked.Model, metered: c.asked.Metered, maxTokens: c.asked.MaxTokens, tier: c.asked.ServiceTier }, c.name);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.headers as Record<string, string[]>)) headers[k.toLowerCase()] = v[0];
    for (const bytes of [false, true]) {
      if (bytes && c.name.startsWith("table/") && !c.name.endsWith("/")) continue;
      const m = new Meter(prices);
      const res = m.reserve(now, { keyId: "k", upstreamId: "", preset: c.preset, ppm: c.ppm, meters: true, bytes: body.length, dailyCap: 0n, monthlyCap: 0n, strict: false, ...asked });
      assert.equal(String(m.spend("k", now).day.held), c.reserved, c.name + " reservation");
      const r = usageReader(c.profile, headers);
      for (const ch of c.chunks) {
        const b = Buffer.from(ch);
        if (bytes) for (let i = 0; i < b.length; i++) r?.feed(b.subarray(i, i + 1));
        else r?.feed(b);
      }
      const u = r?.usage();
      if (u) assert.deepEqual(usageOf(u), c.usage, c.name);
      const got = m.settle(now, typeof res === "string" ? null : res, { status: c.status, usage: u ?? null, broken: c.broken, free: isFree(c.profile, c.path) });
      assert.deepEqual({ micro: String(got.micro), est: got.estimated, unknown: got.unknown }, { micro: c.micro, est: c.estimated, unknown: c.unknown }, c.name);
    }
  }
});
