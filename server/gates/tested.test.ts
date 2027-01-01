import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { checkTested } from "./tested.ts";

test("a module without a test is caught, also when a file only looks like one", () => {
  const untested = ["admin", "adminapi", "alerts", "dashboard", "detect", "events", "extra", "gateway", "limiter", "policy", "store", "token"];
  assert.deepEqual(checkTested(path.join(import.meta.dirname, "testdata", "planted")), untested.map((module) => `${module}: has no tests`));
});

test("the server has no untested module", () => {
  assert.deepEqual(checkTested(path.join(import.meta.dirname, "..", "src")), []);
});
