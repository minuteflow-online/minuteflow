import { vaBoardScope } from "@/lib/clientAdminAccess";
import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

type TaskRow = {
  id: string;
  account: string | null;
  project: string | null;
  task_name: string;
  task_detail: string | null;
  task_notes: string | null;
  due_date: string | null;
  instructions: string | null;
  instructions_locked: boolean;
  created_at: string | null;
  updated_at: string | null;
  assigned_task_assignees: Array<{ id: string }>;
};

export async function POST(_request: Request, { params }: RouteContext) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department")
    .eq("id", user.id)
    .single();

  // "manager" role is only ever granted alongside department "IT" (see
  // "Add IT-department admin access with financials/rates locked out") for
  // staff who both administer AND do task work — same carve-out as
  // isAdminOrManager elsewhere, scoped to IT so a future non-working manager
  // role wouldn't accidentally inherit task-claiming rights.
  const canGrab = profile && (profile.role === "va" || profile.role === "admin" || (profile.role === "manager" && profile.department === "IT"));
  // Staff of any other role can still claim from a client team they've joined
  // and are working for now — checked below, once the task's org is known.
  if (!profile || profile.role === "client") {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;

  // Use service-role client to fetch the task — VAs can't read assigned_tasks
  // rows via the user client unless they're already an assignee (RLS), but
  // the whole point of grab is to claim an unassigned task they're NOT on yet.
  const adminSupabase = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  const { data: task, error: fetchError } = await adminSupabase
    .from("assigned_tasks")
    .select(
      "id, account, project, task_name, task_detail, task_notes, due_date, instructions, instructions_locked, created_at, updated_at, organization_id, assigned_task_assignees(id)"
    )
    .eq("id", id)
    .single();

  if (fetchError || !task) {
    return Response.json({ error: "Task not found" }, { status: 404 });
  }

  const typedTask = task as TaskRow;
  // Same rule as the open pool: an agency task is for agency VAs (never a
  // client-only VA), and a client org's task only for that org's members.
  const taskOrg = (task as { organization_id?: string | null }).organization_id ?? null;
  const scope = await vaBoardScope(adminSupabase, user.id);
  if (taskOrg ? !scope.orgIds.includes(taskOrg) : scope.clientOnly) {
    return Response.json({ error: "Task not found" }, { status: 404 });
  }
  if (!canGrab && !taskOrg) return Response.json({ error: "Forbidden" }, { status: 403 });
  if ((typedTask.assigned_task_assignees ?? []).length > 0) {
    return Response.json({ error: "Task already claimed" }, { status: 409 });
  }

  const { data: assignee, error: insertError } = await adminSupabase
    .from("assigned_task_assignees")
    .insert({
      assigned_task_id: typedTask.id,
      va_id: user.id,
      status: "on_queue",
    })
    .select("id, va_id, status, log_id, notes, assigned_at, updated_at")
    .single();

  if (insertError) {
    return Response.json({ error: insertError.message }, { status: 500 });
  }

  return Response.json({
    task: {
      ...typedTask,
      assigned_task_assignees: assignee ? [assignee] : [],
    },
  });
}
