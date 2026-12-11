import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Whether an auth account already uses this email (case-insensitive).
 *
 * auth.admin.listUsers() returns one page — 50 accounts unless told
 * otherwise — so a bare call only ever searched the first page and silently
 * missed everyone after it. This walks every page. Same approach the client
 * invite routes already use (organization-invites, client-admin/team/admins).
 *
 * Throws if Supabase can't list accounts, so a caller never mistakes
 * "couldn't check" for "no such account".
 */
export async function authEmailExists(admin: SupabaseClient, email: string): Promise<boolean> {
  const target = email.trim().toLowerCase();
  const perPage = 1000;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data?.users ?? [];
    if (users.some((u) => u.email?.toLowerCase() === target)) return true;
    if (users.length < perPage) return false;
  }
  return false;
}
