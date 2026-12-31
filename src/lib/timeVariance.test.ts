import { describe, expect, it } from "vitest";
import {
  cleanVarianceReason,
  formatDurationMs,
  formatShare,
  handlingBucket,
  summarizeHandlingTime,
  timeVariance,
  type TaskVarianceInfo,
} from "./timeVariance";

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

const info = (over: Partial<TaskVarianceInfo>): TaskVarianceInfo => ({
  plannedMinutes: 60,
  originalPlannedMinutes: 60,
  actualMs: 60 * 60_000,
  varianceReason: null,
  timed: true,
  ...over,
});

describe("handlingBucket", () => {
  it("sorts a task into its Handling Time bucket", () => {
    expect(handlingBucket(info({ timed: false, actualMs: 999 * 60_000 }))).toBe("untimed");
    expect(handlingBucket(info({ plannedMinutes: null }))).toBe("no_estimate");
    expect(handlingBucket(info({ actualMs: 66 * 60_000 }))).toBe("within"); // exactly 10% over is fine
    expect(handlingBucket(info({ actualMs: 67 * 60_000 }))).toBe("over_no_reason");
    expect(handlingBucket(info({ actualMs: 67 * 60_000, varianceReason: "  " }))).toBe("over_no_reason");
    expect(handlingBucket(info({ actualMs: 90 * 60_000, varianceReason: "client added pages" }))).toBe("over_reason");
  });
});

describe("summarizeHandlingTime", () => {
  it("counts each person+task once and skips untimed or unknown tasks", () => {
    const byTask = new Map<number, TaskVarianceInfo>([
      [1, info({ actualMs: 30 * 60_000 })],
      [2, info({ actualMs: 90 * 60_000 })],
      [3, info({ actualMs: 90 * 60_000, varianceReason: "scope grew" })],
      [4, info({ plannedMinutes: null })],
      [5, info({ timed: false })],
    ]);
    const { byUser, totals } = summarizeHandlingTime(
      [
        { userId: "a", taskId: 1 },
        { userId: "a", taskId: 2 },
        { userId: "a", taskId: 2 }, // resubmitted — still one task
        { userId: "b", taskId: 3 },
        { userId: "b", taskId: 4 },
        { userId: "b", taskId: 5 },
        { userId: "b", taskId: 99 },
      ],
      byTask
    );
    expect(byUser.get("a")).toEqual({ within: 1, overReason: 0, overNoReason: 1, noEstimate: 0 });
    expect(byUser.get("b")).toEqual({ within: 0, overReason: 1, overNoReason: 0, noEstimate: 1 });
    expect(totals).toEqual({ within: 1, overReason: 1, overNoReason: 1, noEstimate: 1 });
  });
});
