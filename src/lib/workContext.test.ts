import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/clientAdminAccess", () => ({ serviceClient: vi.fn(), vaWorkScope: vi.fn() }));

import { buildWorkContext } from "./workContext";

const A = { id: "org-a", name: "Alpha Co" };
const B = { id: "org-b", name: "Beta Co" };
const base = { agencyName: "CoVAP", clientOnly: false, clients: [] as typeof A[], storedOrgId: null, taskRunning: false };

describe("buildWorkContext", () => {
  it("agency-only VA: one place, no switcher", () => {
    const c = buildWorkContext(base);
    expect(c.options).toEqual([{ id: null, name: "CoVAP" }]);
    expect(c.current).toEqual({ id: null, name: "CoVAP" });
    expect(c.canSwitch).toBe(false);
  });

  it("agency VA on a client team: agency first, defaults to the agency", () => {
    const c = buildWorkContext({ ...base, clients: [A] });
    expect(c.options.map((o) => o.id)).toEqual([null, "org-a"]);
    expect(c.current?.id).toBeNull();
    expect(c.canSwitch).toBe(true);
  });

  it("keeps the stored choice when it's still one of their places", () => {
    expect(buildWorkContext({ ...base, clients: [A, B], storedOrgId: "org-b" }).current).toEqual(B);
  });

  it("a stale choice (no longer on that team) falls back to the first place", () => {
    expect(buildWorkContext({ ...base, clients: [A], storedOrgId: "org-gone" }).current?.id).toBeNull();
  });

  it("client-only VA never gets the agency; with one client there's no switcher", () => {
    const one = buildWorkContext({ ...base, clientOnly: true, clients: [A] });
    expect(one.options).toEqual([A]);
    expect(one.current).toEqual(A);
    expect(one.canSwitch).toBe(false);
    const two = buildWorkContext({ ...base, clientOnly: true, clients: [A, B], storedOrgId: null });
    expect(two.current).toEqual(A);
    expect(two.canSwitch).toBe(true);
  });

  it("reports a running task", () => {
    expect(buildWorkContext({ ...base, taskRunning: true }).taskRunning).toBe(true);
  });
});
