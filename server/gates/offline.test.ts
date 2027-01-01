import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { checkOffline, geoipData, priceData } from "./offline.ts";

test("the offline rule catches planted violations, also in what the module imports", () => {
  const why = "price data is never fetched at runtime (ADR 0007)";
  assert.deepEqual(checkOffline(path.join(import.meta.dirname, "testdata", "networked"), "pricing", priceData), [
    `pricing: pricing/pricing.ts:3 depends on got; ${why}`,
    `pricing: pricing/pricing.ts:6 imports ../../elsewhere.ts, which is not in src; ${why}`,
    `pricing: pricing/pricing.ts:8 uses fetch; ${why}`,
    `pricing: pricing/pricing.ts:9 depends on node:https; ${why}`,
    `pricing: pricing/pricing.ts:9 imports what only running it tells; ${why}`,
    `pricing: pricing/pricing.ts:9 uses getBuiltinModule; ${why}`,
    `pricing: token/text.ts:1 depends on node:dns/promises; ${why}`,
    `pricing: token/text.ts:2 depends on node:child_process; ${why}`,
    `pricing: token/text.ts:7 depends on node:net; ${why}`,
    `pricing: token/text.ts:8 depends on node:net; ${why}`,
  ]);
});

test("pricing can't reach the network", () => {
  assert.deepEqual(checkOffline(path.join(import.meta.dirname, "..", "src"), "pricing", priceData), []);
});

// GeoIP is read in policy, so all of policy is held to it, and with it what policy imports.
test("policy, which reads the GeoIP databases, can't reach the network", () => {
  assert.deepEqual(checkOffline(path.join(import.meta.dirname, "..", "src"), "policy", geoipData), []);
});
