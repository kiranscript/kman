import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveUpdateChecker } from "./update-checker.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("LiveUpdateChecker makes no calls while off, checks on enable and daily, keeps last good release, and aborts on disable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.UTC(2026, 11, 1, 12);
  let calls = 0;
  let aborted = 0;
  let mode: "newer" | "fail" | "hang" = "newer";
  let releaseHang: (() => void) | undefined;

  const checker = new LiveUpdateChecker("v0.4.0", () => now, (signal) => {
    calls++;
    if (mode === "fail") return Promise.reject(new Error("offline"));
    if (mode === "hang") {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        }, { once: true });
        releaseHang = () => reject(new Error("late"));
      });
    }
    return Promise.resolve({ tag: "v0.5.0", url: "https://example.test/v0.5.0" });
  });

  // Disabled by default: zero calls.
  t.mock.timers.tick(48 * 60 * 60 * 1000);
  await flush();
  assert.equal(calls, 0);
  assert.deepEqual(checker.status(), { enabled: false, current: "", latest: "", available: false, url: "", error: "" });
  assert.equal([...checker.metric().samples()][0].value, 0);

  // Enable triggers immediate check.
  checker.setEnabled(true);
  await flush();
  assert.equal(calls, 1);
  assert.equal(checker.status().enabled, true);
  assert.equal(checker.status().available, true);
  assert.equal(checker.status().latest, "v0.5.0");
  assert.equal(checker.status().checked_at, now);
  assert.equal([...checker.metric().samples()][0].value, 1);

  // Next check runs after 24 hours; transient failure keeps previous latest release.
  mode = "fail";
  now += 24 * 60 * 60 * 1000;
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await flush();
  assert.equal(calls, 2);
  assert.equal(checker.status().latest, "v0.5.0");
  assert.equal(checker.status().available, true);
  assert.equal(checker.status().error, "offline");

  // Disable aborts an in-flight check and ignores its result.
  mode = "hang";
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await flush();
  assert.equal(calls, 3);
  checker.setEnabled(false);
  releaseHang?.();
  await flush();
  assert.equal(aborted, 1);
  assert.equal(checker.enabled, false);
  assert.equal(checker.status().enabled, false);
  assert.equal([...checker.metric().samples()][0].value, 0);

  checker.stop();
});
