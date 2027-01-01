import assert from "node:assert/strict";
import { test } from "node:test";
import { assertIncludes, readJob, scriptOf } from "./repo.ts";

test("CI runs the Node load benchmark gate and keeps required waiting on it", () => {
  const job = readJob("ci.yml", "bench-node");
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assertIncludes(scriptOf(job), ["npm --prefix server run build", "server/testing/bench/bench.ts --gate"], "the bench-node job");
  assert.ok(readJob("ci.yml", "required").needs.includes("bench-node"));
});

test("CI runs the Node end-to-end suite in safe mode on Linux", () => {
  const job = readJob("ci.yml", "server");
  assertIncludes(scriptOf(job), ["npm --prefix e2e/ts test -- --node --safe"], "the server job");
});
