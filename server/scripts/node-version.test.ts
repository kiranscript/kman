import assert from "node:assert/strict";
import { test } from "node:test";
import { nextNode } from "./node-version.ts";

const release = (version: string, date: string, security = false) => ({ version, date, security });
const now = new Date("2026-12-25T06:00:00Z");
const next = (current: string, ...releases: { version: string; date: string; security: boolean }[]) => nextNode(current, releases, now)?.version;

test("the newest release of the pinned major is proposed once it is a week old", () => {
  assert.equal(next("26.9.0", release("v26.10.1", "2026-12-20"), release("v26.10.0", "2026-12-17"), release("v26.9.1", "2026-12-01")), "v26.10.0");
  assert.equal(next("26.9.0", release("v26.10.0", "2026-12-20")), undefined);
});

test("a security release is proposed at once", () => {
  assert.equal(next("26.9.0", release("v26.10.1", "2026-12-24", true), release("v26.10.0", "2026-12-01")), "v26.10.1");
  assert.equal(next("26.9.0", release("v26.11.0", "2026-12-10"), release("v26.10.1", "2026-12-09", true)), "v26.11.0");
});

test("the pinned release, older ones and other majors are not proposed", () => {
  assert.equal(next("26.9.0", release("v27.0.0", "2026-12-01", true), release("v26.9.0", "2026-12-01"), release("v26.8.9", "2026-12-01", true), release("v24.99.0", "2026-12-01")), undefined);
});
