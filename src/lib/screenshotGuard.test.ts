import { describe, expect, it } from "vitest";
import { screenshotRefusal, type BoardScope } from "./screenshotGuard";

const now = new Date("2026-12-11T12:00:00Z");
const at = (iso: string) => new Date(iso);
const agency: BoardScope = { clientOnly: false, orgIds: [] };
const inClient: BoardScope = { clientOnly: true, orgIds: ["org-a"] };
const log = (over: Partial<{ user_id: string; start_time: string; end_time: string | null; organization_id: string | null }> = {}) => ({
  user_id: "va",
  start_time: "2026-12-11T10:00:00Z",
  end_time: null,
  organization_id: null,
  ...over,
});
const check = (l: ReturnType<typeof log> | null, capturedAt: Date, board = agency) =>
  screenshotRefusal({ log: l, userId: "va", capturedAt, now, board });

describe("screenshotRefusal", () => {
  it("accepts a shot of the VA's running agency task while working for the agency", () => {
    expect(check(log(), at("2026-12-11T11:00:00Z"))).toBeNull();
  });

  it("refuses a missing task or someone else's", () => {
    expect(check(null, now)).toBe("task not found");
    expect(check(log({ user_id: "other" }), now)).toBe("task belongs to someone else");
  });

  it("refuses a shot taken after the task ended (a stale task id), within a 2-minute grace", () => {
    const ended = log({ end_time: "2026-12-11T11:00:00Z" });
    expect(check(ended, at("2026-12-11T11:01:30Z"))).toBeNull();
    expect(check(ended, at("2026-12-11T11:05:00Z"))).toBe("taken after the task ended");
  });

  it("refuses a shot taken before the task started", () => {
    expect(check(log(), at("2026-12-11T09:50:00Z"))).toBe("taken before the task started");
  });

  it("accepts a late upload from a queue when it was taken while the task ran", () => {
    expect(check(log({ end_time: "2026-12-11T11:00:00Z" }), at("2026-12-11T10:30:00Z"))).toBeNull();
  });

  it("refuses a running task from another place than 'Working for'", () => {
    expect(check(log({ organization_id: "org-a" }), now, agency)).toBe("task isn't in the place the VA is working for");
    expect(check(log(), now, inClient)).toBe("task isn't in the place the VA is working for");
    expect(check(log({ organization_id: "org-b" }), now, inClient)).toBe("task isn't in the place the VA is working for");
    expect(check(log({ organization_id: "org-a" }), now, inClient)).toBeNull();
  });

  it("an ended task is judged by its time window, not today's pick", () => {
    expect(check(log({ organization_id: "org-a", end_time: "2026-12-11T11:00:00Z" }), at("2026-12-11T10:30:00Z"), agency)).toBeNull();
  });
});
