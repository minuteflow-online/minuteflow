import { describe, expect, it } from "vitest";
import { cleanVarianceReason, formatDurationMs, formatShare, timeVariance } from "./timeVariance";

const MIN = 60_000;

describe("timeVariance", () => {
  it("is null without an estimate", () => {
    expect(timeVariance(null, 10 * MIN)).toBeNull();
    expect(timeVariance(undefined, 10 * MIN)).toBeNull();
    expect(timeVariance(0, 10 * MIN)).toBeNull();
  });

  it("asks only when more than 10% over", () => {
    expect(timeVariance(60, 66 * MIN)!.overLimit).toBe(false); // exactly 10%
    expect(timeVariance(60, 67 * MIN)!.overLimit).toBe(true);
    expect(timeVariance(60, 30 * MIN)!.overLimit).toBe(false);
  });

  it("works out the difference and share", () => {
    const v = timeVariance(60, 80 * MIN)!;
    expect(v.diffMs).toBe(20 * MIN);
    expect(Math.round(v.share * 100)).toBe(33);
  });
});

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatDurationMs(80 * MIN)).toBe("1h 20m");
    expect(formatDurationMs(45 * MIN)).toBe("45m");
    expect(formatDurationMs(120 * MIN)).toBe("2h");
    expect(formatDurationMs(-5)).toBe("0m");
  });

  it("formats the share", () => {
    expect(formatShare(0.333)).toBe("+33%");
    expect(formatShare(-0.1)).toBe("\u221210%");
    expect(formatShare(0.001)).toBe("on estimate");
  });
});

describe("cleanVarianceReason", () => {
  it("trims, caps and drops empties", () => {
    expect(cleanVarianceReason("  client added a page ")).toBe("client added a page");
    expect(cleanVarianceReason("   ")).toBeNull();
    expect(cleanVarianceReason(42)).toBeNull();
    expect(cleanVarianceReason("x".repeat(1200))!.length).toBe(1000);
  });
});
