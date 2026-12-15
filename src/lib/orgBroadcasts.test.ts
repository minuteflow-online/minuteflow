import { describe, expect, it } from "vitest";
import { ORG_BROADCAST_CATEGORIES, orgBroadcastPortalPath, parseOrgBroadcast } from "./orgBroadcasts";

describe("parseOrgBroadcast", () => {
  it("trims and keeps a valid post", () => {
    expect(parseOrgBroadcast({ title: " Hi ", body: " There ", link: " https://example.com ", category: "memo" })).toEqual({
      title: "Hi",
      body: "There",
      link: "https://example.com",
      category: "memo",
    });
  });

  it("treats a post with no type as an announcement", () => {
    expect(parseOrgBroadcast({ title: "Hi", body: "There" })).toMatchObject({ category: "announcement", link: null });
  });

  it("refuses missing text, unknown types and non-web links", () => {
    expect(parseOrgBroadcast(null)).toHaveProperty("error");
    expect(parseOrgBroadcast({ title: "Hi", body: " " })).toHaveProperty("error");
    expect(parseOrgBroadcast({ title: "Hi", body: "x", category: "payroll" })).toHaveProperty("error");
    expect(parseOrgBroadcast({ title: "Hi", body: "x", link: "javascript:alert(1)" })).toHaveProperty("error");
  });
});

describe("orgBroadcastPortalPath", () => {
  it("sends every type to a Portal tab that exists", () => {
    const tabs = new Set(["memos", "coaching_notes", "trainings", "jobs", "onboarding"]);
    for (const c of ORG_BROADCAST_CATEGORIES) {
      expect(tabs.has(orgBroadcastPortalPath(c).split("tab=")[1])).toBe(true);
    }
  });
});
