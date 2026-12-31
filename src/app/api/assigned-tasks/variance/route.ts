import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { hasAdminPermission } from "@/lib/adminPermissions";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { loadTaskVariances } from "@/lib/taskVarianceServer";

export const dynamic = "force-dynamic";

const MAX_IDS = 500;

/**
 * GET /api/assigned-tasks/variance?ids=1,2,3
 *
 * Estimate vs actual for many tasks at once — the Activity Log tag and the
 * Insights "Handling Time" section (scoring draft: the variance reason is
 * accessible in the Activity Log, Insights, submission and task). Same numbers
 * as the Submit window, from the same loader.
 *
 * Who sees what: staff with team-wide access get every task asked for; anyone
 * else only tasks they're an assignee of (others are silently left out).
 * Clients aren't on the client API allowlist, and are refused here too — the
 * draft doesn't put this in front of clients.
 *
 * Returns { variances: { [taskId]: TaskVarianceInfo } }.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, admin_permissions")
    .eq("id", user.id)
    .maybeSingle();
  if (!profile || profile.role === "client") return Response.json({ error: "Forbidden" }, { status: 403 });

  const raw = new URL(request.url).searchParams.get("ids") ?? "";
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ];
  if (ids.length === 0) return Response.json({ variances: {} });
  if (ids.length > MAX_IDS) return Response.json({ error: `At most ${MAX_IDS} tasks at a time` }, { status: 400 });

  const admin = createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let allowed = ids;
  if (!hasBroadAdminAccess(profile) && !hasAdminPermission(profile, "task_management")) {
    const { data: rows, error } = await admin
      .from("assigned_task_assignees")
      .select("assigned_task_id")
      .eq("va_id", user.id)
      .in("assigned_task_id", ids);
    if (error) return Response.json({ error: error.message }, { status: 500 });
    const mine = new Set((rows ?? []).map((r) => r.assigned_task_id as number));
    allowed = ids.filter((id) => mine.has(id));
  }

  try {
    const map = await loadTaskVariances(admin, allowed);
    return Response.json({ variances: Object.fromEntries(map) });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : "Couldn't load time variance" }, { status: 500 });
  }
}
