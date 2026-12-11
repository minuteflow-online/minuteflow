// Assigned tasks + their per-task to-dos, read directly from Supabase (RLS
// as the signed-in VA) rather than through /api/assigned-tasks — see the
// comment at the top of db.ts for why. This mirrors the exact select shape
// the API route uses for a VA (`vaSelectString` in
// src/app/api/assigned-tasks/route.ts) and AssignedTasksWidget's VA-visible
// status filter: on_queue, in_progress — NOT pending, NOT revision_needed.
// Both are deliberately excluded here, matching web exactly (Toni's call,
// 2026-10-07/08): a newly-assigned task is accepted on web, not here, and a
// sent-back task drops out of this list until it's back on_queue, moved
// there from the Needs Revision list on web's Assignment page — not a button
// in this app. Desktop used to show both as a separate Available tab +
// Rework button (PR #269, #252); both were removed to match.
//
// Reads bypass the API route; writes (status changes, submissions) go
// through it with a bearer token in place of the cookie session it normally
// authenticates with — see setAssignedTaskStatus below and submissions.ts.
// To-do edits aren't wired up here yet — see the desktop app's README.
import { query, ensureAuth } from "./db";
import { API_BASE } from "./config";

export type AssignedTaskStatus =
  | "pending"
  | "on_queue"
  | "in_progress"
  | "submitted"
  | "reviewing"
  | "revision_needed"
  | "approved"
  | "completed"
  | "paid"
  | "cancelled";

export interface TaskTodo {
  id: number;
  text: string;
  sort_order: number;
}

export interface AssignedTaskDetail {
  id: number;
  account: string | null;
  project: string | null;
  task_name: string;
  task_detail: string | null;
  task_notes: string | null;
  instructions: string | null;
  /** false means nobody reviews this task's submission — the evidence bar
   *  relaxes accordingly (see submissions.ts's submissionMeetsBar). Absent
   *  (null/undefined) is treated as true, same as web. */
  review_required: boolean | null;
  due_date: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  /** Non-null means this task is paid a flat rate per completion rather than
   *  hourly — a different, instant-log start flow the desktop app doesn't
   *  implement yet (see startTask.ts). */
  fixed_pay_task_id: number | null;
  /** The client team this task belongs to; null = the agency. */
  organization_id?: string | null;
  /** How many times this task has been sent back for rework — incremented
   *  server-side when the revision is issued, so the badge is already right
   *  when it arrives (see AssignedTasksWidget's updateStatus comment). */
  revision_count: number | null;
  /** Flat per-completion rate for fixed-pay tasks; null for hourly ones. */
  fixed_pay_tasks: { rate: number | null } | null;
  task_todos: TaskTodo[];
}

export interface VAAssignedTask {
  id: number;
  va_id: string;
  status: AssignedTaskStatus;
  log_id: number | null;
  notes: string | null;
  assigned_at: string;
  updated_at: string;
  /** Personal display order within a status group, set by dragging in
   *  TasksPanel — null until the VA has dragged this tile at least once.
   *  Mirrors AssignedTasksWidget.tsx's sort_order exactly. */
  sort_order: number | null;
  assigned_tasks: AssignedTaskDetail;
}

const VA_SELECT =
  "id,va_id,status,log_id,notes,assigned_at,updated_at,sort_order," +
  "assigned_tasks(id,account,project,task_name,task_detail,task_notes,instructions,review_required,due_date,archived_at,deleted_at,fixed_pay_task_id,organization_id,revision_count,fixed_pay_tasks(rate),task_todos(id,text,sort_order))";

const VA_VISIBLE_STATUSES: AssignedTaskStatus[] = ["on_queue", "in_progress"];

const STATUS_SORT_ORDER: Record<AssignedTaskStatus, number> = {
  pending: -1,
  on_queue: 0,
  in_progress: 1,
  submitted: 2,
  reviewing: 3,
  revision_needed: 4,
  approved: 5,
  completed: 6,
  paid: 7,
  cancelled: 8,
};

/** Mirrors AssignedTasksWidget.tsx's compareTasks: status group first, then
 *  each VA's own manual drag order within that group. A tile that's never
 *  been dragged (sort_order null) sorts after ones that have. */
function compareTasks(a: VAAssignedTask, b: VAAssignedTask): number {
  const statusDiff = (STATUS_SORT_ORDER[a.status] ?? 99) - (STATUS_SORT_ORDER[b.status] ?? 99);
  if (statusDiff !== 0) return statusDiff;
  const aOrder = a.sort_order ?? Number.MAX_SAFE_INTEGER;
  const bOrder = b.sort_order ?? Number.MAX_SAFE_INTEGER;
  return aOrder - bOrder;
}

function todoLabel(sortOrder: number): string {
  return `TD${sortOrder + 1}`;
}
export { todoLabel };

/** On-queue and in-progress tasks assigned to this VA, ordered the same way
 *  the web dashboard's Assigned Tasks widget shows them. */
export async function fetchAssignedTasks(userId: string): Promise<VAAssignedTask[]> {
  const statusList = VA_VISIBLE_STATUSES.join(",");
  const rows = await query<VAAssignedTask[]>("assigned_task_assignees", {
    filters: `va_id=eq.${userId}&status=in.(${statusList})&select=${VA_SELECT}`,
  });

  return rows
    .filter((t) => t.assigned_tasks && !t.assigned_tasks.archived_at && !t.assigned_tasks.deleted_at)
    .map((t) => ({
      ...t,
      assigned_tasks: {
        ...t.assigned_tasks,
        task_todos: [...(t.assigned_tasks.task_todos ?? [])].sort((a, b) => a.sort_order - b.sort_order),
      },
    }))
    .sort(compareTasks);
}

/**
 * Admin's "View as VA" (Toni's call, 2026-11-13) — the signed-in admin's own
 * RLS can't see another VA's rows directly, so unlike fetchAssignedTasks this
 * goes through /api/assigned-tasks?viewAsVa=, the same admin-gated,
 * service-role-backed route web's AssignedTasksWidget already uses for the
 * same picker. Its select string is a superset of VA_SELECT's fields, so the
 * shape lines up; filtered and sorted the same way fetchAssignedTasks is so
 * "view as" reads identically to that VA's own list.
 */
export async function fetchAssignedTasksForVa(targetVaId: string): Promise<VAAssignedTask[]> {
  const session = await ensureAuth();
  if (!session) return [];
  try {
    const res = await fetch(`${API_BASE}/api/assigned-tasks?viewAsVa=${targetVaId}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    if (!res.ok) return [];
    const data = await res.json();
    const rows: VAAssignedTask[] = Array.isArray(data.tasks) ? data.tasks : [];
    return rows
      .filter(
        (t) =>
          VA_VISIBLE_STATUSES.includes(t.status) &&
          t.assigned_tasks &&
          !t.assigned_tasks.archived_at &&
          !t.assigned_tasks.deleted_at
      )
      .map((t) => ({
        ...t,
        assigned_tasks: {
          ...t.assigned_tasks,
          task_todos: [...(t.assigned_tasks.task_todos ?? [])].sort((a, b) => a.sort_order - b.sort_order),
        },
      }))
      .sort(compareTasks);
  } catch {
    return [];
  }
}

/**
 * Persists a drag-to-reorder. Same endpoint AssignedTasksWidget's
 * persistOrder posts to, scoped server-side to the caller's own rows — see
 * that route's comment. `orderedIds` are assigned_task_assignees.id values
 * (task.id here), in the desired display order within one status group.
 */
export async function reorderAssignedTasks(orderedIds: number[]): Promise<boolean> {
  const session = await ensureAuth();
  if (!session) return false;

  try {
    const res = await fetch(`${API_BASE}/api/assigned-tasks/reorder`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ orderedIds }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Single write path for an assignee status change — mirrors
 * src/lib/assignedTaskStatus.ts exactly (same endpoint, same body shape), the
 * one difference being the bearer token this app has to send in place of a
 * browser cookie. PATCH /api/assigned-tasks/[id] accepts it now (see that
 * route's bearerToken handling) specifically so this stays the single path
 * both apps funnel through, rather than a second hand-rolled one that can
 * drift from it — that drift is exactly what the web app's own comment on
 * setAssignedTaskStatus warns caused bugs before.
 */
export async function setAssignedTaskStatus(params: {
  assignedTaskId: number;
  status: AssignedTaskStatus;
  vaId: string;
  logId?: number | null;
}): Promise<boolean> {
  const session = await ensureAuth();
  if (!session) return false;

  try {
    const body: Record<string, unknown> = { status: params.status, va_id: params.vaId };
    if (params.logId != null) body.log_id = params.logId;

    const res = await fetch(`${API_BASE}/api/assigned-tasks/${params.assignedTaskId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Mirrors web's src/lib/syncTaskDetailFromMemo.ts exactly (same endpoint,
 * same body, same "best-effort, the memo already saved either way"
 * reasoning) — Add Memo port, Toni's call, 2026-11-03. Bearer token in place
 * of the cookie session web authenticates with, same as setAssignedTaskStatus
 * above.
 */
export async function syncTaskDetailFromMemo(assignedTaskId: number | null | undefined, memo: string): Promise<void> {
  if (assignedTaskId == null) return;
  const trimmed = memo.trim();
  if (!trimmed) return;
  try {
    const session = await ensureAuth();
    if (!session) return;
    await fetch(`${API_BASE}/api/assigned-tasks/${assignedTaskId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ task_detail: trimmed }),
    });
  } catch {
    // Best-effort — the memo itself already saved on the log either way.
  }
}
