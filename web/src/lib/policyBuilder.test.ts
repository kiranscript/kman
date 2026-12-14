import { describe, expect, it } from "vitest";
import {
  appendCidrToDraftText,
  buildPolicyFromDraft,
  canonicalPolicyJSON,
  computeKeyRisks,
  dollarsToMicro,
  formatMicroUSD,
  getEffectiveKeyStatus,
  isCidrCovered,
  microToDollarsInput,
  parseLearningPeriodSeconds,
  parsePolicyToDraft,
  parseTagsInput,
  validateAndNormalizeCidr,
  validateKeyName,
} from "./policyBuilder.ts";

describe("dollarsToMicro and microToDollarsInput", () => {
  it("converts dollar strings exactly without float precision loss", () => {
    expect(dollarsToMicro("5")).toEqual({ micro: 5_000_000 });
    expect(dollarsToMicro("5.00")).toEqual({ micro: 5_000_000 });
    expect(dollarsToMicro("$2.50")).toEqual({ micro: 2_500_000 });
    expect(dollarsToMicro("0.000001")).toEqual({ micro: 1 });
    expect(dollarsToMicro("19.99")).toEqual({ micro: 19_990_000 });
  });

  it("rejects zero, negative, malformed, or >6 decimal place amounts", () => {
    expect(dollarsToMicro("0").error).toMatch(/empty|0/i);
    expect(dollarsToMicro("-5").error).toBeTruthy();
    expect(dollarsToMicro("1.1234567").error).toMatch(/six decimal/i);
    expect(dollarsToMicro("abc").error).toBeTruthy();
  });

  it("formats microdollars back to clean editable inputs and display strings", () => {
    expect(microToDollarsInput(undefined)).toBe("");
    expect(microToDollarsInput(0)).toBe("");
    expect(microToDollarsInput(5_000_000)).toBe("5");
    expect(microToDollarsInput(2_500_000)).toBe("2.50");
    expect(microToDollarsInput(125)).toBe("0.000125");

    expect(formatMicroUSD(0)).toBe("$0.00");
    expect(formatMicroUSD(5_000_000)).toBe("$5.00");
    expect(formatMicroUSD(12_340)).toBe("$0.0123");
  });
});

describe("CIDR validation and observed network coverage", () => {
  it("normalizes bare IPs and validates CIDR masks", () => {
    expect(validateAndNormalizeCidr("203.0.113.5")).toEqual({ cidr: "203.0.113.5/32" });
    expect(validateAndNormalizeCidr("203.0.113.0/24")).toEqual({ cidr: "203.0.113.0/24" });
    expect(validateAndNormalizeCidr("2001:db8::/32")).toEqual({ cidr: "2001:db8::/32" });
    expect(validateAndNormalizeCidr("::1")).toEqual({ cidr: "::1/128" });
  });

  it("rejects /0, host bits set, and IPv4-mapped IPv6 addresses", () => {
    expect(validateAndNormalizeCidr("0.0.0.0/0").error).toMatch(/every address/i);
    expect(validateAndNormalizeCidr("::/0").error).toMatch(/every address/i);
    expect(validateAndNormalizeCidr("203.0.113.5/24").error).toMatch(/203\.0\.113\.0\/24/);
    expect(validateAndNormalizeCidr("::ffff:192.0.2.1").error).toMatch(/IPv4/i);
  });

  it("checks whether an observed network or client IP is covered by allowed CIDRs", () => {
    expect(isCidrCovered("203.0.113.42", ["203.0.113.0/24"])).toBe(true);
    expect(isCidrCovered("203.0.113.0/24", ["203.0.113.0/24"])).toBe(true);
    expect(isCidrCovered("203.0.113.0/24", ["203.0.112.0/23"])).toBe(true);
    expect(isCidrCovered("203.0.113.0/24", ["203.0.113.128/25"])).toBe(false);
    expect(isCidrCovered("198.51.100.0/24", ["203.0.113.0/24"])).toBe(false);
    expect(isCidrCovered("2001:db8:1::/48", ["2001:db8::/32"])).toBe(true);
  });

  it("appends an observed network cleanly without duplicating", () => {
    expect(appendCidrToDraftText("", "203.0.113.0/24")).toBe("203.0.113.0/24");
    expect(appendCidrToDraftText("10.0.0.0/8", "203.0.113.0/24")).toBe(
      "10.0.0.0/8\n203.0.113.0/24",
    );
    expect(appendCidrToDraftText("203.0.113.0/24", "203.0.113.0/24")).toBe("203.0.113.0/24");
  });
});

describe("parsePolicyToDraft and buildPolicyFromDraft", () => {
  it("serializes only set fields matching internal/policy JSON schema", () => {
    const parsed = parsePolicyToDraft({});
    expect(parsed.hasUnknownFields).toBe(false);

    const emptyBuild = buildPolicyFromDraft(parsed.draft);
    expect(emptyBuild.errors).toEqual({});
    expect(emptyBuild.policy).toEqual({});
  });

  it("round-trips full valid policy without emitting empty arrays or zero caps", () => {
    const input = {
      allowed_paths: ["POST /v1/chat/completions", "GET /v1/models"],
      allowed_models: ["gpt-4o*", "claude-3-5-sonnet-latest"],
      allowed_cidrs: ["203.0.113.0/24"],
      allowed_countries: ["US", "DE"],
      rpm_limit: 120,
      daily_cap_micro: 5_000_000,
      monthly_cap_micro: 50_000_000,
      daily_budget_micro: 4_000_000,
      monthly_budget_micro: 40_000_000,
      soft_budget_percents: [50, 80, 100],
      learning_period: "3d",
      detect: { new_network: false },
    };

    const { draft, hasUnknownFields } = parsePolicyToDraft(input);
    expect(hasUnknownFields).toBe(false);
    expect(draft.dailyCapDollars).toBe("5");
    expect(draft.allowedCountries).toBe("US, DE");
    expect(draft.detect.new_network).toBe(false);
    expect(draft.detect.new_country).toBe(true);

    const { policy, errors } = buildPolicyFromDraft(draft);
    expect(errors).toEqual({});
    expect(policy).toEqual(input);
  });

  it("validates cross-field caps/budgets, models, paths, percents, RPM, and learning period", () => {
    const { draft } = parsePolicyToDraft({});
    draft.dailyCapDollars = "20";
    draft.monthlyCapDollars = "10";
    draft.dailyBudgetDollars = "25";
    draft.monthlyBudgetDollars = "15";
    draft.softBudgetPercents = "80, 50";
    draft.allowedModels = "*\ngpt 4o";
    draft.allowedPaths = "post /v1/chat/completions";
    draft.allowedCountries = "USA";
    draft.rpmLimit = "0";
    draft.learningPeriod = "91d";

    const { errors } = buildPolicyFromDraft(draft);
    expect(errors.monthlyCapDollars).toMatch(/daily cap/i);
    expect(errors.dailyBudgetDollars).toMatch(/daily cap/i);
    expect(errors.monthlyBudgetDollars).toBeTruthy();
    expect(errors.softBudgetPercents).toMatch(/rising/i);
    expect(errors.allowedModels).toBeTruthy();
    expect(errors.allowedPaths).toBeTruthy();
    expect(errors.allowedCountries).toMatch(/two-letter/i);
    expect(errors.rpmLimit).toBeTruthy();
    expect(errors.learningPeriod).toMatch(/90d/i);
  });

  it("allows 0s learning period, normalizes durations, produces stable canonical JSON, and preserves unknown keys", () => {
    expect(parseLearningPeriodSeconds("72h")).toEqual({ seconds: 259_200, normalized: "3d" });
    expect(parseLearningPeriodSeconds("0")).toEqual({ seconds: 0, normalized: "0s" });
    expect(parseLearningPeriodSeconds("bad").error).toBeTruthy();

    expect(
      canonicalPolicyJSON({ rpm_limit: 10, allowed_cidrs: ["10.0.0.0/8"] }),
    ).toBe(canonicalPolicyJSON({ allowed_cidrs: ["10.0.0.0/8"], rpm_limit: 10 }));

    const { draft, hasUnknownFields, unknownKeys } = parsePolicyToDraft({
      future_rule: 42,
      learning_period: "0s",
    });
    expect(hasUnknownFields).toBe(true);
    expect(unknownKeys).toEqual(["future_rule"]);
    const built = buildPolicyFromDraft(draft, { future_rule: 42 });
    expect(built.errors).toEqual({});
    expect(built.policy).toEqual({ learning_period: "0s", future_rule: 42 });
  });
});

describe("Key name, tags, effective status, and risk badges", () => {
  it("validates key names and tags according to admin rules", () => {
    expect(validateKeyName("prod-app_1.east")).toBeUndefined();
    expect(validateKeyName("Prod")).toMatch(/lowercase|a-z/i);
    expect(validateKeyName("bad:colon")).toBeTruthy();

    expect(parseTagsInput("team:ml, env:prod")).toEqual({ tags: ["team:ml", "env:prod"] });
    expect(parseTagsInput("team:ml team:ml").error).toMatch(/twice/i);
    expect(parseTagsInput("BAD_TAG").error).toBeTruthy();
  });

  it("computes effective key status and risk reasons matching admin.KeyRisks", () => {
    const now = Date.parse("2026-12-13T00:00:00Z");
    expect(getEffectiveKeyStatus({ status: "active", expired: false })).toBe("active");
    expect(getEffectiveKeyStatus({ status: "active", expired: true })).toBe("expired");
    expect(getEffectiveKeyStatus({ status: "disabled", expired: false })).toBe("disabled");
    expect(getEffectiveKeyStatus({ status: "revoked", expired: true })).toBe("revoked");

    const openUncappedRisks = computeKeyRisks(
      {
        id: "k_1",
        kind: "standard",
        status: "active",
        expired: false,
        created_at: "2026-12-01T00:00:00Z",
        expires_at: "2026-12-16T00:00:00Z", // 3 days (< 7d)
        policy: {},
        policy_version: 1,
        tags: [],
        spend: {
          today: {
            period: "2026-12-13",
            cost_micro: 0,
            estimated_micro: 0,
            reserved_micro: 0,
            requests: 0,
            unmetered_requests: 0,
          },
          month: {
            period: "2026-12",
            cost_micro: 0,
            estimated_micro: 0,
            reserved_micro: 0,
            requests: 0,
            unmetered_requests: 0,
          },
        },
      },
      true,
      now,
    );
    expect(openUncappedRisks.map((r) => r.reason)).toEqual([
      "open_to_every_address",
      "no_spend_cap",
      "expiring_soon",
    ]);

    const disabledRisks = computeKeyRisks(
      {
        id: "k_2",
        kind: "standard",
        status: "disabled",
        expired: false,
        created_at: "2026-12-01T00:00:00Z",
        expires_at: "2027-03-01T00:00:00Z",
        policy: {},
        policy_version: 1,
        tags: [],
      },
      true,
      now,
    );
    expect(disabledRisks).toEqual([]);
  });
});
