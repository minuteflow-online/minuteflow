import { activeCoadminOrgId, serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";
import { filterToPlace } from "@/lib/workPlace";
import { getStaffPlace } from "@/lib/workPlaceServer";
import { createClient } from "@/lib/supabase/server";
import { notifyTaskAssigned } from "@/lib/taskAssigned";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { hasAdminPermission } from "@/lib/adminPermissions";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { filterAccessibleProjectIds } from "@/lib/projectAccess";
import { weeklyBudgetRejectionForAssignees } from "@/lib/scheduleBudget";

export const dynamic = "force-dynamic";

type AssignedTaskStatus =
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

type AssigneeRow = {
  id: string;
  va_id: string;
  status: AssignedTaskStatus;
  log_id: number | null;
  notes: string | null;
  assigned_at: string | null;
  updated_at: string | null;
  // Supabase returns the joined relation as an array even for a single row
  profiles?: { id: string; full_name: string; username: string }[] | null;
};

type TaskRow = {
  id: string;
  account: string | null;
  project: string | null;
  task_name: string;
  task_detail: string | null;
  task_notes: string | null;
  due_date: string | null;
  start_date: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  created_by: string | null;
  created_by_profile?: { id: string; full_name: string; username: string } | null;
  created_at: string | null;
  updated_at: string | null;
  assigned_task_assignees: AssigneeRow[];
};

function matchesTaskView(
  task: { archived_at?: string | null; deleted_at?: string | null },
  view: string | null
) {
  if (view === "archived") return Boolean(task.archived_at) && !task.deleted_at;
  if (view === "trash") return Boolean(task.deleted_at);
  return !task.archived_at && !task.deleted_at;
}

/**
 * GET /api/assigned-tasks
 *
 * Admin/manager: all assigned_tasks with their assignees (each assignee
 *   includes profile: { id, full_name, username }).
 *   ?vaId=<uuid>     → filter to tasks assigned to that VA (admin only)
 *   ?status=<status> → filter assignees by status
 *
 * VA: only assigned_task_assignees rows where va_id = auth.uid(),
 *   joined with the parent assigned_tasks row.
 *   ?status=<status> → filter by own assignee status
 */
export async function GET(request: Request) {
  // The desktop app has no browser cookies to present (it signs in directly
  // against Supabase Auth — see desktop/src/lib/db.ts), so its "View as VA"
  // request authenticates via bearer token instead, same pattern as PATCH
  // /api/assigned-tasks/[id]. A web request never sends this header, so its
  // cookie-based auth is unaffected. See the createClient() doc comment for
  // why getUser() also needs the token passed explicitly.
  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || undefined;
  const supabase = await createClient(bearerToken);
  const {
    data: { user },
  } = await supabase.auth.getUser(bearerToken);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, admin_permissions, organization_id")
    .eq("id", user.id)
    .single();

  const { searchParams } = new URL(request.url);
  const vaIdParam = searchParams.get("vaId");
  const statusParam = searchParams.get("status") as AssignedTaskStatus | null;
  const viewParam = searchParams.get("view");
  const selfOnly = searchParams.get("selfOnly") === "true";
  const unassignedOnly = searchParams.get("unassigned") === "true";
  const asReviewer = searchParams.get("asReviewer") === "true";
  const projectIdParam = searchParams.get("projectId");
  // Comma-separated for a whole branch (this objective + its sub-objectives) —
  // a single id is just a one-element list, so every existing caller keeps
  // working unchanged.
  const projectIdList = projectIdParam ? projectIdParam.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const viewAsVaParam = searchParams.get("viewAsVa");

  const assigneeSelect =
    "id, va_id, status, log_id, notes, accuracy_score, assigned_at, updated_at, sort_order, instructions, instructions_locked";
  const taskSelect =
    `id, account, project, project_id, parent_task_id, pay_type, category, task_name, task_detail, task_notes, link, due_date, due_time, start_date, end_date, start_time, end_time, planned_minutes, archived_at, deleted_at, created_by, created_at, updated_at, status, paid_manually, assigned_by, instructions, instructions_locked, review_required, review_required_locked, revision_count, organization_id, fixed_pay_task_id, recurring_template_id, spawned_template_id, skipped_at, skipped_by, skip_reason, fixed_pay_tasks(rate), assigned_by_profile:profiles!assigned_tasks_assigned_by_fkey(id, full_name, username), projects(id, name, kind), task_todos(id, text, sort_order),
         assigned_task_assignees(${assigneeSelect})`;

  const formatAdminTaskRows = async (data: Array<Record<string, unknown>>) => {
    const allVaIds = [
      ...new Set(
        data.flatMap((t) => [
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ...((t as any).assigned_task_assignees ?? []).map((a: AssigneeRow) => a.va_id),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (t as any).created_by,
        ])
      ),
    ].filter((id): id is string => Boolean(id));
    let profilesMap: Record<string, { id: string; full_name: string; username: string }> = {};
    if (allVaIds.length > 0) {
      const { data: profiles } = await supabase
        .from("profiles")
        .select("id, full_name, username")
        .in("id", allVaIds);
      profilesMap = Object.fromEntries((profiles ?? []).map((p) => [p.id, p]));
    }

    return data.map((task) => ({
      ...task,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      created_by_profile: (task as any).created_by ? profilesMap[(task as any).created_by] ?? null : null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assigned_task_assignees: ((task as any).assigned_task_assignees ?? []).map((a: AssigneeRow) => ({
        ...a,
        profiles: profilesMap[a.va_id] ?? null,
      })),
    })) as unknown as TaskRow[];
  };

  const serviceRoleClient = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  // A client (employer) account: everything below is limited to their own
  // org's tasks — they must never see the agency's pool or anyone else's work.
  const clientOrgId =
    profile?.role === "client" && profile.organization_id ? (profile.organization_id as string) : null;

  if (unassignedOnly) {
    // Use service-role client so VAs can read the open task pool.
    // RLS on assigned_tasks only lets VAs see tasks they're already assigned to,
    // which means unassigned tasks (no assignees yet) would return empty for VAs.
    const poolQuery = serviceRoleClient.from("assigned_tasks").select(taskSelect);
    // Agency staff get agency tasks only — a client org's unassigned work stays
    // with that org (Neil, 2026-11-25: client work never mixes into agency views).
    // A VA also sees the pools of the client orgs they're an active member of,
    // and a client-only VA sees only those — never the agency's pool.
    let scopedPool;
    if (clientOrgId) {
      scopedPool = poolQuery.eq("organization_id", clientOrgId);
    } else {
      const scope = await vaBoardScope(serviceRoleClient, user.id);
      if (scope.clientOnly) {
        if (scope.orgIds.length === 0) return Response.json({ tasks: [] });
        scopedPool = poolQuery.in("organization_id", scope.orgIds);
      } else if (scope.orgIds.length > 0) {
        scopedPool = poolQuery.or(`organization_id.is.null,organization_id.in.(${scope.orgIds.join(",")})`);
      } else {
        scopedPool = poolQuery.is("organization_id", null);
      }
    }
    const { data, error } = await scopedPool.order(
      "created_at",
      { ascending: false }
    );

    if (error) return Response.json({ error: error.message }, { status: 500 });

    const result = await formatAdminTaskRows((data ?? []).filter((task) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const assignees = ((task as any).assigned_task_assignees ?? []) as AssigneeRow[];
      return assignees.length === 0;
    }));

    return Response.json({ tasks: result.filter((task) => matchesTaskView(task, viewParam)) });
  }

  if (asReviewer) {
    // Fetch all tasks this admin assigned — filter on the assignee level,
    // not the task level, because VAs update assigned_task_assignees.status,
    // not assigned_tasks.status.
    // A client reviews everything their org assigned, whichever co-admin
    // assigned it — never anything outside their org.
    const isClientReviewer = profile?.role === "client" && Boolean(profile.organization_id);
    const reviewerQuery = serviceRoleClient.from("assigned_tasks").select(taskSelect);
    const { data, error } = await (isClientReviewer
      ? reviewerQuery.eq("organization_id", profile!.organization_id as string)
      : reviewerQuery.eq("assigned_by", user.id)
    ).order("created_at", { ascending: false });

    if (error) return Response.json({ error: error.message }, { status: 500 });

    const reviewerRows = await formatAdminTaskRows(data ?? []);

    // Keep only tasks that have at least one assignee with status "submitted",
    // and narrow each task's assignee list to only the submitted ones.
    const submittedTasks = reviewerRows
      .map((task) => ({
        ...task,
        assigned_task_assignees: task.assigned_task_assignees.filter(
          (a) => a.status === "submitted"
        ),
      }))
      .filter((task) => task.assigned_task_assignees.length > 0)
      .filter((task) => matchesTaskView(task, viewParam));

    return Response.json({ tasks: submittedTasks });
  }

  // Permission-granted plain VAs get the same task-management access as an
  // admin/manager here, without touching role or RLS — see adminPermissions.ts.
  // hasBroadAdminAccess (not a hand-rolled role check) so this stays correct
  // for coordinator/specialist/ceo/founder too, not just admin/manager — see
  // the isPermittedPost comment below for the bug this shape used to hide.
  const isPermitted = hasBroadAdminAccess(profile) || hasAdminPermission(profile, "task_management");

  // A client may view (read-only) one of their own org's VAs — narrower than
  // isPermitted on purpose: this never grants task-management access, only
  // the same "View as VA" read the admin gets, and only for a VA actually in
  // their organization_members roster.
  let isClientViewingOwnVa = false;
  if (!isPermitted && viewAsVaParam && profile?.role === "client" && profile.organization_id) {
    const { data: membership } = await serviceRoleClient
      .from("organization_members")
      .select("id")
      .eq("organization_id", profile.organization_id)
      .eq("va_id", viewAsVaParam)
      .eq("status", "active")
      .maybeSingle();
    isClientViewingOwnVa = Boolean(membership);
  }

  // One task by id, in the admin row format — what the ?task= deep link from
  // Submissions needs. Every other list here is scoped (your own work, or the
  // reviewer queue of what is still sitting at "submitted"), so a link to an
  // approved task, or to work someone else assigned, matched nothing and left
  // the reader on an unfiltered list to hunt through.
  const taskIdParam = searchParams.get("taskId");
  if (taskIdParam) {
    const { data, error } = await serviceRoleClient
      .from("assigned_tasks")
      .select(taskSelect)
      .eq("id", taskIdParam)
      .limit(1);
    if (error) return Response.json({ error: error.message }, { status: 500 });

    const rows = await formatAdminTaskRows(data ?? []);
    const task = rows[0];
    if (!task) return Response.json({ tasks: [] });

    const assignees = (task.assigned_task_assignees ?? []) as Array<{ va_id: string | null }>;
    const mine =
      assignees.some((a) => a.va_id === user.id) ||
      (task as { assigned_by?: string | null }).assigned_by === user.id;
    if (!isPermitted) {
      if (!mine) return Response.json({ error: "Forbidden" }, { status: 403 });
    } else if ((task as { organization_id?: string | null }).organization_id && !mine) {
      // A client org's task is not part of the agency's views.
      return Response.json({ tasks: [] });
    }

    return Response.json({ tasks: [task] });
  }

  // VA fetching subtasks for a specific project: return tasks in admin-compatible format
  // so VAProjectsTab gets the same structure as admin's ProjectsManager.
  // The default VA path queries assigned_task_assignees (a different structure) and
  // ignores projectIdParam entirely — this special case bypasses that.
  if (!isPermitted && !selfOnly && projectIdList && projectIdList.length > 0) {
    // Keep only the ids this VA actually has a reason to see (owns the
    // project, or was granted access via project_va_access) — the same rule
    // Message Board and Docs & Files already apply. Without it, any project
    // id here returned that project's tasks in full, rate included.
    const accessibleIds = await filterAccessibleProjectIds(serviceRoleClient, profile, user.id, projectIdList);
    if (accessibleIds.length === 0) return Response.json({ tasks: [] });

    const { data, error } = await serviceRoleClient
      .from("assigned_tasks")
      .select(taskSelect)
      .in("project_id", accessibleIds)
      .order("created_at", { ascending: false });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    const result = await formatAdminTaskRows(data ?? []);
    return Response.json({ tasks: result.filter((task) => matchesTaskView(task, viewParam)) });
  }

  // Used by both viewAsVa (admin impersonation) and the VA self-query below.
  const vaSelectString = `id, va_id, status, log_id, notes, accuracy_score, assigned_at, updated_at, sort_order,
     assigned_tasks(id, account, project, project_id, parent_task_id, category, recurring_template_id, spawned_template_id, task_name, task_detail, task_notes, link, due_date, due_time, start_date, end_date, start_time, end_time, planned_minutes, archived_at, deleted_at, created_by, created_at, updated_at, status, paid_manually, assigned_by, instructions, instructions_locked, review_required, review_required_locked, revision_count, organization_id, fixed_pay_task_id, skipped_at, skipped_by, skip_reason, fixed_pay_tasks(rate), projects(id, name, kind), task_todos(id, text, sort_order))`;

  if ((isPermitted || isClientViewingOwnVa) && viewAsVaParam) {
    // Admin viewing a specific VA's task list — bypass RLS with serviceRoleClient
    // so we see exactly what that VA sees (no collaborative tasks included).
    let assigneeQuery = serviceRoleClient
      .from("assigned_task_assignees")
      .select(vaSelectString)
      .eq("va_id", viewAsVaParam)
      .order("assigned_at", { ascending: false });

    if (statusParam) {
      assigneeQuery = assigneeQuery.eq("status", statusParam);
    }

    const { data: vaAssigneeData, error: vaAssigneeError } = await assigneeQuery;
    if (vaAssigneeError) {
      return Response.json({ error: vaAssigneeError.message }, { status: 500 });
    }

    const vaAssignedByIds = [
      ...new Set(
        (vaAssigneeData ?? [])
          .flatMap((row) => [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (row as any).assigned_tasks?.assigned_by as string | null | undefined,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (row as any).assigned_tasks?.created_by as string | null | undefined,
          ])
          .filter((id): id is string => Boolean(id))
      ),
    ];

    let vaAssignorMap: Record<string, { id: string; full_name: string; username: string }> = {};
    if (vaAssignedByIds.length > 0) {
      const { data: vaAssignors } = await serviceRoleClient
        .from("profiles")
        .select("id, full_name, username")
        .in("id", vaAssignedByIds);
      vaAssignorMap = Object.fromEntries((vaAssignors ?? []).map((p) => [p.id, p]));
    }

    const vaRows = (vaAssigneeData ?? []).map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const task = (row as any).assigned_tasks;
      if (task) {
        task.assigned_by_profile = vaAssignorMap[task.assigned_by] ?? null;
        task.created_by_profile = task.created_by ? vaAssignorMap[task.created_by] ?? null : null;
      }
      return { ...row, is_collaborative: false, collaborator_name: null };
    });

    // A client sees only the work their own organization gave this VA —
    // never the VA's agency tasks or another client's.
    // An agency admin sees only the VA's agency work — a client org's tasks
    // stay out of agency views.
    const orgScopedRows =
      isClientViewingOwnVa && !isPermitted
        ? vaRows.filter(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (row) => ((row as any).assigned_tasks?.organization_id ?? null) === profile?.organization_id
          )
        : vaRows.filter(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (row) => !((row as any).assigned_tasks?.organization_id ?? null)
          );

    const vaFiltered = orgScopedRows.filter((row) =>
      matchesTaskView(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ((row as any).assigned_tasks as { archived_at?: string | null; deleted_at?: string | null }),
        viewParam
      )
    );

    return Response.json({ tasks: vaFiltered });
  }

  // A client gets the same all-tasks list an admin does (the staff Calendar's
  // "everyone" view), limited to tasks their own org assigned.
  if ((isPermitted || clientOrgId) && !selfOnly) {
    // Permission-granted plain VAs don't pass the DB's is_admin_or_manager()
    // RLS check (role stays "va"), so use the service-role client here once
    // the app-layer permission check above has already cleared them. This
    // is a no-op behavior change for real admins/managers.
    let query = serviceRoleClient
      .from("assigned_tasks")
      .select(taskSelect)
      .order("created_at", { ascending: false });
    if (!isPermitted && clientOrgId) query = query.eq("organization_id", clientOrgId);
    // Agency staff: the place they're working in now ("Working for") —
    // agency tasks at the agency, only that client's tasks on a client team.
    else query = filterToPlace(query, await getStaffPlace(serviceRoleClient, user.id));

    if (projectIdList && projectIdList.length > 0) {
      query = query.in("project_id", projectIdList);
    }

    const { data, error } = await query;
    if (error) return Response.json({ error: error.message }, { status: 500 });

    let result = await formatAdminTaskRows(data ?? []);

    if (vaIdParam) {
      result = result
        .map((task) => ({
          ...task,
          assigned_task_assignees: task.assigned_task_assignees.filter(
            (a) => a.va_id === vaIdParam
          ),
        }))
        .filter((task) => task.assigned_task_assignees.length > 0);
    }

    if (statusParam) {
      result = result
        .map((task) => ({
          ...task,
          assigned_task_assignees: task.assigned_task_assignees.filter(
            (a) => a.status === statusParam
          ),
        }))
        .filter((task) => task.assigned_task_assignees.length > 0);
    }

    result = result.filter((task) => matchesTaskView(task, viewParam));

    return Response.json({ tasks: result });
  }

  // VA: return own rows plus collaborative rows from profiles marked visible
  // for collaboration.
  // Note: we do NOT use the PostgREST join `assigned_by_profile:profiles(...)` here
  // because the nested join silently returns null under the regular auth client (RLS context).
  // Instead we do a manual profiles lookup for all assignor IDs after both queries.
  let assigneeQuery = supabase
    .from("assigned_task_assignees")
    .select(vaSelectString)
    .eq("va_id", user.id)
    .order("assigned_at", { ascending: false });

  if (statusParam) {
    assigneeQuery = assigneeQuery.eq("status", statusParam);
  }

  // These three don't depend on each other, so they run side by side instead
  // of one after another (each is a round trip to the database).
  const boardPromise = vaBoardScope(serviceRoleClient, user.id);
  boardPromise.catch(() => {}); // awaited below; an early return must not leave it unhandled
  const [
    { data: assigneeData, error: assigneeError },
    { data: collabProfiles, error: collabProfileError },
  ] = await Promise.all([
    assigneeQuery,
    supabase
      .from("profiles")
      .select("id, full_name")
      .eq("visible_for_collaboration", true)
      .neq("id", user.id),
  ]);
  if (assigneeError) {
    return Response.json({ error: assigneeError.message }, { status: 500 });
  }

  if (collabProfileError) {
    return Response.json({ error: collabProfileError.message }, { status: 500 });
  }

  const collabVaIds = (collabProfiles ?? []).map((profile) => profile.id);
  const profileNameMap = Object.fromEntries(
    (collabProfiles ?? []).map((profile) => [profile.id, profile.full_name])
  );

  let collabData: AssigneeRow[] = [];
  if (collabVaIds.length > 0) {
    let collabQuery = supabase
      .from("assigned_task_assignees")
      .select(vaSelectString)
      .in("va_id", collabVaIds)
      .order("assigned_at", { ascending: false });

    if (statusParam) {
      collabQuery = collabQuery.eq("status", statusParam);
    }

    const { data, error } = await collabQuery;
    if (error) {
      return Response.json({ error: error.message }, { status: 500 });
    }
    collabData = data ?? [];
  }

  // Manually fetch assignor profiles for all tasks (avoids silent PostgREST join failure).
  const allVaRows = [...(assigneeData ?? []), ...collabData];
  const assignedByIds = [
    ...new Set(
      allVaRows
        .flatMap((row) => [
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (row as any).assigned_tasks?.assigned_by as string | null | undefined,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (row as any).assigned_tasks?.created_by as string | null | undefined,
        ])
        .filter((id): id is string => Boolean(id))
    ),
  ];

  let assignorMap: Record<string, { id: string; full_name: string; username: string }> = {};
  if (assignedByIds.length > 0) {
    const { data: assignors } = await serviceRoleClient
      .from("profiles")
      .select("id, full_name, username")
      .in("id", assignedByIds);
    assignorMap = Object.fromEntries((assignors ?? []).map((p) => [p.id, p]));
  }

  const combined = [
    ...((assigneeData ?? []).map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const task = (row as any).assigned_tasks;
      if (task) {
        task.assigned_by_profile = assignorMap[task.assigned_by] ?? null;
        task.created_by_profile = task.created_by ? assignorMap[task.created_by] ?? null : null;
      }
      return { ...row, is_collaborative: false, collaborator_name: null };
    }) as Array<AssigneeRow & { is_collaborative: false; collaborator_name: null }>),
    ...(collabData.map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const task = (row as any).assigned_tasks;
      if (task) {
        task.assigned_by_profile = assignorMap[task.assigned_by] ?? null;
        task.created_by_profile = task.created_by ? assignorMap[task.created_by] ?? null : null;
      }
      return { ...row, is_collaborative: true, collaborator_name: profileNameMap[row.va_id] ?? null };
    }) as Array<AssigneeRow & { is_collaborative: true; collaborator_name: string | null }>),
  ];

  // One place at a time (client switcher): only the tasks of the place this
  // VA is working in now — the agency's, or the one client team they picked.
  const board = await boardPromise;
  const inCurrentPlace = (orgId: string | null) => (orgId ? board.orgIds.includes(orgId) : !board.clientOnly);

  const filtered = combined.filter((task) => {
    const t = ((task as unknown) as {
      assigned_tasks: { archived_at?: string | null; deleted_at?: string | null; organization_id?: string | null } | null;
    }).assigned_tasks;
    return inCurrentPlace(t?.organization_id ?? null) && matchesTaskView(t as { archived_at?: string | null; deleted_at?: string | null }, viewParam);
  });

  return Response.json({ tasks: filtered });
}
/**
 * POST /api/assigned-tasks
 * Admin/manager only.
 * Body: { account, project, task_name, task_detail, due_date, va_ids: string[] }
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: ownProfile } = await supabase
    .from("profiles")
    .select("role, admin_permissions, organization_id")
    .eq("id", user.id)
    .single();

  // The client Admin's Assign Task, used by a co-admin from their own account
  // (founder, staff or VA) on /manage-client: they assign as that client —
  // same org checks as the client login — never with their own powers.
  const asClientAdmin = new URL(request.url).searchParams.get("asClientAdmin") === "1" && ownProfile?.role !== "client";
  const coadminOrgId = asClientAdmin ? await activeCoadminOrgId(serviceClient(), user.id) : null;
  if (asClientAdmin && !coadminOrgId) return Response.json({ error: "Forbidden" }, { status: 403 });
  const profile = coadminOrgId
    ? { ...ownProfile, role: "client", organization_id: coadminOrgId, admin_permissions: [] as string[] }
    : ownProfile;

  const isVaPost = profile?.role === "va";
  // hasBroadAdminAccess (admin, manager, coordinator, specialist, ceo,
  // founder) plus permission-granted plain VAs can create tasks; a plain
  // "va" role can too, but only ever self-assigns (see va_ids below).
  // This used to be a hand-rolled `role === "admin" || role === "manager"`
  // check instead of hasBroadAdminAccess, so every role hasBroadAdminAccess
  // covers other than admin/manager (coordinator, specialist, ceo, founder)
  // 403'd here before ever reaching the broader hasAdminPermission check —
  // calling the shared helper directly instead of re-deriving it locally is
  // what keeps this from drifting out of sync again.
  const isPermittedPost = hasBroadAdminAccess(profile) || hasAdminPermission(profile, "task_management");
  // A client assigning work to their own VA — never anyone else's, checked
  // against organization_members below once va_ids is known.
  const isClientPost = profile?.role === "client" && Boolean(profile.organization_id);

  if (!isPermittedPost && !isVaPost && !isClientPost) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = await request.json();
  const {
    account,
    project,
    task_name,
    category,
    task_detail,
    task_notes,
    link,
    due_date,
    due_time,
    start_date,
    end_date,
    start_time,
    end_time,
    assigned_by,
    instructions,
    instructions_locked,
    fixed_pay_task_id,
    recurring_template_id,
    spawned_template_id,
    project_id,
    parent_task_id,
    pay_type,
    va_ids: rawVaIds,
    initial_status,
    review_required,
    planned_minutes,
  } = body as {
    account: string;
    project: string;
    task_name: string;
    category?: string | null;
    task_detail?: string;
    task_notes?: string;
    link?: string | null;
    due_date?: string;
    due_time?: string | null;
    start_date?: string;
    end_date?: string;
    start_time?: string | null;
    end_time?: string | null;
    assigned_by?: string | null;
    instructions?: string | null;
    instructions_locked?: boolean;
    fixed_pay_task_id?: number | null;
    recurring_template_id?: string | null;
    /** Reverse link: this task SPAWNED this recurring template (from the
     *  "also save as a recurring template" checkbox). Distinct from
     *  recurring_template_id above, which means the opposite direction —
     *  this task was GENERATED BY that template. */
    spawned_template_id?: string | null;
    project_id?: string | null;
    parent_task_id?: number | null;
    pay_type?: string | null;
    va_ids?: string[];
    initial_status?: AssignedTaskStatus;
    review_required?: boolean;
    /** Minutes the task takes when it has no specific hours. Null when it has a
     *  block, whose own length is already its duration. */
    planned_minutes?: number | null;
  };

  // Plain VAs always self-assign regardless of what va_ids was sent;
  // permission-granted VAs (and admins/managers) may assign to anyone; a
  // client may assign to whoever they name, pending the org-membership
  // check just below.
  const va_ids: string[] = isPermittedPost || isClientPost ? (rawVaIds ?? []) : [user.id];

  if (!task_name?.trim()) {
    return Response.json({ error: "task_name is required" }, { status: 400 });
  }

  // Use service-role admin client for inserts so that RLS JWT-forwarding
  // issues on the server don't block authenticated users. Auth is already
  // verified above at the application layer.
  const adminSupabase = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  // A client can only ever reach VAs active in their own org — verified
  // server-side regardless of what va_ids the request named.
  if (isClientPost) {
    const { data: members } = await adminSupabase
      .from("organization_members")
      .select("va_id")
      .eq("organization_id", profile!.organization_id as string)
      .eq("status", "active");
    const allowed = new Set((members ?? []).map((m) => m.va_id as string));
    if (va_ids.length === 0 || va_ids.some((id) => !allowed.has(id))) {
      return Response.json({ error: "You can only assign tasks to your own team." }, { status: 403 });
    }
    // The objective/operation and parent task it hangs off must be their own
    // org's too — otherwise a client task lands inside an agency objective.
    if (project_id) {
      const { data: proj } = await adminSupabase.from("projects").select("organization_id").eq("id", project_id).maybeSingle();
      if (!proj || proj.organization_id !== profile!.organization_id) {
        return Response.json({ error: "That objective isn't part of your organization." }, { status: 403 });
      }
    }
    if (parent_task_id) {
      const { data: parent } = await adminSupabase.from("assigned_tasks").select("organization_id").eq("id", parent_task_id).maybeSingle();
      if (!parent || parent.organization_id !== profile!.organization_id) {
        return Response.json({ error: "That parent task isn't part of your organization." }, { status: 403 });
      }
    }
  }

  // Creating a task with hours counts against the assignees' weekly budgets.
  if (start_time && end_time && va_ids.length > 0) {
    const rejection = await weeklyBudgetRejectionForAssignees(
      adminSupabase,
      va_ids,
      start_time,
      end_time
    );
    if (rejection) return Response.json({ error: rejection }, { status: 403 });
  }

  // A client starts work as Pending or On Queue only — never already
  // approved/completed/paid, which would skip review and land in pay math.
  const startStatus: AssignedTaskStatus = isClientPost
    ? (initial_status === "on_queue" ? "on_queue" : "pending")
    : (initial_status ?? "pending");

  // Anyone on staff working for a client team right now ("Working for") —
  // a VA, or an admin/specialist who joined that team: whatever they create
  // is that client's work — never an agency task under one of our accounts
  // or objectives — and only that team's people can be assigned to it.
  let clientOnlyOrgId: string | null = null;
  if (!isClientPost) {
    const scope = await vaBoardScope(adminSupabase, user.id);
    if (scope.clientOnly) {
      if (scope.orgIds.length === 0) {
        return Response.json({ error: "You're not on a client team right now." }, { status: 403 });
      }
      clientOnlyOrgId = scope.orgIds[0];
      if (project_id) {
        const { data: proj } = await adminSupabase.from("projects").select("organization_id").eq("id", project_id).maybeSingle();
        if (!proj || proj.organization_id !== clientOnlyOrgId) {
          return Response.json({ error: "That objective isn't part of your client's team." }, { status: 403 });
        }
      }
      if (parent_task_id) {
        const { data: parent } = await adminSupabase.from("assigned_tasks").select("organization_id").eq("id", parent_task_id).maybeSingle();
        if (!parent || parent.organization_id !== clientOnlyOrgId) {
          return Response.json({ error: "That parent task isn't part of your client's team." }, { status: 403 });
        }
      }
      if (va_ids.length > 0) {
        const { data: members } = await adminSupabase
          .from("organization_members")
          .select("va_id")
          .eq("organization_id", clientOnlyOrgId)
          .eq("status", "active");
        const allowed = new Set((members ?? []).map((m) => m.va_id as string));
        if (va_ids.some((id) => !allowed.has(id))) {
          return Response.json({ error: "You can only assign this client's tasks to people on its team." }, { status: 403 });
        }
      }
    }
  }

  // A client's task is labelled the same way a VA's Quick Pick labels client
  // work: account = the client team's name, project "Client Work". The agency
  // pays the VA and invoices the client for it (Toni, 2026-11-25), so its
  // hours stay in agency reports — this is what says whose work it was.
  let clientOrgName: string | null = null;
  const labelOrgId = isClientPost ? (profile!.organization_id as string) : clientOnlyOrgId;
  if (labelOrgId) {
    const { data: org } = await adminSupabase
      .from("organizations")
      .select("name")
      .eq("id", labelOrgId)
      .maybeSingle();
    clientOrgName = (org?.name as string | null) ?? null;
  }
  // A client's task — or one staff create while working for that client —
  // may be filed under one of the client's task-bank projects (org_projects);
  // anything else is "Client Work".
  let clientProjectName = "Client Work";
  if (labelOrgId && typeof project === "string" && project.trim()) {
    const { data: bankProject } = await adminSupabase
      .from("org_projects")
      .select("name")
      .eq("organization_id", labelOrgId)
      .ilike("name", project.trim())
      .maybeSingle();
    if (bankProject?.name) clientProjectName = bankProject.name as string;
  }

  // Insert the task
  const { data: task, error: taskError } = await adminSupabase
    .from("assigned_tasks")
    .insert({
      account: labelOrgId ? clientOrgName : account ?? null,
      project: labelOrgId ? clientProjectName : project ?? null,
      task_name: task_name.trim(),
      category: category ?? null,
      task_detail: task_detail ?? null,
      task_notes: task_notes ?? null,
      link: link ?? null,
      due_date: due_date ?? null,
      due_time: due_time ?? null,
      start_date: start_date ?? null,
      end_date: end_date ?? null,
      start_time: start_time ?? null,
      end_time: end_time ?? null,
      // A client is always the assigner of record, and never links agency
      // pay or recurring rows (neither is open to client orgs).
      assigned_by: (isClientPost ? user.id : assigned_by ?? user.id) as string,
      instructions: instructions ?? null,
      instructions_locked: Boolean(instructions_locked),
      fixed_pay_task_id: isClientPost || clientOnlyOrgId ? null : fixed_pay_task_id ?? null,
      recurring_template_id: isClientPost || clientOnlyOrgId ? null : recurring_template_id ?? null,
      spawned_template_id: isClientPost || clientOnlyOrgId ? null : spawned_template_id ?? null,
      project_id: project_id ?? null,
      parent_task_id: parent_task_id ?? null,
      pay_type: pay_type ?? null,
      // Review Required is answered at creation, but only Yes locks — No stays
      // changeable so the task can still be escalated to Yes later. A caller
      // that omits it (an older client, or an output-based task) leaves both at
      // their defaults.
      review_required: Boolean(review_required),
      review_required_locked: Boolean(review_required),
      planned_minutes: planned_minutes ?? null,
      created_by: user.id,
      // When no VAs are assigned at creation time, mark the task as unassigned
      status: va_ids.length === 0 ? "unassigned" : startStatus,
      organization_id: isClientPost ? profile!.organization_id : clientOnlyOrgId,
    })
    .select()
    .single();

  if (taskError)
    return Response.json({ error: taskError.message }, { status: 500 });

  // Insert one assignee row per va_id
  let assignees = [] as Array<{
    id: string;
    va_id: string;
    status: AssignedTaskStatus;
    log_id: number | null;
    notes: string | null;
    assigned_at: string | null;
    updated_at: string | null;
    instructions?: string | null;
    instructions_locked?: boolean | null;
  }>;

  if (va_ids.length > 0) {
    const assigneeRows = va_ids.map((va_id) => ({
      assigned_task_id: task.id,
      va_id,
      status: startStatus,
    }));

    const { data: insertedAssignees, error: assigneeError } = await adminSupabase
      .from("assigned_task_assignees")
      .insert(assigneeRows)
      .select("id, va_id, status, log_id, notes, assigned_at, updated_at, instructions, instructions_locked");

    if (assigneeError)
      return Response.json({ error: assigneeError.message }, { status: 500 });

    assignees = insertedAssignees ?? [];

    // Tell each person privately that work is theirs. Not the team chat: a new
    // assignment is one person's to pick up, and posting every one of them
    // would bury the things the whole team does need to see.
    //
    // Skipped when someone assigns to themselves — a VA claiming a task does
    // not need a message telling them they just claimed it.
    for (const va_id of va_ids) {
      if (va_id === user.id) continue;
      await notifyTaskAssigned(va_id, task as { id: number; task_name?: string; account?: string; project?: string; due_date?: string | null }, user.id);
    }
  }

  return Response.json({ task: { ...task, assigned_task_assignees: assignees } }, { status: 201 });
}
