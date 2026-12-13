import { describe, expect, it } from "vitest";
import {
  buildPriceOverridePayload,
  formatMicroInt,
  formatMicroRateUSD,
  microToRateInput,
  parsePriceAmount,
  parsePriceOverrideImport,
  type PriceOverrideDraft,
} from "./priceImport.ts";

describe("pricing USD and microdollar conversion and formatting", () => {
  it("parses USD per 1M tokens and microdollars including zero for local/free models", () => {
    expect(parsePriceAmount("0", "usd", { required: true })).toEqual({ micro: 0 });
    expect(parsePriceAmount("0.00", "usd", { required: true })).toEqual({ micro: 0 });
    expect(parsePriceAmount("$2.50", "usd", { required: true })).toEqual({ micro: 2_500_000 });
    expect(parsePriceAmount("0.075", "usd", { required: true })).toEqual({ micro: 75_000 });
    expect(parsePriceAmount("0.000001", "usd", { required: true })).toEqual({ micro: 1 });

    expect(parsePriceAmount("0", "micro", { required: true })).toEqual({ micro: 0 });
    expect(parsePriceAmount("150000", "micro", { required: true })).toEqual({ micro: 150_000 });
  });

  it("rejects negative, malformed, or over-precision amounts", () => {
    expect(parsePriceAmount("", "usd", { required: true, label: "Input price" }).error).toMatch(
      /required/i,
    );
    expect(parsePriceAmount("", "usd", { required: false })).toEqual({});
    expect(parsePriceAmount("-1.00", "usd", { required: true }).error).toMatch(/negative|non-negative/i);
    expect(parsePriceAmount("1.1234567", "usd", { required: true }).error).toMatch(/six decimal/i);
    expect(parsePriceAmount("12.5", "micro", { required: true }).error).toMatch(/whole/i);
    expect(parsePriceAmount("-5", "micro", { required: true }).error).toBeTruthy();
  });

  it("formats microdollar rates losslessly for display and editable inputs", () => {
    expect(formatMicroRateUSD(0)).toBe("$0.00");
    expect(formatMicroRateUSD(2_500_000)).toBe("$2.50");
    expect(formatMicroRateUSD(150_000)).toBe("$0.15");
    expect(formatMicroRateUSD(15_000)).toBe("$0.015");
    expect(formatMicroRateUSD(500)).toBe("$0.0005");
    expect(formatMicroRateUSD(75)).toBe("$0.000075");
    expect(formatMicroInt(2_500_000)).toBe("2,500,000 µ$");

    expect(microToRateInput(undefined, "usd")).toBe("");
    expect(microToRateInput(0, "usd")).toBe("0");
    expect(microToRateInput(2_500_000, "usd")).toBe("2.50");
    expect(microToRateInput(2_000_000, "usd")).toBe("2");
    expect(microToRateInput(75, "usd")).toBe("0.000075");
    expect(microToRateInput(2_500_000, "micro")).toBe("2500000");
  });
});

describe("buildPriceOverridePayload", () => {
  const baseDraft = (overrides: Partial<PriceOverrideDraft> = {}): PriceOverrideDraft => ({
    upstream: "",
    model: "custom-model-v1",
    unit: "usd",
    input: "1.50",
    output: "6.00",
    maxOutput: "8192",
    cached: "",
    cacheWrite: "",
    cacheWrite1h: "",
    audioInput: "",
    audioOutput: "",
    audioCached: "",
    ...overrides,
  });

  it("builds install-wide and per-upstream override payloads cleanly", () => {
    const installWide = buildPriceOverridePayload(baseDraft());
    expect(installWide.errors).toEqual({});
    expect(installWide.payload).toEqual({
      model: "custom-model-v1",
      input_micro: 1_500_000,
      output_micro: 6_000_000,
      max_output: 8192,
    });
    expect("upstream" in installWide.payload!).toBe(false);

    const perUpstream = buildPriceOverridePayload(
      baseDraft({
        upstream: "openai-prod",
        unit: "micro",
        input: "0",
        output: "0",
        cached: "0",
        maxOutput: "4096",
      }),
    );
    expect(perUpstream.errors).toEqual({});
    expect(perUpstream.payload).toEqual({
      upstream: "openai-prod",
      model: "custom-model-v1",
      input_micro: 0,
      output_micro: 0,
      max_output: 4096,
      cached_micro: 0,
    });
  });

  it("validates model IDs, max_output >= 1, and optional rates", () => {
    const bad = buildPriceOverridePayload(
      baseDraft({
        model: "gpt 5",
        input: "-1",
        maxOutput: "0",
        audioOutput: "bad",
      }),
    );
    expect(bad.payload).toBeUndefined();
    expect(bad.errors.model).toMatch(/whitespace/i);
    expect(bad.errors.input).toBeTruthy();
    expect(bad.errors.maxOutput).toMatch(/at least 1/i);
    expect(bad.errors.audioOutput).toBeTruthy();
  });
});

describe("parsePriceOverrideImport", () => {
  it("parses a JSON array or { overrides } object with required and optional fields", () => {
    const jsonArray = JSON.stringify([
      {
        model: "llama-3.3-70b",
        input_micro: 590_000,
        output_micro: 790_000,
        max_output: 32768,
      },
      {
        upstream: "mock-openai",
        model: "custom-chat",
        input_micro: 1_000_000,
        output_micro: 2_000_000,
        max_output: 4096,
        cached_micro: 250_000,
      },
    ]);

    const res1 = parsePriceOverrideImport(jsonArray);
    expect(res1.format).toBe("json");
    expect(res1.errors).toEqual([]);
    expect(res1.overrides).toHaveLength(2);
    expect(res1.overrides[0]).toEqual({
      model: "llama-3.3-70b",
      input_micro: 590_000,
      output_micro: 790_000,
      max_output: 32768,
    });
    expect(res1.overrides[1]?.upstream).toBe("mock-openai");
    expect(res1.overrides[1]?.cached_micro).toBe(250_000);

    const wrapped = JSON.stringify({
      overrides: [
        {
          model: "local-free",
          input_micro: 0,
          output_micro: 0,
          max_output: 2048,
        },
      ],
    });
    const res2 = parsePriceOverrideImport(wrapped);
    expect(res2.errors).toEqual([]);
    expect(res2.overrides).toHaveLength(1);
  });

  it("parses CSV with microdollar columns or USD columns, quoted fields, and CRLF", () => {
    const csvMicro = [
      "upstream,model,input_micro,output_micro,max_output,cached_micro",
      ",global-model,1000000,3000000,8192,250000",
      '"mock-openai","org/model-v1",0,0,4096,',
    ].join("\r\n");

    const resMicro = parsePriceOverrideImport(csvMicro);
    expect(resMicro.format).toBe("csv");
    expect(resMicro.errors).toEqual([]);
    expect(resMicro.overrides).toEqual([
      {
        model: "global-model",
        input_micro: 1_000_000,
        output_micro: 3_000_000,
        max_output: 8192,
        cached_micro: 250_000,
      },
      {
        upstream: "mock-openai",
        model: "org/model-v1",
        input_micro: 0,
        output_micro: 0,
        max_output: 4096,
      },
    ]);

    const csvUsd = [
      "model,input_usd,output_usd,max_output,upstream",
      "usd-model,2.50,10,16384,acme",
    ].join("\n");
    const resUsd = parsePriceOverrideImport(csvUsd);
    expect(resUsd.format).toBe("csv");
    expect(resUsd.errors).toEqual([]);
    expect(resUsd.overrides).toEqual([
      {
        upstream: "acme",
        model: "usd-model",
        input_micro: 2_500_000,
        output_micro: 10_000_000,
        max_output: 16384,
      },
    ]);
  });

  it("rejects empty input, malformed JSON, unknown columns, invalid rows, and duplicate targets", () => {
    expect(parsePriceOverrideImport("   ").errors[0]).toMatch(/paste|upload|empty/i);
    expect(parsePriceOverrideImport("{not json").errors[0]).toMatch(/invalid json/i);
    expect(parsePriceOverrideImport("[]").errors[0]).toMatch(/at least one/i);

    const dupJson = JSON.stringify([
      { model: "m1", input_micro: 10, output_micro: 20, max_output: 100 },
      { model: "m1", input_micro: 15, output_micro: 25, max_output: 100 },
    ]);
    expect(parsePriceOverrideImport(dupJson).errors[0]).toMatch(/duplicate/i);

    const badJsonFields = JSON.stringify([
      { model: "bad model", input_micro: -1, output_micro: 10.5, max_output: 0, extra: 1 },
    ]);
    const badJsonRes = parsePriceOverrideImport(badJsonFields);
    expect(badJsonRes.errors.length).toBeGreaterThanOrEqual(3);

    const badCsvCols = "model,input_micro,output_micro,max_output,unknown_col\nm1,1,2,3,4";
    expect(parsePriceOverrideImport(badCsvCols).errors[0]).toMatch(/unknown column/i);

    const badCsvRow = [
      "upstream,model,input_micro,output_micro,max_output",
      ",good,100,200,1024",
      ",bad,-5,200,0",
      "acme,good,100,200",
    ].join("\n");
    const badCsvRes = parsePriceOverrideImport(badCsvRow);
    expect(badCsvRes.errors.some((e) => e.includes("Row 3"))).toBe(true);
    expect(badCsvRes.errors.some((e) => e.includes("Row 4"))).toBe(true);
  });
});
