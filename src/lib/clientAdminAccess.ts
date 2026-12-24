import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export function serviceClient() {
  return createAdminClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/**
 * Every client-admin route's entry gate: confirms the caller is a client
 * with an org, and returns the active VA ids in that org. Every query or
 * action downstream scopes to exactly this list — a client never reaches a
 * VA who isn't theirs, no matter what id a request names.
 */
export async function requireClientOrgVaIds(): Promise<
  | {
      userId: string;
      organizationId: string;
      vaIds: string[];
      /** The org's owner (the client who signed up and created it). */
      ownerId: string | null;
      /** Whether the caller is that owner rather than a co-admin. */
      isOwner: boolean;
    }
  | Response
> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, organization_id")
    .eq("id", user.id)
    .single();

  const admin = serviceClient();
  // A client login runs its own org. Anyone else (founder, staff, VA) gets in
  // only as a co-admin of the client they're working for now ("Working for").
  const organizationId: string | null =
    profile?.role === "client"
      ? ((profile.organization_id as string | null) ?? null)
      : profile
        ? await activeCoadminOrgId(admin, user.id)
        : null;
  if (!organizationId) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const [{ data: members }, { data: org }] = await Promise.all([
    admin
      .from("organization_members")
      .select("va_id")
      .eq("organization_id", organizationId)
      .eq("status", "active"),
    admin.from("organizations").select("owner_profile_id").eq("id", organizationId).maybeSingle(),
  ]);

  const vaIds = (members ?? []).map((m) => m.va_id as string);
  const ownerId = (org?.owner_profile_id as string | null) ?? null;
  return { userId: user.id, organizationId, vaIds, ownerId, isOwner: ownerId === user.id };
}

/**
 * Client teams this person co-admins from their own account (founder, staff
 * or VA — organization_coadmins, Toni 2026-12-24). Their own role never
 * changes; the powers reach only these clients.
 */
export async function coadminOrgIds(admin: AdminClient, userId: string): Promise<string[]> {
  const { data } = await admin
    .from("organization_coadmins")
    .select("organization_id")
    .eq("profile_id", userId)
    .eq("status", "active");
  return (data ?? []).map((r) => r.organization_id as string);
}

/** The client they co-admin AND are working for now ("Working for"), or null. */
export async function activeCoadminOrgId(admin: AdminClient, userId: string): Promise<string | null> {
  const [orgIds, { data: session }] = await Promise.all([
    coadminOrgIds(admin, userId),
    admin.from("sessions").select("active_org_id").eq("user_id", userId).maybeSingle(),
  ]);
  const stored = (session?.active_org_id as string | null) ?? null;
  return stored && orgIds.includes(stored) ? stored : null;
}

export function isResponse(x: unknown): x is Response {
  return x instanceof Response;
}

type AdminClient = ReturnType<typeof serviceClient>;

/**
 * Every row of a query, paged past Supabase's 1000-row response cap. A week or
 * month of a team's logs or screenshots passes 1000 quickly, and a single
 * request silently drops the rest. `page(from, to)` must apply `.range(from, to)`
 * to a query with a stable order.
 */
export async function pagedRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null }>
): Promise<{ data: T[] }> {
  const out: T[] = [];
  for (let from = 0; from < 100_000; from += 1000) {
    const { data } = await page(from, from + 999);
    if (!data) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return { data: out };
}

/**
 * Being in a client's org does NOT open up a VA's whole history to that
 * client — most of their time is usually agency work, or another client's.
 * A client only ever sees work done *for their org*: a time log tagged with
 * their organization_id, or tied to (or submitted on) an assigned task their
 * org owns. These helpers are that one rule, shared by every client route.
 */

/** Of these assigned task ids, the ones that belong to this org. */
export async function orgOwnedTaskIds(
  admin: AdminClient,
  organizationId: string,
  taskIds: number[]
): Promise<Set<number>> {
  const owned = new Set<number>();
  const unique = Array.from(new Set(taskIds));
  for (let i = 0; i < unique.length; i += 200) {
    const { data } = await admin
      .from("assigned_tasks")
      .select("id")
      .eq("organization_id", organizationId)
      .in("id", unique.slice(i, i + 200));
    for (const row of data ?? []) owned.add(row.id as number);
  }
  return owned;
}

/** Of these time log ids, the ones that were work for this org. */
export async function orgOwnedLogIds(
  admin: AdminClient,
  organizationId: string,
  logIds: number[]
): Promise<Set<number>> {
  const unique = Array.from(new Set(logIds));
  const logs: Array<{ id: number; organization_id: string | null; assigned_task_id: number | null }> = [];
  for (let i = 0; i < unique.length; i += 200) {
    const { data } = await admin
      .from("time_logs")
      .select("id, organization_id, assigned_task_id")
      .in("id", unique.slice(i, i + 200));
    logs.push(...((data ?? []) as typeof logs));
  }
  const tasks = await orgOwnedTaskIds(
    admin,
    organizationId,
    logs.map((l) => l.assigned_task_id).filter((v): v is number => v != null)
  );
  return new Set(
    logs
      .filter((l) => l.organization_id === organizationId || (l.assigned_task_id != null && tasks.has(l.assigned_task_id)))
      .map((l) => l.id)
  );
}

/**
 * Of these screenshots, the ones this org's client may see: taken by an
 * active member of the org, during a log that was org work or as part of a
 * submission on one of the org's tasks.
 */
export async function orgVisibleShots<
  T extends { user_id: string | null; log_id: number | null; submission_id?: number | null }
>(admin: AdminClient, organizationId: string, shots: T[]): Promise<T[]> {
  if (shots.length === 0) return [];
  const shooterIds = Array.from(new Set(shots.map((s) => s.user_id).filter((v): v is string => Boolean(v))));
  const { data: members } = shooterIds.length
    ? await admin
        .from("organization_members")
        .select("va_id")
        .eq("organization_id", organizationId)
        .eq("status", "active")
        .in("va_id", shooterIds)
    : { data: [] as Array<{ va_id: string }> };
  const memberIds = new Set((members ?? []).map((m) => m.va_id as string));

  const candidates = shots.filter((s) => s.user_id && memberIds.has(s.user_id));
  const okLogs = await orgOwnedLogIds(
    admin,
    organizationId,
    candidates.map((s) => s.log_id).filter((v): v is number => v != null)
  );

  const submissionIds = Array.from(
    new Set(candidates.map((s) => s.submission_id).filter((v): v is number => v != null))
  );
  const submissionTask = new Map<number, number>();
  for (let i = 0; i < submissionIds.length; i += 200) {
    const { data } = await admin
      .from("task_submissions")
      .select("id, assigned_task_id")
      .in("id", submissionIds.slice(i, i + 200));
    for (const row of data ?? []) {
      if (row.assigned_task_id != null) submissionTask.set(row.id as number, row.assigned_task_id as number);
    }
  }
  const okTasks = await orgOwnedTaskIds(admin, organizationId, Array.from(submissionTask.values()));

  return candidates.filter(
    (s) =>
      (s.log_id != null && okLogs.has(s.log_id)) ||
      (s.submission_id != null && okTasks.has(submissionTask.get(s.submission_id) ?? -1))
  );
}

/**
 * Whether this VA's current active task is work for this org — the gate on
 * a client's Capture Now and Force Clock Out, so a client can never grab a
 * screen or end a shift while the VA is working for someone else.
 */
export async function isWorkingForOrg(
  admin: AdminClient,
  organizationId: string,
  vaId: string
): Promise<boolean> {
  const { data: session } = await admin
    .from("sessions")
    .select("clocked_in, active_task")
    .eq("user_id", vaId)
    .maybeSingle();
  const logId = Number((session?.active_task as { logId?: unknown } | null)?.logId);
  if (!session?.clocked_in || !Number.isFinite(logId)) return false;
  const owned = await orgOwnedLogIds(admin, organizationId, [logId]);
  return owned.has(logId);
}

/**
 * Whether a client (employer) login's own org owns this assigned task — the
 * gate that lets a client into a task's attachments and to-dos without ever
 * reaching an agency task or another client's.
 */
export async function clientOwnsTask(userId: string, taskId: string | number): Promise<boolean> {
  const admin = serviceClient();
  const [{ data: me }, { data: task }] = await Promise.all([
    admin.from("profiles").select("organization_id").eq("id", userId).maybeSingle(),
    admin.from("assigned_tasks").select("organization_id").eq("id", taskId).maybeSingle(),
  ]);
  return Boolean(me?.organization_id && task?.organization_id === me.organization_id);
}

/**
 * Where a VA's work comes from. `clientOnly` is a VA who joined MinuteFlow
 * through a client's VA invite (an invitations row with organization_id set
 * and no org_role) — they work for that client, not the agency, so agency-only
 * spaces (the open task pools, the General board) are not theirs. A VA who was
 * already agency staff and later joined a client team is NOT client-only.
 * `orgIds` are the client orgs the VA is an active member of. The database
 * mirrors this rule in is_client_only_va() for the RLS policies.
 */
export async function vaWorkScope(
  admin: AdminClient,
  userId: string
): Promise<{ clientOnly: boolean; orgIds: string[] }> {
  const [{ data: profile }, { data: invite }, { data: memberships }] = await Promise.all([
    admin.from("profiles").select("role").eq("id", userId).maybeSingle(),
    admin
      .from("invitations")
      .select("id")
      .eq("used_by", userId)
      .not("organization_id", "is", null)
      .is("org_role", null)
      .limit(1)
      .maybeSingle(),
    admin.from("organization_members").select("organization_id").eq("va_id", userId).eq("status", "active"),
  ]);
  return {
    clientOnly: profile?.role === "va" && Boolean(invite),
    orgIds: (memberships ?? []).map((m) => m.organization_id as string),
  };
}

/**
 * The client switcher (Toni, 2026-12-10): a VA works in ONE place at a time —
 * the agency or one client team (sessions.active_org_id, NULL = the agency).
 * Same shape as vaWorkScope, narrowed to that place, so every board that
 * already handles a client-only VA shows just the current place:
 * - agency picked → { clientOnly: false, orgIds: [] } (agency boards only)
 * - a client team picked → { clientOnly: true, orgIds: [that team] }
 * A client-only VA never gets the agency, even with nothing picked.
 * The fallback for a missing or stale choice matches getWorkContext (the
 * agency, or for a client-only VA their first team by name).
 */
export async function vaBoardScope(
  admin: AdminClient,
  userId: string
): Promise<{ clientOnly: boolean; orgIds: string[] }> {
  const [scope, { data: session }] = await Promise.all([
    vaWorkScope(admin, userId),
    admin.from("sessions").select("active_org_id").eq("user_id", userId).maybeSingle(),
  ]);
  const stored = (session?.active_org_id as string | null) ?? null;
  if (stored && scope.orgIds.includes(stored)) return { clientOnly: true, orgIds: [stored] };
  // Working for a client they co-admin (not a VA on): that client's place too.
  if (stored && (await coadminOrgIds(admin, userId)).includes(stored)) return { clientOnly: true, orgIds: [stored] };
  if (!scope.clientOnly) return { clientOnly: false, orgIds: [] };
  if (scope.orgIds.length <= 1) return { clientOnly: true, orgIds: scope.orgIds };
  const { data: orgs } = await admin.from("organizations").select("id, name").in("id", scope.orgIds);
  const first = [...(orgs ?? [])].sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")))[0];
  return { clientOnly: true, orgIds: first ? [first.id as string] : [] };
}

/**
 * Every client-only VA (same rule as vaWorkScope): VAs whose account was made
 * through a client's VA invite. Agency staff screens leave them out — they
 * work for that client, not the agency.
 */
export async function clientOnlyVaIds(admin: AdminClient): Promise<string[]> {
  const { data: invites } = await admin
    .from("invitations")
    .select("used_by")
    .not("used_by", "is", null)
    .not("organization_id", "is", null)
    .is("org_role", null);
  const ids = [...new Set((invites ?? []).map((i) => i.used_by as string))];
  if (ids.length === 0) return [];
  const { data: vas } = await admin.from("profiles").select("id").eq("role", "va").in("id", ids);
  return (vas ?? []).map((p) => p.id as string);
}

/**
 * Everyone on one client team: its owner, its co-admins (client accounts tied
 * to the org) and its active VAs. Who an @everyone / @mention on that team's
 * boards can reach — never the agency at large.
 */
export async function orgPeopleIds(admin: AdminClient, organizationId: string): Promise<string[]> {
  const [{ data: org }, { data: clients }, { data: members }] = await Promise.all([
    admin.from("organizations").select("owner_profile_id").eq("id", organizationId).maybeSingle(),
    admin.from("profiles").select("id").eq("role", "client").eq("organization_id", organizationId),
    admin.from("organization_members").select("va_id").eq("organization_id", organizationId).eq("status", "active"),
  ]);
  const ids = new Set<string>();
  if (org?.owner_profile_id) ids.add(org.owner_profile_id as string);
  for (const c of clients ?? []) ids.add(c.id as string);
  for (const m of members ?? []) ids.add(m.va_id as string);
  return [...ids];
}

/**
 * Which General boards a user reads and posts on. The agency's board
 * (project_messages.organization_id NULL) is for agency staff; each client
 * team has its own (organization_id = that org) for its client accounts and
 * its VAs. A client sees only their own team's; a client-only VA only their
 * teams'. A VA in several places sees only the board of the place they're
 * working in now (client switcher, see vaBoardScope).
 */
export async function generalBoardScope(
  admin: AdminClient,
  userId: string,
  profile: { role?: string | null; organization_id?: string | null } | null | undefined
): Promise<{ agency: boolean; orgIds: string[] }> {
  if (profile?.role === "client") {
    let orgId = profile.organization_id ?? null;
    if (!orgId) {
      const { data: me } = await admin.from("profiles").select("organization_id").eq("id", userId).maybeSingle();
      orgId = (me?.organization_id as string | null) ?? null;
    }
    return { agency: false, orgIds: orgId ? [orgId] : [] };
  }
  // One board at a time: only the place the VA is working in now.
  const scope = await vaBoardScope(admin, userId);
  return { agency: !scope.clientOnly, orgIds: scope.orgIds };
}

/** Whether a General topic (organization_id or NULL for the agency's) is on a board this user can use. */
export function onGeneralBoard(scope: { agency: boolean; orgIds: string[] }, organizationId: string | null): boolean {
  return organizationId ? scope.orgIds.includes(organizationId) : scope.agency;
}

/** The people an @mention in a project's thread may reach: that client team's, or undefined (agency-wide) for an agency project. */
export async function mentionScopeForProject(admin: AdminClient, projectId: string | null): Promise<string[] | undefined> {
  if (!projectId) return undefined;
  const { data: project } = await admin.from("projects").select("organization_id").eq("id", projectId).maybeSingle();
  const orgId = (project?.organization_id as string | null) ?? null;
  return orgId ? orgPeopleIds(admin, orgId) : undefined;
}

/** Work that's finished stays on the record; anything else is still open. */
const FINISHED_STATUSES = new Set(["approved", "completed", "paid", "cancelled"]);

/**
 * Once a VA is off a client's team, the client can no longer see their work —
 * so they mustn't keep holding that client's open tasks either (they could
 * still start and submit them, unseen). Take them off every open task this
 * org owns; finished work keeps its assignee for the record. A task left with
 * nobody on it goes back to "on_queue" so the client can reassign it.
 * Agency tasks and other clients' tasks are never touched.
 */
export async function unassignOpenOrgTasks(
  admin: AdminClient,
  organizationId: string,
  vaId: string
): Promise<number> {
  const { data: orgTasks } = await admin
    .from("assigned_tasks")
    .select("id, status, assigned_task_assignees(id, va_id, status)")
    .eq("organization_id", organizationId)
    .is("deleted_at", null);

  let count = 0;
  for (const task of orgTasks ?? []) {
    const assignees = (task.assigned_task_assignees ?? []) as Array<{ id: number; va_id: string | null; status: string | null }>;
    const mine = assignees.filter((a) => a.va_id === vaId && !FINISHED_STATUSES.has(a.status ?? ""));
    if (mine.length === 0) continue;

    const { error } = await admin
      .from("assigned_task_assignees")
      .delete()
      .in("id", mine.map((a) => a.id));
    if (error) continue;
    count++;

    const remaining = assignees.filter((a) => !mine.some((m) => m.id === a.id));
    if (remaining.length === 0 && !FINISHED_STATUSES.has((task.status as string | null) ?? "")) {
      await admin
        .from("assigned_tasks")
        .update({ status: "on_queue", updated_at: new Date().toISOString() })
        .eq("id", task.id as number)
        .eq("organization_id", organizationId);
    }
  }
  return count;
}
