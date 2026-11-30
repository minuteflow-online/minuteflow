import { describe, expect, it } from "vitest";
import { answeredSubmission, reversalOf } from "./submissionThread";

const e = (id: number, message_type: string, created_at: string) => ({ id, message_type, created_at });

const thread = [
  e(1, "submission", "2026-11-10T15:00:00Z"),
  e(2, "revision", "2026-11-13T02:00:00Z"),
  e(3, "submission", "2026-11-13T20:00:00Z"),
  e(4, "comment", "2026-11-14T01:00:00Z"),
];

describe("answeredSubmission", () => {
  it("attaches a late revision request to the submission before it", () => {
    expect(answeredSubmission(thread, thread[1])?.id).toBe(1);
  });

  it("attaches a note to the newest submission before it", () => {
    expect(answeredSubmission(thread, thread[3])?.id).toBe(3);
  });

  it("a submission answers for itself", () => {
    expect(answeredSubmission(thread, thread[2])?.id).toBe(3);
  });

  it("a note before any submission goes to the first one", () => {
    const early = e(9, "comment", "2026-11-09T00:00:00Z");
    expect(answeredSubmission([...thread, early], early)?.id).toBe(1);
  });

  it("null when there's no submission", () => {
    const note = e(9, "comment", "2026-11-09T00:00:00Z");
    expect(answeredSubmission([note], note)).toBeNull();
  });
});

describe("reversalOf", () => {
  it("finds the reversal that undid the revision", () => {
    const rev = e(2, "revision", "2026-11-29T21:32:00Z");
    const items = [e(1, "submission", "2026-11-15T09:14:00Z"), rev, e(3, "revision_reversed", "2026-11-29T22:13:00Z"), e(4, "approval", "2026-11-29T22:14:00Z")];
    expect(reversalOf(items, rev)?.id).toBe(3);
  });
  it("is null when the revision was never reversed", () => {
    const rev = e(2, "revision", "2026-11-29T21:32:00Z");
    expect(reversalOf([e(1, "submission", "2026-11-15T09:14:00Z"), rev, e(3, "submission", "2026-11-30T09:00:00Z")], rev)).toBeNull();
  });
  it("doesn't claim a reversal that belongs to a newer revision", () => {
    const rev = e(2, "revision", "2026-11-20T10:00:00Z");
    const items = [rev, e(3, "submission", "2026-11-21T10:00:00Z"), e(4, "revision", "2026-11-22T10:00:00Z"), e(5, "revision_reversed", "2026-11-22T11:00:00Z")];
    expect(reversalOf(items, rev)).toBeNull();
  });
});
