// Contact details (phone, address, emergency contact, birthday) live in their
// own private table, profile_private_info — not on profiles, which every staff
// member can read. Its database rules let a person read and edit only their own
// row; admins (is_admin_or_manager) can read and edit everyone's. Server code
// using the service role (birthday greetings, profile reminders) reads it
// directly.

import type { SupabaseClient } from "@supabase/supabase-js";

export type PrivateInfo = {
  phone: string | null;
  address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  birthday: string | null;
};

const TABLE = "profile_private_info";
const COLUMNS = "phone, address, emergency_contact_name, emergency_contact_phone, birthday";

export const EMPTY_PRIVATE_INFO: PrivateInfo = {
  phone: null,
  address: null,
  emergency_contact_name: null,
  emergency_contact_phone: null,
  birthday: null,
};

/** One person's contact details (all null when none, or when the viewer may not see them). */
export async function loadPrivateInfo(sb: SupabaseClient, profileId: string): Promise<PrivateInfo> {
  const { data } = await sb.from(TABLE).select(COLUMNS).eq("profile_id", profileId).maybeSingle();
  return { ...EMPTY_PRIVATE_INFO, ...((data as Partial<PrivateInfo> | null) ?? {}) };
}

/** Every row the caller may see, keyed by profile id. */
export async function loadAllPrivateInfo(sb: SupabaseClient): Promise<Map<string, PrivateInfo>> {
  const { data } = await sb.from(TABLE).select(`profile_id, ${COLUMNS}`);
  const map = new Map<string, PrivateInfo>();
  for (const row of (data ?? []) as (PrivateInfo & { profile_id: string })[]) {
    const { profile_id, ...info } = row;
    map.set(profile_id, info);
  }
  return map;
}

/** Save (insert or replace) one person's contact details. */
export async function savePrivateInfo(
  sb: SupabaseClient,
  profileId: string,
  info: PrivateInfo
): Promise<{ error: string | null }> {
  const { error } = await sb
    .from(TABLE)
    .upsert({ profile_id: profileId, ...info, updated_at: new Date().toISOString() }, { onConflict: "profile_id" });
  return { error: error?.message ?? null };
}
