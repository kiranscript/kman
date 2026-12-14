import { describe, expect, it } from "vitest";
import {
  addSoftBudgetPercent,
  buildSettingsPatch,
  filterTimeZones,
  formatDurationInput,
  getSupportedTimeZones,
  MAX_KEY_LIFETIME_SECONDS,
  MAX_LEARNING_PERIOD_SECONDS,
  MIN_KEY_LIFETIME_SECONDS,
  parseDurationInput,
  validateAdminTokenName,
  validateProxyEntry,
  validateSettingsDraft,
  validateTimeZone,
} from "./settingsHelpers.ts";

describe("settingsHelpers duration parsing & formatting", () => {
  it("parses days, hours, minutes, seconds, combinations, and bare integer seconds", () => {
    expect(
      parseDurationInput("7d", {
        minSeconds: 0,
        maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
        fieldLabel: "Learning period",
      }),
    ).toEqual({ seconds: 604800 });

    expect(
      parseDurationInput("1d12h", {
        minSeconds: MIN_KEY_LIFETIME_SECONDS,
        maxSeconds: MAX_KEY_LIFETIME_SECONDS,
        fieldLabel: "Default key TTL",
      }),
    ).toEqual({ seconds: 129600 });

    expect(
      parseDurationInput("3600", {
        minSeconds: MIN_KEY_LIFETIME_SECONDS,
        maxSeconds: MAX_KEY_LIFETIME_SECONDS,
        fieldLabel: "Default key TTL",
      }),
    ).toEqual({ seconds: 3600 });

    expect(
      parseDurationInput("0", {
        minSeconds: 0,
        maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
        fieldLabel: "Learning period",
      }),
    ).toEqual({ seconds: 0 });
  });

  it("rejects out-of-range, negative, decimal, or malformed durations", () => {
    expect(
      parseDurationInput("30m", {
        minSeconds: MIN_KEY_LIFETIME_SECONDS,
        maxSeconds: MAX_KEY_LIFETIME_SECONDS,
        fieldLabel: "Default key TTL",
      }).error,
    ).toMatch(/at least 1 hour/i);

    expect(
      parseDurationInput("91d", {
        minSeconds: 0,
        maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
        fieldLabel: "Learning period",
      }).error,
    ).toMatch(/at most 90 days/i);

    expect(
      parseDurationInput("-5d", {
        minSeconds: 0,
        maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
        fieldLabel: "Learning period",
      }).error,
    ).toBeTruthy();

    expect(
      parseDurationInput("1.5d", {
        minSeconds: 0,
        maxSeconds: MAX_LEARNING_PERIOD_SECONDS,
        fieldLabel: "Learning period",
      }).error,
    ).toBeTruthy();
  });

  it("formats seconds into compact human-friendly duration strings", () => {
    expect(formatDurationInput(0)).toBe("0s");
    expect(formatDurationInput(604800)).toBe("7d");
    expect(formatDurationInput(7776000)).toBe("90d");
    expect(formatDurationInput(31536000)).toBe("365d");
    expect(formatDurationInput(5400)).toBe("1h30m");
    expect(formatDurationInput(90061)).toBe("1d1h1m1s");
  });
});

describe("settingsHelpers IANA timezone support & validation", () => {
  it("provides supported IANA zones including UTC and filters by substring", () => {
    const zones = getSupportedTimeZones();
    expect(zones[0]).toBe("UTC");
    expect(zones).toContain("America/New_York");
    expect(zones).toContain("Europe/Berlin");

    const filtered = filterTimeZones(zones, "new york");
    expect(filtered[0]).toBe("America/New_York");
  });

  it("rejects empty, Local, and unknown timezones while normalizing canonical casing", () => {
    expect(validateTimeZone("")).toMatchObject({ error: expect.any(String) });
    expect(validateTimeZone("Local")).toMatchObject({ error: expect.stringMatching(/IANA/i) });
    expect(validateTimeZone("local")).toMatchObject({ error: expect.stringMatching(/IANA/i) });
    expect(validateTimeZone("Mars/Olympus")).toMatchObject({ error: expect.any(String) });
    expect(validateTimeZone("UTC")).toEqual({ value: "UTC" });
    expect(validateTimeZone("europe/berlin")).toEqual({ value: "Europe/Berlin" });
  });
});

describe("settingsHelpers soft budgets & trusted proxies", () => {
  it("adds unique percentages in rising order and enforces limits", () => {
    expect(addSoftBudgetPercent([50, 100], "80%")).toEqual({ next: [50, 80, 100] });
    expect(addSoftBudgetPercent([50, 80], "80").error).toMatch(/already/i);
    expect(addSoftBudgetPercent([], "0").error).toMatch(/1 and 1000/);
    expect(addSoftBudgetPercent([], "1001").error).toMatch(/1 and 1000/);
    expect(addSoftBudgetPercent([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "20").error).toMatch(
      /at most 10/i,
    );
  });

  it("validates IPv4/IPv6 addresses and CIDRs and rejects hostnames/zones", () => {
    expect(validateProxyEntry("127.0.0.1")).toEqual({ value: "127.0.0.1" });
    expect(validateProxyEntry("10.0.0.0/8")).toEqual({ value: "10.0.0.0/8" });
    expect(validateProxyEntry("10.0.0.5/24")).toEqual({ value: "10.0.0.0/24" });
    expect(validateProxyEntry("::1")).toEqual({ value: "::1" });
    expect(validateProxyEntry("fd00::/8")).toEqual({ value: "fd00::/8" });

    expect(validateProxyEntry("").error).toBeTruthy();
    expect(validateProxyEntry("proxy.internal").error).toBeTruthy();
    expect(validateProxyEntry("fe80::1%eth0").error).toBeTruthy();
    expect(validateProxyEntry("10.0.0.0/33").error).toBeTruthy();
    expect(validateProxyEntry("010.0.0.1").error).toBeTruthy();
  });
});

describe("settingsHelpers cross-field validation, diffing, and admin token names", () => {
  it("enforces default_key_ttl <= max_key_lifetime and builds minimal PATCH payloads", () => {
    const base = {
      max_key_lifetime_seconds: 31536000,
      default_key_ttl_seconds: 7776000,
      spend_timezone: "UTC",
      expose_client_addresses: false,
      learning_period_seconds: 604800,
      soft_budget_defaults: [50, 80, 100],
      retention: "default",
      update_check: false,
      trusted_proxies: [],
      dashboard_trusted_proxies: [],
    };

    const invalid = validateSettingsDraft({
      exposeClientAddresses: false,
      learningPeriod: "7d",
      defaultKeyTtl: "180d",
      maxKeyLifetime: "90d",
      spendTimezone: "UTC",
      softBudgetDefaults: [50, 80, 100],
      retention: "default",
      updateCheck: false,
      trustedProxies: [],
      dashboardTrustedProxies: [],
    });
    expect(invalid.errors.defaultKeyTtl).toMatch(/exceed max key lifetime/i);

    const valid = validateSettingsDraft({
      exposeClientAddresses: true,
      learningPeriod: "3d",
      defaultKeyTtl: "30d",
      maxKeyLifetime: "365d",
      spendTimezone: "Europe/Berlin",
      softBudgetDefaults: [50, 80, 100],
      retention: "keep_everything",
      updateCheck: true,
      trustedProxies: ["10.0.0.0/8"],
      dashboardTrustedProxies: ["127.0.0.1"],
    });
    expect(valid.errors).toEqual({});
    expect(valid.parsed).toBeDefined();

    const diff = buildSettingsPatch(base, valid.parsed!);
    expect(diff.changedKeys).toEqual([
      "expose_client_addresses",
      "learning_period_seconds",
      "default_key_ttl_seconds",
      "spend_timezone",
      "retention",
      "update_check",
      "trusted_proxies",
      "dashboard_trusted_proxies",
    ]);
    expect(diff.patch).not.toHaveProperty("max_key_lifetime_seconds");
    expect(diff.patch).not.toHaveProperty("soft_budget_defaults");
  });

  it("validates admin token names matching backend rule", () => {
    expect(validateAdminTokenName("ci-deploy_01.prod")).toBeUndefined();
    expect(validateAdminTokenName("")).toBeTruthy();
    expect(validateAdminTokenName("-bad")).toBeTruthy();
    expect(validateAdminTokenName("Upper")).toBeTruthy();
    expect(validateAdminTokenName("has:colon")).toBeTruthy();
    expect(validateAdminTokenName("a".repeat(64))).toBeTruthy();
  });
});
