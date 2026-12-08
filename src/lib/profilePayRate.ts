// A person's pay amount lives in its own private table, profile_pay_rates —
// not on profiles, which every staff member can read. Its database rules let a
// person read only their own row, and finance (has_financial_access: founder,
// CEO, Accounting specialist) read everyone's. Nobody writes it from the
// browser: pay is still edited on profiles.pay_rate, and a database trigger
// copies each change here (Stage 1). Server code using the service role reads
// it directly.
//
// Pay type (hourly/daily/monthly/per_task) and currency stay on profiles —
// they aren't sensitive on their own, and much of the app keys off them.

import type { SupabaseClient } from "@supabase/supabase-js";

const TABLE = "profile_pay_rates";

/** One person's pay amount — null when none is set, or the viewer may not see it. */
export async function loadPayRate(sb: SupabaseClient, profileId: string): Promise<number | null> {
  const { data } = await sb.from(TABLE).select("pay_rate").eq("profile_id", profileId).maybeSingle();
  const v = (data as { pay_rate: number | string | null } | null)?.pay_rate;
  return v == null ? null : Number(v);
}

/** Every pay amount the caller may see, keyed by profile id. */
export async function loadPayRates(sb: SupabaseClient): Promise<Map<string, number>> {
  const { data } = await sb.from(TABLE).select("profile_id, pay_rate");
  const map = new Map<string, number>();
  for (const row of (data ?? []) as { profile_id: string; pay_rate: number | string | null }[]) {
    if (row.pay_rate != null) map.set(row.profile_id, Number(row.pay_rate));
  }
  return map;
}

/**
 * Profile rows with pay_rate taken from the private table instead of profiles:
 * the real amount where the viewer may see it, null otherwise.
 */
export async function withPayRates<T extends { id: string }>(sb: SupabaseClient, rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  const rates = await loadPayRates(sb);
  return rows.map((r) => ({ ...r, pay_rate: rates.get(r.id) ?? null }));
}
