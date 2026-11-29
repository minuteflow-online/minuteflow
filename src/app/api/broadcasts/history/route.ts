import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { adminCanSee } from "@/lib/broadcasts";
import { recipientsLabel, type EventDetails, type RecipientRow } from "@/lib/broadcastAudit";

export const dynamic = "force-dynamic";

/** GET ?id= → a broadcast's history, newest first, for admins who can see it. */
export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase.from("profiles").select("role, department").eq("id", user.id).single();
  if (!hasBroadAdminAccess(profile)) return Response.json({ error: "Forbidden" }, { status: 403 });

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id required" }, { status: 400 });

  const admin = createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: events, error } = await admin
    .from("broadcast_events")
    .select("id, user_id, action, details, created_at, broadcast_category, broadcast_author, broadcast_shared_with")
    .eq("broadcast_id", id)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return Response.json({ error: error.message }, { status: 500 });

  // Who may see it: the broadcast as it is now, or as last recorded if it was deleted.
  const { data: current } = await admin
    .from("broadcasts")
    .select("category, created_by, shared_with")
    .eq("id", id)
    .maybeSingle();
  const latest = events?.[0];
  const subject = current ?? {
    category: latest?.broadcast_category ?? "",
    created_by: latest?.broadcast_author ?? null,
    shared_with: latest?.broadcast_shared_with ?? [],
  };
  if (!adminCanSee(subject, user.id)) return Response.json({ error: "Broadcast not found" }, { status: 404 });

  // Names for whoever acted, and for anyone a recipient row names.
  const ids = new Set<string>();
  (events || []).forEach((e) => {
    if (e.user_id) ids.add(e.user_id);
    const d = (e.details ?? {}) as EventDetails;
    [...(d.recipients?.from ?? []), ...(d.recipients?.to ?? [])]
      .filter((r) => r.type === "individual")
      .forEach((r) => ids.add(r.value));
    const shared = d.changed?.shared_with;
    [shared?.from, shared?.to].forEach((v) => Array.isArray(v) && v.forEach((x) => typeof x === "string" && ids.add(x)));
  });
  const names = new Map<string, string>();
  if (ids.size) {
    const { data: people } = await admin.from("profiles").select("id, full_name, username").in("id", Array.from(ids));
    (people || []).forEach((p) => names.set(p.id, p.full_name || p.username || "Unknown"));
  }
  const nameOf = (uid: string) => names.get(uid) ?? "Unknown";

  const history = (events || []).map((e) => {
    const d = (e.details ?? {}) as EventDetails;
    const label = (rows?: RecipientRow[]) => (rows ? recipientsLabel(rows, nameOf) : null);
    const shared = d.changed?.shared_with;
    const sharedNames = (v: unknown) => (Array.isArray(v) ? v.map((x) => nameOf(String(x))) : []);
    return {
      id: e.id,
      action: e.action,
      created_at: e.created_at,
      actor: e.user_id ? nameOf(e.user_id) : "Automatic reminder",
      details: {
        ...d,
        ...(shared ? { changed: { ...d.changed, shared_with: { from: sharedNames(shared.from), to: sharedNames(shared.to) } } } : {}),
      },
      recipients_from: label(d.recipients?.from),
      recipients_to: label(d.recipients?.to),
    };
  });

  return Response.json({ history });
}
