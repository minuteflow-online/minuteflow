import { createClient } from "@/lib/supabase/server";
import { clientOnlyVaIds, serviceClient } from "@/lib/clientAdminAccess";
import { hasAdminPanelAccess } from "@/lib/financialAccess";

export const dynamic = "force-dynamic";

/**
 * GET /api/client-only-vas
 * VAs who joined MinuteFlow through a client's invite and work only for that
 * client. Agency staff screens use `ids` to leave them out of the team.
 * Admin-panel staff also get `vas`: who they are and which client teams
 * they're on, for the Client-only VAs list in Team Management.
 * Client logins get nothing here.
 */
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: me } = await supabase
    .from("profiles")
    .select("role, department, admin_permissions")
    .eq("id", user.id)
    .single();
  if (!me || me.role === "client") return Response.json({ error: "Forbidden" }, { status: 403 });

  const admin = serviceClient();
  const ids = await clientOnlyVaIds(admin);
  if (!hasAdminPanelAccess(me) || ids.length === 0) {
    return Response.json({ ids, vas: [] });
  }

  const [{ data: profiles }, { data: memberships }] = await Promise.all([
    admin.from("profiles").select("id, full_name, username, avatar_url, is_active, created_at").in("id", ids),
    admin
      .from("organization_members")
      .select("va_id, status, organizations(name)")
      .in("va_id", ids),
  ]);

  const teamsByVa = new Map<string, { name: string; status: string }[]>();
  for (const m of memberships ?? []) {
    const name = (m.organizations as unknown as { name?: string } | null)?.name ?? "Unknown team";
    const list = teamsByVa.get(m.va_id as string) ?? [];
    list.push({ name, status: m.status as string });
    teamsByVa.set(m.va_id as string, list);
  }

  const emails = new Map<string, string>();
  await Promise.all(
    ids.map(async (id) => {
      const { data } = await admin.auth.admin.getUserById(id);
      if (data?.user?.email) emails.set(id, data.user.email);
    })
  );

  const vas = (profiles ?? [])
    .map((p) => ({
      id: p.id as string,
      fullName: (p.full_name as string | null) ?? (p.username as string | null) ?? "Unnamed",
      avatarUrl: (p.avatar_url as string | null) ?? null,
      isActive: p.is_active !== false,
      joinedAt: p.created_at as string,
      email: emails.get(p.id as string) ?? null,
      teams: teamsByVa.get(p.id as string) ?? [],
    }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));

  return Response.json({ ids, vas });
}
