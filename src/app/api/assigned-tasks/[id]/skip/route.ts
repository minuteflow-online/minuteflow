import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { hasAdminPermission } from "@/lib/adminPermissions";
import { hasBroadAdminAccess } from "@/lib/financialAccess";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// Statuses an occurrence can still be skipped from: nothing has been worked or
// handed in yet. Anything later (in progress, submitted, approved…) is real
// work and has to go through the normal flow instead.
const SKIPPABLE = new Set(["unassigned", "pending", "on_queue"]);
const MAX_REASON = 500;

function serviceClient() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}

type TaskRow = {
  id: number;
  status: string;
  recurring_template_id: string | null;
  fixed_pay_task_id: number | null;
  deleted_at: string | null;
  skipped_at: string | null;
  skipped_by: string | null;
  assigned_task_assignees: Array<{ id: number; va_id: string; status: string }> | null;
};

async function loadContext(params: RouteContext["params"]) {
  const authClient = await createClient();
  const { data: { user } } = await authClient.auth.getUser();
  if (!user) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };

  const supabase = serviceClient();
  const { data: profile } = await supabase
    .from("profiles")
    .select("role, admin_permissions")
    .eq("id", user.id)
    .maybeSingle();
  if (!profile || profile.role === "client") {
    return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }

  const { id } = await params;
  const { data, error } = await supabase
    .from("assigned_tasks")
    .select("id, status, recurring_template_id, fixed_pay_task_id, deleted_at, skipped_at, skipped_by, assigned_task_assignees(id, va_id, status)")
    .eq("id", id)
    .maybeSingle();
  if (error) return { error: Response.json({ error: error.message }, { status: 500 }) };
  const task = data as TaskRow | null;
  if (!task || task.deleted_at) return { error: Response.json({ error: "Task not found" }, { status: 404 }) };

  const isAdmin = hasBroadAdminAccess(profile) || hasAdminPermission(profile, "task_management");
  const isAssignee = (task.assigned_task_assignees ?? []).some((a) => a.va_id === user.id);
  if (!isAdmin && !isAssignee) {
    return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { supabase, user, task, isAdmin };
}

/**
 * POST /api/assigned-tasks/[id]/skip  { reason }
 *
 * Marks one occurrence of a recurring task as skipped, with a reason (CoVAP
 * manual, Memo 03 "Recurring tasks"). The occurrence stays in the records as
 * cancelled + skipped_at/skipped_by/skip_reason, so the history stays honest,
 * and the recurring generator won't recreate it because the row still exists
 * for that date. The next occurrence carries on as normal.
 *
 * Who: an assignee of the task, or an admin. Time-based occurrences only, and
 * only before any work happened (no time logged, nothing submitted).
 */
export async function POST(request: Request, { params }: RouteContext) {
  const ctx = await loadContext(params);
  if ("error" in ctx) return ctx.error;
  const { supabase, user, task } = ctx;

  let reason = "";
  try {
    const body = await request.json();
    reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  } catch {
    // fall through to the empty-reason check
  }
  if (!reason) return Response.json({ error: "A reason is required to skip." }, { status: 400 });
  if (reason.length > MAX_REASON) {
    return Response.json({ error: `Keep the reason under ${MAX_REASON} characters.` }, { status: 400 });
  }

  if (!task.recurring_template_id) {
    return Response.json({ error: "Only a recurring task can be skipped." }, { status: 400 });
  }
  if (task.fixed_pay_task_id != null) {
    return Response.json({ error: "Output-based tasks can't be skipped yet." }, { status: 400 });
  }
  if (task.skipped_at) return Response.json({ error: "This task is already skipped." }, { status: 409 });

  const assignees = task.assigned_task_assignees ?? [];
  if (!SKIPPABLE.has(task.status) || assignees.some((a) => !SKIPPABLE.has(a.status))) {
    return Response.json(
      { error: "This task has already been started or submitted, so it can't be skipped." },
      { status: 409 }
    );
  }

  const { count, error: logError } = await supabase
    .from("time_logs")
    .select("id", { count: "exact", head: true })
    .eq("assigned_task_id", task.id)
    .is("deleted_at", null);
  if (logError) return Response.json({ error: logError.message }, { status: 500 });
  if ((count ?? 0) > 0) {
    return Response.json({ error: "Time is already logged on this task, so it can't be skipped." }, { status: 409 });
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from("assigned_tasks")
    .update({ status: "cancelled", skipped_at: now, skipped_by: user.id, skip_reason: reason, updated_at: now })
    .eq("id", task.id)
    .is("skipped_at", null)
    .select("id, status, skipped_at, skipped_by, skip_reason")
    .maybeSingle();
  if (updateError) return Response.json({ error: updateError.message }, { status: 500 });
  if (!updated) return Response.json({ error: "This task is already skipped." }, { status: 409 });

  if (assignees.length > 0) {
    const { error: assigneeError } = await supabase
      .from("assigned_task_assignees")
      .update({ status: "cancelled", updated_at: now })
      .eq("assigned_task_id", task.id);
    if (assigneeError) return Response.json({ error: assigneeError.message }, { status: 500 });
  }

  return Response.json({ task: updated });
}

/**
 * DELETE /api/assigned-tasks/[id]/skip
 *
 * Undoes a skip made by mistake: the occurrence goes back to Pending (to be
 * accepted again) and the skip fields are cleared. Admins, or whoever skipped it.
 */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const ctx = await loadContext(params);
  if ("error" in ctx) return ctx.error;
  const { supabase, user, task, isAdmin } = ctx;

  if (!task.skipped_at) return Response.json({ error: "This task isn't skipped." }, { status: 409 });
  if (!isAdmin && task.skipped_by !== user.id) {
    return Response.json({ error: "Only an admin or the person who skipped it can undo this." }, { status: 403 });
  }

  const now = new Date().toISOString();
  const hasAssignees = (task.assigned_task_assignees ?? []).length > 0;
  const { data: updated, error } = await supabase
    .from("assigned_tasks")
    .update({
      status: hasAssignees ? "pending" : "unassigned",
      skipped_at: null,
      skipped_by: null,
      skip_reason: null,
      updated_at: now,
    })
    .eq("id", task.id)
    .select("id, status, skipped_at, skipped_by, skip_reason")
    .maybeSingle();
  if (error) return Response.json({ error: error.message }, { status: 500 });

  if (hasAssignees) {
    const { error: assigneeError } = await supabase
      .from("assigned_task_assignees")
      .update({ status: "pending", updated_at: now })
      .eq("assigned_task_id", task.id);
    if (assigneeError) return Response.json({ error: assigneeError.message }, { status: 500 });
  }

  return Response.json({ task: updated });
}
