import { describe, expect, it } from "vitest";
import {
  defaultPruneCutoffLocal,
  formatBytes,
  formatGeoIPAge,
  formatSystemTimestamp,
  parsePruneBeforeTimestamp,
} from "./systemHelpers.ts";

describe("systemHelpers", () => {
  it("formats timestamps, ages, and byte sizes cleanly", () => {
    expect(formatSystemTimestamp(undefined)).toBe("Never updated");
    expect(formatSystemTimestamp("2026-12-14T06:05:09.123Z")).toBe("2026-12-14 06:05:09 UTC");
    expect(formatGeoIPAge(0, undefined)).toBe("—");
    expect(formatGeoIPAge(1, "2026-12-13T00:00:00Z")).toBe("1 day");
    expect(formatGeoIPAge(5, "2026-12-09T00:00:00Z")).toBe("5 days");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MB");
  });

  it("parses and validates prune cutoff dates and rejects empty/invalid/future inputs", () => {
    const fixedNow = Date.parse("2026-12-14T12:00:00Z");

    expect(parsePruneBeforeTimestamp("", fixedNow)).toEqual({
      error: "Cutoff date and time is required.",
    });
    expect(parsePruneBeforeTimestamp("not-a-date", fixedNow)).toEqual({
      error: "Enter a valid cutoff date and time.",
    });
    expect(parsePruneBeforeTimestamp("2026-12-14T12:00:01Z", fixedNow)).toEqual({
      error: "Cutoff timestamp cannot be in the future.",
    });
    expect(parsePruneBeforeTimestamp("2026-12-01", fixedNow)).toEqual({
      iso: "2026-12-01T00:00:00.000Z",
    });
    expect(parsePruneBeforeTimestamp("2026-12-14T11:59:59Z", fixedNow)).toEqual({
      iso: "2026-12-14T11:59:59.000Z",
    });

    const def = defaultPruneCutoffLocal(fixedNow);
    expect(def).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});
