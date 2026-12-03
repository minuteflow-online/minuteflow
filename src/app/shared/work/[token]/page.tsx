import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { createClient } from "@supabase/supabase-js";
import { isValidWorkShareToken } from "@/lib/workShareLink";
import SharedWorkView, { type SharedPerson, type SharedProject, type SharedSubtask } from "@/components/SharedWorkView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Objectives & Operations — MinuteFlow",
  robots: { index: false, follow: false },
};

// Read-only external view of every Objective/Operation and its subtasks.
// Deliberately selects only what's safe to show outside the app: names,
// client detail (the title the in-app checklist shows), statuses, dates,
// accounts, project tags and assignee names/photos — no rates, instructions,
// internal notes or links.
type AssignedRow = {
  id: number;
  task_name: string;
  status: string;
  account: string | null;
  project: string | null;
  project_id: string;
  task_detail: string | null;
  start_date: string | null;
  due_date: string | null;
  recurring_template_id: string | null;
  fixed_pay_task_id: number | null;
  assigned_task_assignees: Array<{ va_id: string; status: string | null }> | null;
};

type FixedPayRow = {
  id: number;
  task_name: string;
  status: string;
  account: string | null;
  project: string | null;
  project_id: string;
  task_detail: string | null;
  start_date: string | null;
  due_date: string | null;
  assigned_to: string | null;
  claimed_by: string | null;
};

// Same rule as lib/subtaskStatusColumns' boardStatus: the assignee-level
// status is what review actions write, so it wins when everyone agrees.
function effectiveStatus(taskStatus: string, assignees: Array<{ status: string | null }>): string {
  if (taskStatus === "paid" || taskStatus === "cancelled") return taskStatus;
  const statuses = assignees.map((a) => a.status).filter((s): s is string => Boolean(s));
  if (statuses.length === 0) return taskStatus;
  if (statuses.includes("revision_needed")) return "revision_needed";
  return statuses.every((s) => s === statuses[0]) ? statuses[0] : taskStatus;
}

export default async function SharedWorkPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await params;
  if (!isValidWorkShareToken(token)) notFound();

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // PostgREST caps a response at 1000 rows, so page through.
  async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build(from, from + 999);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as T[];
      out.push(...rows);
      if (rows.length < 1000) return out;
    }
  }

  const [projects, assigned, fixedPay] = await Promise.all([
    fetchAll<SharedProject>((from, to) =>
      supabase
        .from("projects")
        .select("id, name, account, kind, status, is_active, target_date, start_date, parent_project_id, linked_objective_id")
        // Agency projects only — a client organization's own objectives and
        // operations are theirs, same scope as the admin view in /api/projects.
        .is("organization_id", null)
        .order("sort_order", { ascending: true, nullsFirst: false })
        .order("created_at", { ascending: false })
        .range(from, to)
    ),
    fetchAll<AssignedRow>((from, to) =>
      supabase
        .from("assigned_tasks")
        .select("id, task_name, task_detail, status, account, project, project_id, start_date, due_date, recurring_template_id, fixed_pay_task_id, assigned_task_assignees(va_id, status)")
        .not("project_id", "is", null)
        .is("archived_at", null)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .range(from, to)
    ),
    fetchAll<FixedPayRow>((from, to) =>
      supabase
        .from("fixed_pay_tasks")
        .select("id, task_name, task_detail, status, account, project, project_id, start_date, due_date, assigned_to, claimed_by")
        .not("project_id", "is", null)
        .eq("is_active", true)
        .is("archived_at", null)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .range(from, to)
    ),
  ]);

  // Only subtasks under one of the agency projects above.
  const projectIds = new Set(projects.map((p) => p.id));
  const subtasks: SharedSubtask[] = assigned.filter((t) => projectIds.has(t.project_id)).map((t) => {
    const assignees = t.assigned_task_assignees ?? [];
    return {
      key: `a${t.id}`,
      name: t.task_name,
      detail: t.task_detail,
      status: effectiveStatus(t.status, assignees),
      account: t.account,
      project: t.project,
      projectId: t.project_id,
      startDate: t.start_date,
      dueDate: t.due_date,
      recurring: Boolean(t.recurring_template_id),
      vaIds: assignees.map((a) => a.va_id),
    };
  });

  // A claimed Output Based task is mirrored into assigned_tasks
  // (fixed_pay_task_id), and the mirror carries the real status and
  // assignees — so only show fixed-pay rows that have no mirror.
  const mirrored = new Set(assigned.map((t) => t.fixed_pay_task_id).filter((id): id is number => id != null));
  for (const t of fixedPay) {
    if (mirrored.has(t.id) || !projectIds.has(t.project_id)) continue;
    const va = t.claimed_by ?? t.assigned_to;
    subtasks.push({
      key: `f${t.id}`,
      name: t.task_name,
      detail: t.task_detail,
      status: t.status,
      account: t.account,
      project: t.project,
      projectId: t.project_id,
      startDate: t.start_date,
      dueDate: t.due_date,
      recurring: false,
      vaIds: va ? [va] : [],
    });
  }

  const vaIds = [...new Set(subtasks.flatMap((s) => s.vaIds))];
  const people: Record<string, SharedPerson> = {};
  for (let i = 0; i < vaIds.length; i += 200) {
    const { data } = await supabase.from("profiles").select("id, full_name, username, avatar_url").in("id", vaIds.slice(i, i + 200));
    for (const p of data ?? []) people[p.id] = { name: p.full_name || p.username || "Unknown", avatar: p.avatar_url ?? null };
  }

  const sp = await searchParams;
  const initialFilters: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string") initialFilters[k] = v;

  return <SharedWorkView projects={projects} subtasks={subtasks} people={people} initialFilters={initialFilters} />;
}
