import { createClient } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/clientAdminAccess";
import { getWorkContext } from "@/lib/workContext";
import { getStaffPlace, placePeopleIds } from "@/lib/workPlaceServer";

export const dynamic = "force-dynamic";

/** The signed-in person (never a client login), or a Response to return.
 *  Takes the browser's cookie, or a Bearer token from the desktop app, which
 *  has no cookies (same fallback as /api/project-messages). */
async function caller(request: Request): Promise<{ userId: string } | Response> {
  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || undefined;
  const supabase = await createClient(bearerToken);
  const {
    data: { user },
  } = await supabase.auth.getUser(bearerToken);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { data: me } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!me || me.role === "client") return Response.json({ error: "Forbidden" }, { status: 403 });
  return { userId: user.id };
}

/**
 * GET /api/work-context — where the caller is working now and where else they
 * can switch to. Also `place` (the filter staff screens apply, see
 * workPlace.ts) and `peopleIds` (that client team's active members, or null
 * at the agency), so a screen gets everything it needs in one call.
 */
export async function GET(request: Request) {
  const who = await caller(request);
  if (who instanceof Response) return who;
  const admin = serviceClient();
  const [ctx, place] = await Promise.all([getWorkContext(admin, who.userId), getStaffPlace(admin, who.userId)]);
  return Response.json({ ...ctx, place, peopleIds: await placePeopleIds(admin, place) });
}

/**
 * POST /api/work-context — switch to another place.
 * Body: { organizationId: string | null } (null = the agency).
 * Refused while a task or break is running, so time never carries from one
 * client to another: they finish or stop it first.
 */
export async function POST(request: Request) {
  const who = await caller(request);
  if (who instanceof Response) return who;

  const body = (await request.json().catch(() => ({}))) as { organizationId?: unknown };
  const target = body.organizationId === null ? null : typeof body.organizationId === "string" ? body.organizationId : undefined;
  if (target === undefined) return Response.json({ error: "organizationId (or null) is required" }, { status: 400 });

  const admin = serviceClient();
  const ctx = await getWorkContext(admin, who.userId);
  if (!ctx.options.some((o) => o.id === target)) {
    return Response.json({ error: "You can't switch to that team." }, { status: 403 });
  }
  if (ctx.current?.id === target) return Response.json(ctx);
  if (ctx.taskRunning) {
    return Response.json(
      { error: "Finish or stop your current task first, then switch.", code: "task_running" },
      { status: 409 }
    );
  }

  // One sessions row per person (unique user_id); create it if they've never clocked in.
  const { data: existing } = await admin.from("sessions").select("id").eq("user_id", who.userId).maybeSingle();
  const { error } = existing
    ? await admin.from("sessions").update({ active_org_id: target }).eq("user_id", who.userId)
    : await admin.from("sessions").insert({ user_id: who.userId, active_org_id: target, clocked_in: false });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  return Response.json(await getWorkContext(admin, who.userId));
}
