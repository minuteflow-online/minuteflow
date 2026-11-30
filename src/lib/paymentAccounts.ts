// Payment details (GCash / bank / PayPal) live in their own private table,
// profile_payment_accounts — not on profiles, which every staff member can
// read. The table's database rules let a person read and edit only their own
// row; finance-access staff (Founder/CEO, Accounting) can read and edit all.
// Server code using the service role (paystubs, invite signup, profile
// nudges) reads it directly.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { PaymentAccountDetails } from "@/types/database";

const TABLE = "profile_payment_accounts";

/** One person's payment details ({} when none, or when the viewer may not see them). */
export async function loadPaymentAccounts(
  sb: SupabaseClient,
  profileId: string
): Promise<PaymentAccountDetails> {
  const { data } = await sb
    .from(TABLE)
    .select("payment_accounts")
    .eq("profile_id", profileId)
    .maybeSingle();
  return ((data as { payment_accounts?: PaymentAccountDetails } | null)?.payment_accounts ?? {}) as PaymentAccountDetails;
}

/** Every row the caller is allowed to see, keyed by profile id. */
export async function loadAllPaymentAccounts(
  sb: SupabaseClient
): Promise<Map<string, PaymentAccountDetails>> {
  const { data } = await sb.from(TABLE).select("profile_id, payment_accounts");
  const map = new Map<string, PaymentAccountDetails>();
  for (const row of (data ?? []) as { profile_id: string; payment_accounts: PaymentAccountDetails }[]) {
    map.set(row.profile_id, row.payment_accounts ?? {});
  }
  return map;
}

/** Save (insert or replace) one person's payment details. */
export async function savePaymentAccounts(
  sb: SupabaseClient,
  profileId: string,
  accounts: PaymentAccountDetails | null
): Promise<{ error: string | null }> {
  const { error } = await sb.from(TABLE).upsert(
    { profile_id: profileId, payment_accounts: accounts ?? {}, updated_at: new Date().toISOString() },
    { onConflict: "profile_id" }
  );
  return { error: error?.message ?? null };
}
