import { createClient } from "@/lib/supabase/server";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { canAccessProject, filterAccessibleProjectIds, serviceClient } from "@/lib/projectAccess";

export const dynamic = "force-dynamic";

// Keeps each .in() list short enough for the request URL.
const CHUNK = 200;
// Supabase returns at most 1000 rows per request, so time logs are paged.
const PAGE = 1000;

type LogRow = {
  id: number;
  assigned_task_id: number | null;
  user_id: string | null;
  full_name: string | null;
  duration_ms: number | null;
};

/**
 * GET /api/projects/time-summary?projectId=X
 *
 * Total tracked time for an Objective/Operation and its sub-objectives
 * (CoVAP manual, Appendix B MF02/MF03). Time logs are tied to tasks through
 * time_logs.assigned_task_id, and tasks to the objective through project_id.
 * Each time log is counted once, so the total never double counts.
 *
 * Who sees what: anyone who can open the objective gets the total and the
 * per-task breakdown. The per-person breakdown is for admins only, so a VA
 * doesn't get a view of a teammate's hours from here.
 *
 * Left out: deleted logs, logs still running (no duration yet) and manual
 * entries an admin denied.
 */
export async function GET(request: Request) {
  const authClient = await createClient();
  const { data: { user } } = await authClient.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const projectId = new URL(request.url).searchParams.get("projectId")?.trim();
  if (!projectId) return Response.json({ error: "projectId is required" }, { status: 400 });

  const supabase = serviceClient();
  const { data: profile } = await supabase
    .from("profiles")
    .select("role, organization_id")
    .eq("id", user.id)
    .maybeSingle();

  if (!(await canAccessProject(supabase, profile, user.id, projectId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  // The objective plus every sub-objective under it, kept to the ones this
  // caller can open.
  const branch = [projectId];
  let frontier = [projectId];
  while (frontier.length > 0 && branch.length < 500) {
    const { data: children, error } = await supabase
      .from("projects")
      .select("id")
      .in("parent_project_id", frontier);
    if (error) return Response.json({ error: error.message }, { status: 500 });
    frontier = (children ?? []).map((c) => c.id as string).filter((id) => !branch.includes(id));
    branch.push(...frontier);
  }
  const projectIds = await filterAccessibleProjectIds(supabase, profile, user.id, branch);

  const { data: tasks, error: taskError } = await supabase
    .from("assigned_tasks")
    .select("id, task_name, project_id")
    .in("project_id", projectIds)
    .is("deleted_at", null);
  if (taskError) return Response.json({ error: taskError.message }, { status: 500 });

  const taskName = new Map<number, string>();
  for (const t of tasks ?? []) taskName.set(t.id as number, (t.task_name as string) || "Untitled task");
  const taskIds = [...taskName.keys()];

  const logs = new Map<number, LogRow>();
  for (let i = 0; i < taskIds.length; i += CHUNK) {
    const ids = taskIds.slice(i, i + CHUNK);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("time_logs")
        .select("id, assigned_task_id, user_id, full_name, duration_ms")
        .in("assigned_task_id", ids)
        .is("deleted_at", null)
        .not("end_time", "is", null)
        .or("manual_status.is.null,manual_status.neq.denied")
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) return Response.json({ error: error.message }, { status: 500 });
      for (const row of (data ?? []) as LogRow[]) logs.set(row.id, row);
      if (!data || data.length < PAGE) break;
    }
  }

  let totalMs = 0;
  const byTask = new Map<number, number>();
  const byPerson = new Map<string, { name: string; ms: number }>();
  for (const log of logs.values()) {
    const ms = Math.max(0, Number(log.duration_ms) || 0);
    if (ms === 0 || log.assigned_task_id == null) continue;
    totalMs += ms;
    byTask.set(log.assigned_task_id, (byTask.get(log.assigned_task_id) ?? 0) + ms);
    const key = log.user_id ?? "unknown";
    const person = byPerson.get(key) ?? { name: log.full_name || "Unknown", ms: 0 };
    person.ms += ms;
    byPerson.set(key, person);
  }

  const tasksOut = [...byTask.entries()]
    .map(([taskId, ms]) => ({ taskId, name: taskName.get(taskId) ?? "Untitled task", ms }))
    .sort((a, b) => b.ms - a.ms);
  const peopleOut = hasBroadAdminAccess(profile)
    ? [...byPerson.entries()]
        .map(([userId, p]) => ({ userId, name: p.name, ms: p.ms }))
        .sort((a, b) => b.ms - a.ms)
    : null;

  return Response.json({ totalMs, logCount: logs.size, byTask: tasksOut, byPerson: peopleOut });
}
