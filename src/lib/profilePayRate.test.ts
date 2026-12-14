import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parsePayRate, savePayRate } from "./profilePayRate";

describe("parsePayRate", () => {
  it("accepts numbers and numeric strings of 0 or more", () => {
    expect(parsePayRate(5)).toBe(5);
    expect(parsePayRate(0)).toBe(0);
    expect(parsePayRate(" 12.5 ")).toBe(12.5);
  });

  it("treats null and an empty string as clearing the amount", () => {
    expect(parsePayRate(null)).toBeNull();
    expect(parsePayRate("")).toBeNull();
  });

  it("rejects negatives, text and other types", () => {
    expect(parsePayRate(-1)).toBeUndefined();
    expect(parsePayRate("abc")).toBeUndefined();
    expect(parsePayRate(Number.NaN)).toBeUndefined();
    expect(parsePayRate(undefined)).toBeUndefined();
    expect(parsePayRate({})).toBeUndefined();
  });
});

describe("savePayRate", () => {
  function fakeClient(error: { message: string } | null) {
    const upsert = vi.fn().mockResolvedValue({ error });
    const from = vi.fn(() => ({ upsert }));
    return { client: { from } as unknown as SupabaseClient, from, upsert };
  }

  it("writes the private pay table, keyed by profile", async () => {
    const { client, from, upsert } = fakeClient(null);
    expect(await savePayRate(client, "p1", 7)).toBeNull();
    expect(from).toHaveBeenCalledWith("profile_pay_rates");
    expect(upsert.mock.calls[0][0]).toMatchObject({ profile_id: "p1", pay_rate: 7 });
    expect(upsert.mock.calls[0][1]).toEqual({ onConflict: "profile_id" });
  });

  it("returns the database error message", async () => {
    const { client } = fakeClient({ message: "nope" });
    expect(await savePayRate(client, "p1", null)).toBe("nope");
  });
});
