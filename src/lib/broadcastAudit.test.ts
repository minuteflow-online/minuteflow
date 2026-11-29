import { describe, expect, it } from "vitest";
import { describeEdit, recipientsLabel } from "./broadcastAudit";

describe("describeEdit", () => {
  const before = { title: "Offer", body: "<p>a</p>", category: "coaching_notes", pinned: false };
  const toMark = [{ type: "individual", value: "mark" }];
  const allVas = [{ type: "role", value: "va" }];

  it("records an audience change from one person to All VAs", () => {
    const d = describeEdit(before, { title: "Offer" }, toMark, allVas);
    expect(d.recipients).toEqual({ from: toMark, to: allVas });
    expect(d.changed).toBeUndefined();
  });

  it("records changed fields and flags the body without copying it", () => {
    const d = describeEdit(before, { title: "Offer v2", body: "<p>b</p>", pinned: false }, toMark, toMark);
    expect(d.changed).toEqual({ title: { from: "Offer", to: "Offer v2" } });
    expect(d.body_changed).toBe(true);
    expect(d.recipients).toBeUndefined();
  });

  it("ignores the same recipients in a different order", () => {
    const two = [...toMark, { type: "individual", value: "shem" }];
    expect(describeEdit(before, {}, two, [...two].reverse()).recipients).toBeUndefined();
  });
});

describe("recipientsLabel", () => {
  const names: Record<string, string> = { mark: "Mark", shem: "Shem" };
  it("names groups and people in plain words", () => {
    expect(recipientsLabel([{ type: "role", value: "va" }], (id) => names[id])).toBe("All VAs");
    expect(recipientsLabel([{ type: "all", value: "all" }], (id) => names[id])).toBe("Everyone");
    expect(
      recipientsLabel([{ type: "individual", value: "mark" }, { type: "individual", value: "shem" }], (id) => names[id])
    ).toBe("Mark, Shem");
    expect(recipientsLabel([{ type: "employment_type", value: "full_time" }], (id) => names[id])).toBe("Full time");
  });
});
