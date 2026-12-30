import assert from "node:assert/strict";
import { test } from "node:test";
import { bench } from "../../testing/admin.ts";
import { getUpdateStatus } from "./update.ts";

const owner = { actor: "owner", clientIP: "" };

test("getUpdateStatus returns disabled by default and forwards checker status when configured", async (t) => {
  const off = await bench(t);
  assert.deepEqual(getUpdateStatus(off.admin, owner), { enabled: false, current: "", latest: "", available: false, url: "", error: "" });
  assert.throws(() => getUpdateStatus(off.admin, { actor: "", clientIP: "" }), /no caller/);

  const status = { enabled: true, current: "v0.4.0", latest: "v0.5.0", available: true, url: "https://example.test/v0.5.0", checked_at: off.clock.now, error: "" };
  const on = await bench(t, { update: () => status });
  assert.deepEqual(getUpdateStatus(on.admin, owner), status);
});
