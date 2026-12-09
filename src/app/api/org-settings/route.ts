import { createClient } from "@/lib/supabase/server";
import { hasAdminPanelAccess } from "@/lib/financialAccess";
import { serviceClient } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * GET /api/org-settings — the company settings row in full (tax ID, billing
 * email and info, address included) for admin-panel staff only. Everyone
 * else reads the non-sensitive columns straight from the table.
 */
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { data: me } = await supabase
    .from("profiles")
    .select("role, department")
    .eq("id", user.id)
    .single();
  if (!hasAdminPanelAccess(me)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { data, error } = await serviceClient()
    .from("organization_settings")
    .select("*")
    .limit(1)
    .maybeSingle();
  if (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
  return Response.json({ settings: data });
}
