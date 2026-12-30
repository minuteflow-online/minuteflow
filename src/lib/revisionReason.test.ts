import { describe, expect, it } from "vitest";
import { addWorkingDays, defaultReturnBy, isRevisionReason, REVISION_REASONS } from "./revisionReason";

const EST = "America/New_York";

describe("defaultReturnBy", () => {
  it("is the next day on a weekday", () => {
    // Tue Dec 29 2026, 10:00 EST
    const now = new Date("2026-12-29T15:00:00Z");
    expect(defaultReturnBy(now, EST).toISOString()).toBe("2026-12-30T15:00:00.000Z");
  });

  it("skips the weekend from a Friday", () => {
    // Fri Jan 1 2027, 16:00 EST -> Mon Jan 4
    const now = new Date("2027-01-01T21:00:00Z");
    expect(defaultReturnBy(now, EST).toISOString()).toBe("2027-01-04T21:00:00.000Z");
  });

  it("lands on Monday from a Saturday or Sunday", () => {
    expect(defaultReturnBy(new Date("2027-01-02T15:00:00Z"), EST).toISOString()).toBe("2027-01-04T15:00:00.000Z");
    expect(defaultReturnBy(new Date("2027-01-03T15:00:00Z"), EST).toISOString()).toBe("2027-01-04T15:00:00.000Z");
  });

  it("judges the weekday in the org's timezone, not UTC", () => {
    // Fri Jan 1 2027 at 22:00 EST is already Saturday in UTC — still a Friday request.
    const now = new Date("2027-01-02T03:00:00Z");
    expect(defaultReturnBy(now, EST).toISOString()).toBe("2027-01-05T03:00:00.000Z");
  });

  it("counts several working days", () => {
    expect(addWorkingDays(new Date("2026-12-31T15:00:00Z"), 3, EST).toISOString()).toBe("2027-01-05T15:00:00.000Z");
  });
});

describe("isRevisionReason", () => {
  it("accepts the four picked reasons and incomplete", () => {
    for (const r of REVISION_REASONS) expect(isRevisionReason(r)).toBe(true);
    expect(isRevisionReason("incomplete")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isRevisionReason("typo")).toBe(false);
    expect(isRevisionReason("")).toBe(false);
    expect(isRevisionReason(null)).toBe(false);
    expect(isRevisionReason("toString")).toBe(false);
  });
});
