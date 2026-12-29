import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTime, timeText } from "./time.ts";

test("times are read in RFC 3339 form only", () => {
  const at = Date.UTC(2026, 10, 24, 9, 30);
  assert.equal(parseTime("2026-11-24T09:30:00Z"), at);
  assert.equal(parseTime("2026-11-24T10:30:00.1239999+01:00"), at + 123);
  assert.equal(parseTime("2028-02-29T00:00:00Z"), Date.UTC(2028, 1, 29));
  for (const text of ["2026-11-24", "2026-11-24T09:30Z", "2026-11-24 09:30:00Z", "2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-11-24T24:00:00Z", "2026-11-24T09:30:00", "0"]) {
    assert.equal(parseTime(text), undefined, text);
  }
  assert.equal(timeText(at), "2026-11-24T09:30:00Z");
  assert.equal(timeText(at + 100), "2026-11-24T09:30:00.1Z");
  assert.equal(timeText(Date.UTC(2026, 10, 24, 10)), "2026-11-24T10:00:00Z");
});
