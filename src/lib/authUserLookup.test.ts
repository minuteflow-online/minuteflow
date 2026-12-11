import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authEmailExists } from "./authUserLookup";

/** A stand-in admin client holding `total` accounts, user{i}@x.com, paged like Supabase. */
function adminWith(total: number, defaultPerPage = 50) {
  const listUsers = vi.fn(async (opts?: { page?: number; perPage?: number }) => {
    const perPage = opts?.perPage ?? defaultPerPage;
    const page = opts?.page ?? 1;
    const start = (page - 1) * perPage;
    const users = Array.from({ length: Math.max(0, Math.min(perPage, total - start)) }, (_, i) => ({
      id: String(start + i),
      email: `user${start + i}@x.com`,
    }));
    return { data: { users }, error: null };
  });
  return { admin: { auth: { admin: { listUsers } } } as unknown as SupabaseClient, listUsers };
}

describe("authEmailExists", () => {
  it("finds an account past the first 50 (the bug: a bare listUsers() only saw page one)", async () => {
    const { admin } = adminWith(120);
    expect(await authEmailExists(admin, "user99@x.com")).toBe(true);
  });

  it("walks more than one page of 1000", async () => {
    const { admin, listUsers } = adminWith(2500);
    expect(await authEmailExists(admin, "user2400@x.com")).toBe(true);
    expect(listUsers).toHaveBeenCalledTimes(3);
  });

  it("ignores case and spaces", async () => {
    const { admin } = adminWith(10);
    expect(await authEmailExists(admin, "  USER3@X.com ")).toBe(true);
  });

  it("says no for an email nobody has, and stops at the last page", async () => {
    const { admin, listUsers } = adminWith(30);
    expect(await authEmailExists(admin, "new.va@x.com")).toBe(false);
    expect(listUsers).toHaveBeenCalledTimes(1);
  });

  it("throws when accounts can't be listed, rather than answering no", async () => {
    const admin = {
      auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: new Error("boom") }) } },
    } as unknown as SupabaseClient;
    await expect(authEmailExists(admin, "a@x.com")).rejects.toThrow("boom");
  });
});
