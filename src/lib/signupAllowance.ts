// Sign-ups are by invitation only. The database refuses a new account unless
// the email has an invitation, or our own server allowed it a moment earlier
// with this helper (public.handle_new_user checks public.signup_allowances).
// Without that check, anyone could call the auth sign-up endpoint directly with
// the public key, skip our pages, and land as a VA.
//
// Call this right before creating an account that has no invitation: a new
// client signing up, an admin adding a user, a client adding a VA. The row is
// private (service role only), single-use (the trigger deletes it), and
// expires within the hour if the account never gets created. A client_signup
// allowance makes the new profile a client, never a VA, so racing the server
// with a direct sign-up for the same email can't produce staff.
import type { SupabaseClient } from "@supabase/supabase-js";

export type SignupReason = "client_signup" | "admin_add_user" | "client_add_va";

/** Needs a service-role client. Returns false if the allowance couldn't be saved. */
export async function allowSignup(admin: SupabaseClient, email: string, reason: SignupReason): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const { error } = await admin.from("signup_allowances").upsert(
    {
      email: normalized,
      reason,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    },
    { onConflict: "email" }
  );
  return !error;
}
