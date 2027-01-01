import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import type { Preset } from "../registry/spec.ts";
import { addCredential } from "./credentials.ts";
import { Secret } from "./schema.ts";
import { Admin } from "./service.ts";
import { planUpstreamSync, syncUpstream } from "./sync.ts";
import { addUpstream, AddUpstreamRequest, getUpstream, updateUpstream } from "./upstreams.ts";

const v1: Preset = {
  name: "acme", title: "Acme", version: 1,
  spec: {
    profile: "generic", host: "api.acme.test", port: 443, tls: true, serverName: "", paths: ["GET /v1/a", "GET /v1/b"], injectUsage: false,
    auth: { style: "header", header: "Authorization: Bearer {key}", basicUsername: "" }, sdkEnv: "", sdkBasePath: "",
  },
};
const v2: Preset = {
  ...v1, version: 2,
  spec: { ...v1.spec, host: "api2.acme.test", paths: ["GET /v1/a", "POST /v1/c"], auth: { ...v1.spec.auth, header: "X-Acme-Key: {key}" }, sdkEnv: "ACME_KEY" },
};
const ref = { ref: "acme" };

// An upstream made from the first version of a preset, and the Admin of a kman that has the next.
async function upgraded(t: TestContext, presets: Preset[] = [v2]): Promise<Bench> {
  const b = await bench(t, { presets: [v1] });
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), preset: "acme" });
  await addCredential(b.admin, owner, { name: "main", upstream: "acme", secret: new Secret("s") });
  return { ...b, admin: new Admin({ ...b.admin.options, presets }) };
}

test("an upgrade changes no upstream, and a plan shows what a sync would", async (t) => {
  const b = await upgraded(t);
  const upstream = getUpstream(b.admin, owner, ref);
  assert.deepEqual([upstream.host, upstream.preset_version, upstream.update_available], ["api.acme.test", 1, true]);
  assert.deepEqual(planUpstreamSync(b.admin, owner, ref), {
    upstream: "acme", preset: "acme", from_version: 1, to_version: 2, up_to_date: false, generation: 1,
    changes: [
      { field: "host", from: "api.acme.test", to: "api2.acme.test" },
      { field: "path_allowlist", from: "GET /v1/b", to: "" },
      { field: "path_allowlist", from: "", to: "POST /v1/c" },
      { field: "auth", from: "Authorization: Bearer {key}", to: "X-Acme-Key: {key}" },
      { field: "sdk_env", from: "", to: "ACME_KEY" },
    ],
  });
  assert.equal(b.published.length, 2);
});

test("a sync applies the plan, edits undone, and keeps the id, name and credentials", async (t) => {
  const b = await upgraded(t);
  const before = await updateUpstream(b.admin, owner, ref, { host: "mine.acme.test", price_multiplier_ppm: 2_000_000 });
  const { to_version, generation, changes } = planUpstreamSync(b.admin, owner, ref);
  assert.deepEqual(changes[0], { field: "host", from: "mine.acme.test", to: "api2.acme.test" });
  b.clock.now += 1000;
  const after = await syncUpstream(b.admin, owner, ref, { to_version, generation });
  assert.deepEqual(after, {
    ...before, preset_version: 2, update_available: false, host: "api2.acme.test", path_allowlist: v2.spec.paths, sdk_env: "ACME_KEY", updated_at: start + 1000,
    auth: { style: "header", header: "X-Acme-Key: {key}", basic_username: "" },
  });
  assert.deepEqual([b.audit().at(-1)!.action, b.published.at(-1)!.change.upstreams[0].presetVersion], ["upstream.sync", 2]);
  const plan = planUpstreamSync(b.admin, owner, ref);
  assert.deepEqual([plan.up_to_date, plan.changes], [true, []]);
  await assert.rejects(syncUpstream(b.admin, owner, ref, { to_version: 2, generation: plan.generation }), {
    code: "conflict",
    message: "upstream acme is at version 2 of preset acme, and this kman holds nothing newer",
  });
});

test("a sync is refused when what the plan showed has moved", async (t) => {
  const b = await upgraded(t);
  const { generation } = planUpstreamSync(b.admin, owner, ref);
  await assert.rejects(syncUpstream(b.admin, owner, ref, { to_version: 3, generation }), { code: "conflict", message: "this kman holds version 2 of preset acme, not 3: run the sync again" });
  await updateUpstream(b.admin, owner, ref, { port: 444 });
  await assert.rejects(syncUpstream(b.admin, owner, ref, { to_version: 2, generation }), { code: "conflict", message: "upstream acme has changed since the plan: run the sync again" });
});

test("there is nothing to sync with for a custom upstream, or a preset this kman does not have", async (t) => {
  const b = await upgraded(t, []);
  assert.throws(() => planUpstreamSync(b.admin, owner, ref), { code: "conflict", message: "upstream acme came from preset acme, which this kman does not hold" });
  await addUpstream(b.admin, owner, { ...AddUpstreamRequest.codec.zero(), name: "own", host: "a.test", path_allowlist: ["* /**"] });
  assert.throws(() => planUpstreamSync(b.admin, owner, { ref: "own" }), { code: "invalid", message: "upstream own was built by hand: it has no preset to sync with" });
});
