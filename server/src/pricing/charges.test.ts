// Requests and their responses, from their bytes to their price. What a request with no usable usage is charged is the
// meter's to say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, golden, type Text } from "../../testing/golden.ts";
import { pinned } from "../../testing/pricing.ts";
import { gotAsked, gotUsage, nodeHeaders, recordedAsked, recordedUsage, type RecordedAsked, type RecordedUsage } from "../../testing/usage.ts";
import { profileOf } from "../profiles/profile.ts";

type Exchange = {
  name: string;
  profile: string;
  preset: string;
  multiplier_ppm: string;
  path: string;
  request: Text;
  headers: Record<string, string[]>;
  chunks: Text[];
  want: { asked: RecordedAsked; refused?: string; reserved_micro: string; usage: RecordedUsage | null; charged_micro: string; model: Text; estimated: boolean; unknown_cost: boolean };
};

test("requests and responses are read and priced as Go recorded", () => {
  const { exchanges } = golden<{ exchanges: Exchange[] }>("charges");
  const prices = pinned();
  let priced = 0;
  for (const { name, profile: named, preset, multiplier_ppm, request, headers, chunks, want } of exchanges) {
    const profile = profileOf(named);
    const body = bytes(request);
    const asked = profile.ask(body);
    assert.deepEqual(gotAsked(asked), recordedAsked(want.asked), name);
    const upstream = { upstreamId: "", preset, multiplierPPM: BigInt(multiplier_ppm) };
    const estimate = asked.metered ? prices.estimate({ ...upstream, model: asked.model, requestBytes: body.length, maxTokens: asked.maxTokens, serviceTier: asked.serviceTier }) : undefined;
    if (want.refused) {
      assert.equal(want.refused, !asked.metered ? "unmetered" : !estimate ? "unknown price" : "cap reached", name);
      continue;
    }
    if (profile.meters) assert.equal(String(estimate?.micro ?? 0), want.reserved_micro, `${name}: reserved`);

    for (const parts of [chunks.map(bytes), Array.from(Buffer.concat(chunks.map(bytes)), (byte) => Buffer.of(byte))]) {
      const reader = profile.usageReader(nodeHeaders(headers));
      for (const part of parts) reader?.feed(part);
      const usage = reader?.usage();
      assert.deepEqual(usage && gotUsage(usage), want.usage ? recordedUsage(want.usage) : undefined, name);
      if (!usage || want.estimated || want.unknown_cost || (want.model === "" && !want.usage?.reported_cost)) {
        assert.ok(want.estimated || want.charged_micro === "0", `${name}: charged, and nothing here says why`);
        continue;
      }
      const cost = prices.cost({ ...usage, ...upstream, model: usage.model || asked.model, requestedModel: asked.model, serviceTier: usage.serviceTier || asked.serviceTier })!;
      assert.deepEqual([String(cost.micro), cost.model], [want.charged_micro, bytes(want.model).toString()], `${name}: charged`);
      priced++;
    }
  }
  assert.ok(priced > 0);
});
