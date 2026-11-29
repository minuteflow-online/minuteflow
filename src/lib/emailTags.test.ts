import { describe, expect, it } from "vitest";
import { BROADCAST_EMAIL_TAG, tagValue } from "./emailTags";

describe("tagValue", () => {
  it("reads a tag sent as a list or as an object", () => {
    expect(tagValue([{ name: BROADCAST_EMAIL_TAG, value: "b1" }], BROADCAST_EMAIL_TAG)).toBe("b1");
    expect(tagValue({ [BROADCAST_EMAIL_TAG]: "b2" }, BROADCAST_EMAIL_TAG)).toBe("b2");
  });

  it("is null when the tag is missing or empty", () => {
    expect(tagValue(undefined, BROADCAST_EMAIL_TAG)).toBeNull();
    expect(tagValue([{ name: "other", value: "x" }], BROADCAST_EMAIL_TAG)).toBeNull();
    expect(tagValue({ [BROADCAST_EMAIL_TAG]: "" }, BROADCAST_EMAIL_TAG)).toBeNull();
  });
});
