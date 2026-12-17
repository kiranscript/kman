import { describe, expect, it } from "vitest";
import { formatUsdTick, formatUsdTooltip } from "./UsageCharts.tsx";

describe("formatUsdTick", () => {
  it("formats spend without float noise", () => {
    expect(formatUsdTick(0)).toBe("$0");
    expect(formatUsdTick(0.0085)).toBe("$0.0085");
    expect(formatUsdTick(0.00851234)).toBe("$0.0085");
    expect(formatUsdTick(0.42)).toBe("$0.42");
    expect(formatUsdTick(0.025)).toBe("$0.025");
    expect(formatUsdTick(0.03)).toBe("$0.03");
    expect(formatUsdTick(12)).toBe("$12");
    expect(formatUsdTick(12.5)).toBe("$12.50");
    expect(formatUsdTick(1200)).toBe("$1.2k");
    expect(formatUsdTick(3000)).toBe("$3k");
  });
});

describe("formatUsdTooltip", () => {
  it("keeps sub-cent precision", () => {
    expect(formatUsdTooltip(0.0085)).toBe("$0.0085");
    expect(formatUsdTooltip(1.5)).toBe("$1.50");
    expect(formatUsdTooltip(0)).toBe("$0.00");
  });
});
