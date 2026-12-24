import { serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createClient as createAdminClient, type SupabaseClient } from "@supabase/supabase-js";
import type { FixedPayTaskWithClaimer } from "@/types/database";
import { normalizePosition } from "@/types/database";
import { hasAdminPermission } from "@/lib/adminPermissions";
import { filterAccessibleProjectIds } from "@/lib/projectAccess";

export const dynamic = "force-dynamic";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const TASK_STATUSES = new Set(["open", "pending", "on_queue", "in_progress", "submitted", "revision_needed", "completed", "cancelled", "paid"]);
// Statuses a VA may set on their own claimed task. Revision Needed, Completed,
// Cancelled, and Paid are review/payroll actions — admin only.
const VA_EDITABLE_STATUSES = new Set(["open", "pending", "on_queue", "in_progress", "submitted"]);
const TASK_SELECT =
  "id, task_name, account, category, project, project_id, rate, is_active, archived_at, deleted_at, task_detail, task_notes, link, instructions, instructions_locked, status, start_date, due_date, end_date, planned_minutes, review_required, paid_manually, paid_at, assigned_to, assigned_by, claimed_by, claimed_at, created_by, created_at, updated_at, projects(id, name)";

type ProfileSummary = { id: string; full_name: string; username: string; pay_currency: string | null };

async function getAuthedProfile() {
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) as Response };
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("role, position, pay_rate_type, can_see_available_tasks, admin_permissions")
    .eq("id", user.id)
    .single();

  if (error) {
    return { error: Response.json({ error: error.message }, { status: 500 }) as Response };
  }

  return {
    supabase,
    userId: user.id,
    role: profile?.role ?? null,
    position: profile?.position ?? null,
    payRateType: profile?.pay_rate_type ?? null,
    canSeeAvailableTasks: Boolean(profile?.can_see_available_tasks),
    isPermitted:
      profile?.role === "admin" || profile?.role === "manager" || hasAdminPermission(profile, "task_management"),
  };
}

function makeAdminClient() {
  return createAdminClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function normalizeText(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function parseRate(value: unknown): number | null {
  if (value === undefined) return null;
  if (value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

// Fixed-pay tasks store start_date/due_date as plain dates (no time-of-day),
// so this normalizes to YYYY-MM-DD rather than a full ISO timestamp.
function normalizeDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

// How long the task takes when it doesn't need a particular time. Stored as
// whole minutes, same as assigned_tasks.planned_minutes; anything absent, zero
// or unparseable clears it rather than storing a bogus 0-minute estimate.
function normalizePlannedMinutes(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const minutes = Math.round(Number(value));
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return minutes;
}

function matchesTaskView(
  task: { is_active?: boolean | null; archived_at?: string | null; deleted_at?: string | null },
  view: string | null
) {
  if (view === "archived") return Boolean(task.archived_at) && !task.deleted_at;
  if (view === "trash") return Boolean(task.deleted_at);
  if (view === "inactive") return !task.is_active && !task.archived_at && !task.deleted_at;
  if (view === "active") return Boolean(task.is_active) && !task.archived_at && !task.deleted_at;
  // No view requested: same default the sibling assigned-tasks route uses —
  // hide archived/deleted rather than returning everything. A caller that
  // forgets ?view=active (VAProjectsTab.tsx's Output Based subtasks did)
  // otherwise gets trashed tasks back forever, no matter how many times the
  // page is refreshed, since there was nothing here to ever exclude them.
  return !task.archived_at && !task.deleted_at;
}
async function hydrateTaskProfiles(client: Pick<SupabaseClient, "from">, rows: FixedPayTaskWithClaimer[]) {
  const profileIds = [...new Set(rows.flatMap((row) => [row.claimed_by, row.assigned_to, row.assigned_by, row.created_by]).filter((id): id is string => Boolean(id)))];
  let profileMap: Record<string, ProfileSummary> = {};

  if (profileIds.length > 0) {
    const { data: profiles } = await client
      .from("profiles")
      .select("id, full_name, username, pay_currency")
      .in("id", profileIds);

    profileMap = Object.fromEntries((profiles ?? []).map((profile: ProfileSummary) => [profile.id, profile]));
  }

  return rows.map((row) => ({
    ...row,
    assigned_by_profile: row.assigned_by ? profileMap[row.assigned_by] ?? null : null,
    claimed_by_profile: row.claimed_by ? profileMap[row.claimed_by] ?? null : null,
    assigned_to_profile: row.assigned_to ? profileMap[row.assigned_to] ?? null : null,
    created_by_profile: row.created_by ? profileMap[row.created_by] ?? null : null,
  }));
}

export async function GET(request: Request) {
  const auth = await getAuthedProfile();
  if ("error" in auth) return auth.error;

  const { supabase, userId, isPermitted } = auth;
  const { searchParams } = new URL(request.url);
  const view = searchParams.get("view");
  // Output-based work linked to an Objective or Operation, for the Subtasks
  // card on that page. Without this the link was saved and then invisible —
  // that card only ever read assigned_tasks.
  const projectId = searchParams.get("projectId");
  // Comma-separated for a whole branch (this objective + its sub-objectives) —
  // a single id is just a one-element list, so every existing caller keeps
  // working unchanged.
  const requestedProjectIds = projectId ? projectId.split(",").map((s) => s.trim()).filter(Boolean) : null;
  // Keep only the ids this caller actually has a reason to see (owns the
  // project, or was granted access via project_va_access) — same rule as
  // Message Board/Docs & Files. Without it, any project id here fell
  // straight into the admin-client branch below, rate included.
  const projectIdList = requestedProjectIds && requestedProjectIds.length > 0
    ? await filterAccessibleProjectIds(makeAdminClient(), { role: auth.role }, userId, requestedProjectIds)
    : null;
  // Ids were supplied but none survived the access check — say so plainly
  // rather than falling through to the no-project-id path below, which would
  // otherwise quietly answer with this caller's own unrelated task pool.
  if (requestedProjectIds && requestedProjectIds.length > 0 && projectIdList!.length === 0) {
    return Response.json({ tasks: [] });
  }

  // A request scoped to a project (the Output Based section of an
  // Operation/Objective's Subtasks Checklist, in VAProjectsTab.tsx) is asking
  // for that project's whole output-based list — the same team-wide
  // visibility the time-based subtask list already has there — not the
  // personal claim pool. Treat it like the permitted path below rather than
  // narrowing to "my own claimed tasks", which otherwise left a VA looking
  // at an empty "Output Based" section for work a teammate had claimed.
  const scopedToProject = Boolean(projectIdList && projectIdList.length > 0);

  // Output-based work is the agency's: a VA working in a client team right
  // now (client switcher) or a client-only VA gets no agency pool.
  // Started now, checked just before the list is used — the list read below
  // runs at the same time instead of waiting for it.
  const clientOnlyPromise =
    !isPermitted && !scopedToProject ? vaBoardScope(serviceClient(), userId).then((s) => s.clientOnly) : Promise.resolve(false);

  // Permission-granted plain VAs don't pass the DB's is_admin_or_manager()
  // RLS check (role stays "va"), so read via the service-role client once
  // the app-layer check above has already cleared the caller. No-op for
  // real admins/managers. A project-scoped read needs the same bypass, for
  // the reason above.
  const readClient = (isPermitted || scopedToProject) ? makeAdminClient() : supabase;

  let listQuery = readClient
    .from("fixed_pay_tasks")
    .select(TASK_SELECT)
    .order("created_at", { ascending: false });
  if (projectIdList && projectIdList.length > 0) listQuery = listQuery.in("project_id", projectIdList);

  const [clientOnly, { data, error }] = await Promise.all([clientOnlyPromise, listQuery]);
  if (clientOnly) {
    return Response.json({ tasks: [] });
  }

  if (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }

  const rawRows = (data ?? []) as unknown as FixedPayTaskWithClaimer[];

  // Claiming a fixed_pay_task mirrors it into assigned_tasks (fixed_pay_task_id
  // links back), and the submit/review flow only ever writes status there —
  // fixed_pay_tasks.status is never touched again, so it's permanently stuck
  // at whatever it was when the row was created (almost always "open"). The
  // mirror is the real status once one exists; fall back to the native
  // column for tasks that were never claimed (no mirror row to read).
  //
  // Reads the *assignee*-level status (assigned_task_assignees), not
  // assigned_tasks.status itself — that task-level column is left stale
  // when a reviewer issues a revision from the admin side (same gap
  // api/submissions/route.ts's reviewState comment calls out), so a task an
  // admin sent back for revision was showing as "Submitted" here, with no
  // way for the VA to find it via Needs Revision. The assignee row is what
  // every review action, admin-issued or not, reliably writes to.
  const claimedIds = rawRows.filter((t) => t.claimed_by).map((t) => t.id);
  // The mirror's own id — submissions are keyed on assigned_tasks.id, so the
  // task form needs it to show the submission thread for an output-based task.
  let mirrorIdByTaskId: Record<string | number, number> = {};
  // Names and mirror rows don't depend on each other: read them side by side.
  const [hydrated, mirrorRes] = await Promise.all([
    hydrateTaskProfiles(readClient, rawRows),
    claimedIds.length > 0
      ? readClient
          .from("assigned_tasks")
          .select("id, fixed_pay_task_id, status, revision_count, assigned_task_assignees(va_id, status)")
          .in("fixed_pay_task_id", claimedIds)
      : Promise.resolve({ data: null }),
  ]);
  let rows = hydrated;
  if (claimedIds.length > 0) {
    const mirrorRows = mirrorRes.data;
    mirrorIdByTaskId = Object.fromEntries(
      ((mirrorRows ?? []) as unknown as Array<{ id: number; fixed_pay_task_id: string | number }>).map((r) => [r.fixed_pay_task_id, r.id])
    );
    const claimedById = Object.fromEntries(rows.map((t) => [t.id, t.claimed_by]));
    // Same R badge the time-based table shows, next to the same mirrored
    // status above — a VA sent back for revision should see the count here
    // too, not just on the dashboard they no longer rework from.
    const revisionCountByTaskId = Object.fromEntries(
      ((mirrorRows ?? []) as unknown as Array<{ fixed_pay_task_id: string | number; revision_count: number | null }>).map(
        (r) => [r.fixed_pay_task_id, r.revision_count ?? 0]
      )
    );
    const statusByTaskId = Object.fromEntries(
      (
        (mirrorRows ?? []) as unknown as Array<{
          fixed_pay_task_id: string | number;
          status: string;
          assigned_task_assignees: Array<{ va_id: string; status: string }>;
        }>
      ).map((r) => {
        const claimerId = claimedById[r.fixed_pay_task_id];
        const assigneeStatus = r.assigned_task_assignees.find((a) => a.va_id === claimerId)?.status;
        return [r.fixed_pay_task_id, assigneeStatus ?? r.status];
      })
    );
    rows = rows.map((t) => ({
      ...t,
      ...(statusByTaskId[t.id] ? { status: statusByTaskId[t.id] as FixedPayTaskWithClaimer["status"] } : {}),
      revision_count: revisionCountByTaskId[t.id] ?? 0,
    }));
  }

  if (!isPermitted && !scopedToProject) {
    // Pool tasks (unclaimed) stay gated to "active" — a VA shouldn't be
    // offered an inactive/archived/trashed task to grab. But a VA's own
    // claimed tasks ("mine") must NOT be gated the same way: once a task
    // moves out of "active" (submitted for review, later archived, etc.)
    // it would otherwise vanish from the response entirely, and the
    // client's Submitted/Inactive/Archived/Trash tabs would have nothing
    // to show even though those tabs exist precisely for this.
    const unclaimed = rows.filter((task) => matchesTaskView(task, "active") && !task.claimed_by);
    const mine = rows.filter((task) => task.claimed_by === userId);

    // Their assigned_tasks ids were already read with the mirror rows above
    // (same client, so the same rows are visible) — no second lookup.
    const atMap = mirrorIdByTaskId;

    return Response.json({
      tasks: [
        ...unclaimed.map((t) => ({ ...t, claimed_by_me: false, assigned_task_id: null })),
        ...mine.map((t) => ({ ...t, claimed_by_me: true, assigned_task_id: atMap[t.id] ?? null })),
      ],
    });
  }

  const filteredRows = rows.filter((task) => matchesTaskView(task, view));

  return Response.json({
    tasks: filteredRows.map((t) => ({ ...t, claimed_by_me: t.claimed_by === userId, assigned_task_id: mirrorIdByTaskId[t.id] ?? null })),
  });
}

export async function POST(request: Request) {
  const auth = await getAuthedProfile();
  if ("error" in auth) return auth.error;

  const { role, userId, position, payRateType, canSeeAvailableTasks, isPermitted: isAdminOrManager } = auth;
  // VAs who see the fixed-pay pool may create tasks into it: Output Based/fixed-pay
  // VAs, or hourly VAs with the hybrid "Avail. Tasks" toggle on.
  const isEligibleVa =
    role === "va" &&
    (normalizePosition(position) === "Output Based" || payRateType === "per_task" || canSeeAvailableTasks);
  if (!isAdminOrManager && !isEligibleVa) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!isAdminOrManager && (await vaBoardScope(serviceClient(), userId)).clientOnly) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = await request.json();
  const taskName = String(body.task_name ?? "").trim();
  // Rate is optional — a task created without one is worth 0 until it's set.
  const rate = parseRate(body.rate) ?? 0;
  // Admin-created tasks default to the open pool (anyone can grab). A VA
  // creating their own task is auto-claimed below, so "open" here is just
  // the row's resting status until they move it themselves.
  const status = isAdminOrManager && body.status !== undefined ? String(body.status) : "open";

  if (!taskName) {
    return Response.json({ error: "task_name is required" }, { status: 400 });
  }
  if (!TASK_STATUSES.has(status)) {
    return Response.json({ error: "status is invalid" }, { status: 400 });
  }

  const admin = makeAdminClient();
  // A VA creating a task for themselves shouldn't have to grab it from the
  // open pool afterward — claim it immediately, same as hitting "Grab".
  const autoClaim = isEligibleVa && !isAdminOrManager;
  const now = new Date().toISOString();

  const { data, error } = await admin
    .from("fixed_pay_tasks")
    .insert({
      task_name: taskName,
      account: normalizeText(body.account),
      category: normalizeText(body.category),
      review_required: Boolean(body.review_required),
      project: normalizeText(body.project),
      project_id: normalizeText(body.project_id),
      rate,
      archived_at: null,
      deleted_at: null,
      task_detail: normalizeText(body.task_detail),
      task_notes: normalizeText(body.task_notes),
      link: normalizeText(body.link),
      instructions: normalizeText(body.instructions),
      instructions_locked: body.instructions_locked === true,
      status,
      start_date: normalizeDate(body.start_date),
      due_date: normalizeDate(body.due_date),
      end_date: normalizeDate(body.end_date),
      planned_minutes: normalizePlannedMinutes(body.planned_minutes),
      assigned_to: isAdminOrManager ? normalizeText(body.assigned_to) : null,
      // Unlike assigned_to (who does the work — admin-routed only), assigned_by
      // is a record of who handed the VA the work, so an eligible VA creating
      // their own task may set it too (e.g. logging a task Toni assigned
      // verbally). Reaching this line already means isAdminOrManager || isEligibleVa.
      assigned_by: normalizeText(body.assigned_by),
      is_active: isAdminOrManager ? body.is_active !== false : true,
      created_by: userId,
      claimed_by: autoClaim ? userId : null,
      claimed_at: autoClaim ? now : null,
    })
    .select(TASK_SELECT)
    .single();

  if (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }

  // The mirror row's id, handed back so a VA can submit work straight from the
  // create form instead of finding the task on their dashboard first.
  let assignedTaskId: number | null = null;

  if (autoClaim) {
    const { data: assignedTask, error: assignedTaskError } = await admin
      .from("assigned_tasks")
      .insert({
        account: data.account,
        // Real objective now that fixed_pay_tasks carries one; category was
        // standing in for it before the column existed.
        project: data.project ?? data.category,
        project_id: data.project_id,
        category: data.category,
        task_name: data.task_name,
        task_detail: data.task_detail,
        task_notes: data.task_notes,
        due_date: data.due_date,
        review_required: data.review_required,
        created_by: userId,
        fixed_pay_task_id: data.id,
      })
      .select("id")
      .single();

    if (assignedTaskError || !assignedTask) {
      await admin.from("fixed_pay_tasks").update({ claimed_by: null, claimed_at: null }).eq("id", data.id);
      return Response.json({ error: assignedTaskError?.message || "Unable to create assigned task" }, { status: 500 });
    }

    const { error: assigneeError } = await admin
      .from("assigned_task_assignees")
      .insert({
        assigned_task_id: assignedTask.id,
        va_id: userId,
        status: "on_queue",
      });

    if (assigneeError) {
      await admin.from("assigned_tasks").delete().eq("id", assignedTask.id);
      await admin.from("fixed_pay_tasks").update({ claimed_by: null, claimed_at: null }).eq("id", data.id);
      return Response.json({ error: assigneeError.message || "Unable to create task assignment" }, { status: 500 });
    }

    assignedTaskId = assignedTask.id;
  }

  const [task] = await hydrateTaskProfiles(admin, [data as unknown as FixedPayTaskWithClaimer]);
  return Response.json({ task, assigned_task_id: assignedTaskId }, { status: 201 });
}
