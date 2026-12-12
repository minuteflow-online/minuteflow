import { createClient } from "@/lib/supabase/server";
import { serviceClient, unassignOpenOrgTasks } from "@/lib/clientAdminAccess";
import { hasAdminPanelAccess, hasFinancialAccess } from "@/lib/financialAccess";
import { sendResendEmailAlways } from "@/lib/sendEmail";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";
const QUIET_AFTER_DAYS = 14;

export const dynamic = "force-dynamic";

/**
 * Admin → Client Accounts: the agency's view of its MinuteFlow client
 * companies (organizations). Client work stays out of the everyday agency
 * lists; this is where Toni and the admins assigned to a client look at it
 * when they want to — the agency still pays those VAs (Toni, 2026-11-26).
 *
 * Who sees what: the Founder tier (hasFinancialAccess) sees every client and
 * decides who's assigned; any other admin-panel user sees only the clients
 * assigned to them (organization_agency_admins).
 */

type Caller = { userId: string; seesAll: boolean };

async function requireAgencyAdmin(): Promise<Caller | Response> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { data: profile } = await supabase.from("profiles").select("role, department").eq("id", user.id).single();
  if (!hasAdminPanelAccess(profile)) return Response.json({ error: "Forbidden" }, { status: 403 });
  return { userId: user.id, seesAll: hasFinancialAccess(profile) };
}

async function visibleOrgIds(admin: ReturnType<typeof serviceClient>, caller: Caller): Promise<string[] | null> {
  if (caller.seesAll) return null; // null = every org
  const { data } = await admin.from("organization_agency_admins").select("organization_id").eq("admin_id", caller.userId);
  return (data ?? []).map((r) => r.organization_id as string);
}

function monthStartIso(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

async function hoursByOrg(admin: ReturnType<typeof serviceClient>, orgIds: string[], sinceIso: string) {
  const totals: Record<string, number> = {};
  if (orgIds.length === 0) return totals;
  for (let from = 0; ; from += 1000) {
    const { data } = await admin
      .from("time_logs")
      .select("organization_id, duration_ms")
      .in("organization_id", orgIds)
      .gte("start_time", sinceIso)
      .is("deleted_at", null)
      .order("id")
      .range(from, from + 999);
    for (const l of data ?? []) {
      const org = l.organization_id as string;
      totals[org] = (totals[org] ?? 0) + ((l.duration_ms as number) || 0);
    }
    if (!data || data.length < 1000) break;
  }
  return totals;
}

/** Sign-in email and last login for client logins (auth.users), by profile id.
 *  Client teams are small, so one lookup per person is fine. */
async function authInfo(
  admin: ReturnType<typeof serviceClient>,
  ids: string[]
): Promise<Map<string, { email: string | null; lastSignInAt: string | null; confirmed: boolean }>> {
  const out = new Map<string, { email: string | null; lastSignInAt: string | null; confirmed: boolean }>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      const { data } = await admin.auth.admin.getUserById(id);
      out.set(id, {
        email: data.user?.email ?? null,
        lastSignInAt: data.user?.last_sign_in_at ?? null,
        confirmed: Boolean(data.user?.email_confirmed_at),
      });
    })
  );
  return out;
}

const latest = (dates: Array<string | null | undefined>): string | null =>
  dates.filter((d): d is string => Boolean(d)).sort().at(-1) ?? null;

export async function GET(request: Request) {
  const caller = await requireAgencyAdmin();
  if (caller instanceof Response) return caller;
  const admin = serviceClient();
  const allowed = await visibleOrgIds(admin, caller);
  const id = new URL(request.url).searchParams.get("id");

  if (id) {
    if (allowed && !allowed.includes(id)) return Response.json({ error: "Not found" }, { status: 404 });
    const detail = await orgDetail(admin, id);
    if (!detail) return Response.json({ error: "Not found" }, { status: 404 });
    // Billing is money: only finance staff see which billing client this is.
    const billing = caller.seesAll ? await billingLink(admin, id) : null;
    return Response.json({ ...detail, billing });
  }

  let orgQuery = admin.from("organizations").select("id, name, owner_profile_id, created_at, client_type").order("name");
  if (allowed) {
    if (allowed.length === 0) return Response.json({ orgs: [], seesAll: caller.seesAll, assignable: [] });
    orgQuery = orgQuery.in("id", allowed);
  }
  const { data: orgs, error } = await orgQuery;
  if (error) return Response.json({ error: error.message }, { status: 500 });
  const orgIds = (orgs ?? []).map((o) => o.id as string);

  const [{ data: members }, { data: clientProfiles }, { data: assignments }, hours] = await Promise.all([
    orgIds.length
      ? admin.from("organization_members").select("organization_id, status").in("organization_id", orgIds)
      : Promise.resolve({ data: [] as Array<{ organization_id: string; status: string }> }),
    orgIds.length
      ? admin.from("profiles").select("id, full_name, organization_id, is_active").eq("role", "client").in("organization_id", orgIds)
      : Promise.resolve({ data: [] as Array<{ id: string; full_name: string | null; organization_id: string; is_active: boolean }> }),
    orgIds.length
      ? admin.from("organization_agency_admins").select("organization_id, admin_id").in("organization_id", orgIds)
      : Promise.resolve({ data: [] as Array<{ organization_id: string; admin_id: string }> }),
    hoursByOrg(admin, orgIds, monthStartIso()),
  ]);

  const ownerIds = (orgs ?? []).map((o) => o.owner_profile_id as string | null).filter((v): v is string => Boolean(v));
  const adminIds = (assignments ?? []).map((a) => a.admin_id as string);
  const { data: names } = ownerIds.length + adminIds.length
    ? await admin.from("profiles").select("id, full_name, username").in("id", [...new Set([...ownerIds, ...adminIds])])
    : { data: [] as Array<{ id: string; full_name: string | null; username: string | null }> };
  const nameOf = new Map((names ?? []).map((p) => [p.id as string, (p.full_name as string | null) || (p.username as string | null) || "Unknown"]));
  const auth = await authInfo(admin, [...ownerIds, ...(clientProfiles ?? []).map((p) => p.id as string)]);
  // Latest VA work logged for each client — with logins, what "active" means.
  const lastWork = new Map<string, string>();
  await Promise.all(
    orgIds.map(async (oid) => {
      const { data: log } = await admin
        .from("time_logs")
        .select("start_time")
        .eq("organization_id", oid)
        .is("deleted_at", null)
        .order("start_time", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (log?.start_time) lastWork.set(oid, log.start_time as string);
    })
  );
  const quietCutoff = Date.now() - QUIET_AFTER_DAYS * 86400000;

  // Who the Founder can assign: everyone with admin-panel access (not clients).
  let assignable: Array<{ id: string; name: string }> = [];
  if (caller.seesAll) {
    const { data: staff } = await admin
      .from("profiles")
      .select("id, full_name, username, role, department, is_active")
      .in("role", ["admin", "manager", "specialist", "founder", "ceo"])
      .eq("is_active", true);
    assignable = (staff ?? [])
      .filter((p) => hasAdminPanelAccess(p))
      .map((p) => ({ id: p.id as string, name: (p.full_name as string | null) || (p.username as string | null) || "Unknown" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  return Response.json({
    seesAll: caller.seesAll,
    assignable,
    orgs: (orgs ?? []).map((o) => {
      const oid = o.id as string;
      const m = (members ?? []).filter((r) => r.organization_id === oid);
      return {
        id: oid,
        name: o.name as string,
        clientType: ((o.client_type as string | null) ?? "independent") as "aao" | "independent",
        ownerName: o.owner_profile_id ? nameOf.get(o.owner_profile_id as string) ?? "Unknown" : "—",
        ownerEmail: o.owner_profile_id ? auth.get(o.owner_profile_id as string)?.email ?? null : null,
        createdAt: o.created_at as string,
        newThisWeek: Date.now() - new Date(o.created_at as string).getTime() < 7 * 86400000,
        // Most recent sign-in by anyone running this client (owner or co-admin).
        lastLoginAt: latest(
          [o.owner_profile_id as string | null, ...(clientProfiles ?? []).filter((p) => p.organization_id === oid).map((p) => p.id as string)]
            .filter((v): v is string => Boolean(v))
            .map((pid) => auth.get(pid)?.lastSignInAt)
        ),
        lastWorkAt: lastWork.get(oid) ?? null,
        // Active: a client login or VA work in the last 14 days. Quiet: some,
        // but older. Never used: no login and no VA work at all.
        activity: (() => {
          const last = latest([
            lastWork.get(oid),
            ...[o.owner_profile_id as string | null, ...(clientProfiles ?? []).filter((p) => p.organization_id === oid).map((p) => p.id as string)]
              .filter((v): v is string => Boolean(v))
              .map((pid) => auth.get(pid)?.lastSignInAt),
          ]);
          if (!last) return "never" as const;
          return new Date(last).getTime() >= quietCutoff ? ("active" as const) : ("quiet" as const);
        })(),
        coAdmins: (clientProfiles ?? []).filter((p) => p.organization_id === oid && p.id !== o.owner_profile_id && p.is_active !== false).length,
        activeVas: m.filter((r) => r.status === "active").length,
        invitedVas: m.filter((r) => r.status !== "active").length,
        hoursThisMonthMs: hours[oid] ?? 0,
        assignedAdmins: (assignments ?? [])
          .filter((a) => a.organization_id === oid)
          .map((a) => ({ id: a.admin_id as string, name: nameOf.get(a.admin_id as string) ?? "Unknown" })),
      };
    }),
  });
}

/**
 * Which billing client this company's invoices are made out to (what its
 * Admin → Billing shows), plus the billing clients to choose from.
 */
async function billingLink(admin: ReturnType<typeof serviceClient>, orgId: string) {
  const [{ data: link }, { data: clients }] = await Promise.all([
    admin.from("organization_billing_clients").select("client_id").eq("organization_id", orgId).maybeSingle(),
    admin.from("clients").select("id, name, active").order("name"),
  ]);
  return {
    clientId: (link?.client_id as number | undefined) ?? null,
    options: (clients ?? []).map((c) => ({ id: c.id as number, name: c.name as string, active: c.active !== false })),
  };
}

async function orgDetail(admin: ReturnType<typeof serviceClient>, orgId: string) {
  const { data: org } = await admin.from("organizations").select("id, name, owner_profile_id, created_at, client_type").eq("id", orgId).maybeSingle();
  if (!org) return null;

  const [{ data: clients }, { data: members }, { data: tasks }, hours] = await Promise.all([
    admin.from("profiles").select("id, full_name, username, is_active").eq("role", "client").eq("organization_id", orgId),
    admin.from("organization_members").select("va_id, status, role, joined_at, created_at").eq("organization_id", orgId),
    admin
      .from("assigned_tasks")
      .select("id, task_name, status, due_date, created_at, archived_at, assigned_task_assignees(va_id, status)")
      .eq("organization_id", orgId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100),
    hoursByOrg(admin, [orgId], monthStartIso()),
  ]);

  const peopleIds = new Set<string>();
  if (org.owner_profile_id) peopleIds.add(org.owner_profile_id as string);
  for (const m of members ?? []) peopleIds.add(m.va_id as string);
  for (const t of tasks ?? []) for (const a of (t.assigned_task_assignees ?? []) as Array<{ va_id: string | null }>) if (a.va_id) peopleIds.add(a.va_id);
  const { data: people } = peopleIds.size
    ? await admin.from("profiles").select("id, full_name, username").in("id", [...peopleIds])
    : { data: [] as Array<{ id: string; full_name: string | null; username: string | null }> };
  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string | null) || (p.username as string | null) || "Unknown"]));

  // This month's client-work hours per VA — what the agency pays them for.
  // Paged: a busy team can log well over the 1,000 rows one read returns.
  const hoursByVa: Record<string, number> = {};
  for (let from = 0; ; from += 1000) {
    const { data: logs } = await admin
      .from("time_logs")
      .select("user_id, duration_ms")
      .eq("organization_id", orgId)
      .gte("start_time", monthStartIso())
      .is("deleted_at", null)
      .order("id")
      .range(from, from + 999);
    for (const l of logs ?? []) hoursByVa[l.user_id as string] = (hoursByVa[l.user_id as string] ?? 0) + ((l.duration_ms as number) || 0);
    if (!logs || logs.length < 1000) break;
  }

  const owner = (clients ?? []).find((c) => c.id === org.owner_profile_id);
  const auth = await authInfo(admin, [
    ...(org.owner_profile_id ? [org.owner_profile_id as string] : []),
    ...(clients ?? []).map((c) => c.id as string),
  ]);
  return {
    org: {
      id: org.id,
      name: org.name,
      createdAt: org.created_at,
      clientType: ((org.client_type as string | null) ?? "independent") as "aao" | "independent",
      hoursThisMonthMs: hours[orgId] ?? 0,
    },
    owner: org.owner_profile_id
      ? {
          id: org.owner_profile_id,
          name: nameOf.get(org.owner_profile_id as string) ?? "Unknown",
          active: owner?.is_active !== false,
          email: auth.get(org.owner_profile_id as string)?.email ?? null,
          lastSignInAt: auth.get(org.owner_profile_id as string)?.lastSignInAt ?? null,
          confirmed: auth.get(org.owner_profile_id as string)?.confirmed ?? false,
        }
      : null,
    coAdmins: (clients ?? [])
      .filter((c) => c.id !== org.owner_profile_id)
      .map((c) => ({
        id: c.id as string,
        name: (c.full_name as string | null) || (c.username as string | null) || "Unknown",
        active: c.is_active !== false,
        email: auth.get(c.id as string)?.email ?? null,
        lastSignInAt: auth.get(c.id as string)?.lastSignInAt ?? null,
        confirmed: auth.get(c.id as string)?.confirmed ?? false,
      })),
    vas: (members ?? []).map((m) => ({
      id: m.va_id as string,
      name: nameOf.get(m.va_id as string) ?? "Unknown",
      status: m.status as string,
      orgRole: (m.role as string | null) ?? "va",
      since: (m.joined_at as string | null) ?? (m.created_at as string),
      hoursThisMonthMs: hoursByVa[m.va_id as string] ?? 0,
    })),
    tasks: (tasks ?? []).map((t) => ({
      id: t.id as number,
      name: t.task_name as string,
      status: t.status as string,
      dueDate: (t.due_date as string | null) ?? null,
      archived: Boolean(t.archived_at),
      assignees: ((t.assigned_task_assignees ?? []) as Array<{ va_id: string | null; status: string | null }>)
        .filter((a) => a.va_id)
        .map((a) => ({ name: nameOf.get(a.va_id as string) ?? "Unknown", status: a.status })),
    })),
  };
}

/** PATCH { orgId, adminIds } — Founder tier only: who's assigned to this client. */
export async function PATCH(request: Request) {
  const caller = await requireAgencyAdmin();
  if (caller instanceof Response) return caller;
  if (!caller.seesAll) return Response.json({ error: "Only the Founder can assign admins to a client." }, { status: 403 });

  const body = (await request.json().catch(() => null)) as { orgId?: unknown; adminIds?: unknown } | null;
  const orgId = typeof body?.orgId === "string" ? body.orgId : "";
  const adminIds = Array.isArray(body?.adminIds) ? (body!.adminIds as unknown[]).filter((x): x is string => typeof x === "string") : null;
  if (!orgId || !adminIds) return Response.json({ error: "orgId and adminIds are required" }, { status: 400 });

  const admin = serviceClient();
  // Only real admin-panel staff can be assigned — never a VA or a client.
  const { data: staff } = adminIds.length
    ? await admin.from("profiles").select("id, role, department").in("id", adminIds)
    : { data: [] as Array<{ id: string; role: string | null; department: string | null }> };
  const valid = (staff ?? []).filter((p) => hasAdminPanelAccess(p)).map((p) => p.id as string);
  if (valid.length !== new Set(adminIds).size) return Response.json({ error: "Only admins can be assigned." }, { status: 400 });

  const { error: delError } = await admin.from("organization_agency_admins").delete().eq("organization_id", orgId);
  if (delError) return Response.json({ error: delError.message }, { status: 500 });
  if (valid.length) {
    const { error } = await admin
      .from("organization_agency_admins")
      .insert(valid.map((id) => ({ organization_id: orgId, admin_id: id, assigned_by: caller.userId })));
    if (error) return Response.json({ error: error.message }, { status: 500 });
  }
  return Response.json({ success: true });
}

/**
 * POST { action, orgId, vaId } — fix-it tools on a client the caller can see.
 *   add_va    → put one of our VAs on this client's team right away (the
 *               agency assigning them — Toni: VAs are both invited by the
 *               client and assigned by us).
 *   remove_va → take a VA off this client's team; they also come off the
 *               client's unfinished tasks, same as when the client removes them.
 */
export async function POST(request: Request) {
  const caller = await requireAgencyAdmin();
  if (caller instanceof Response) return caller;
  const body = (await request.json().catch(() => null)) as { action?: unknown; orgId?: unknown; vaId?: unknown; clientType?: unknown; profileId?: unknown } | null;
  const action = body?.action;
  const orgId = typeof body?.orgId === "string" ? body.orgId : "";
  const vaId = typeof body?.vaId === "string" ? body.vaId : "";

  // Support tools for one client login of a client the caller can see:
  //   send_reset          → email them a password-reset link
  //   resend_confirmation → resend the "Confirm my email" email (unconfirmed only)
  if (action === "send_reset" || action === "resend_confirmation") {
    const profileId = typeof body?.profileId === "string" ? body.profileId : "";
    if (!orgId || !profileId) return Response.json({ error: "orgId and profileId are required" }, { status: 400 });
    const admin = serviceClient();
    const allowed = await visibleOrgIds(admin, caller);
    if (allowed && !allowed.includes(orgId)) return Response.json({ error: "Not found" }, { status: 404 });

    // Only someone who runs this client: its owner or one of its client logins.
    const [{ data: org }, { data: person }] = await Promise.all([
      admin.from("organizations").select("owner_profile_id").eq("id", orgId).maybeSingle(),
      admin.from("profiles").select("role, organization_id").eq("id", profileId).maybeSingle(),
    ]);
    const runsThisClient =
      org?.owner_profile_id === profileId || (person?.role === "client" && person.organization_id === orgId);
    if (!runsThisClient) return Response.json({ error: "Not found" }, { status: 404 });

    const { data: authUser } = await admin.auth.admin.getUserById(profileId);
    const email = authUser.user?.email;
    if (!email) return Response.json({ error: "That login has no email address." }, { status: 400 });

    if (action === "resend_confirmation") {
      if (authUser.user?.email_confirmed_at) {
        return Response.json({ success: true, message: `${email} is already confirmed — they can sign in now.` });
      }
      const { error } = await admin.auth.resend({
        type: "signup",
        email,
        options: { emailRedirectTo: `${SITE_URL}/login?confirmed=1` },
      });
      if (error) return Response.json({ error: error.message }, { status: 400 });
      return Response.json({ success: true, message: `Confirmation email sent again to ${email}.` });
    }

    // send_reset: same link and email as the self-service "Forgot password?".
    const { data: link, error: linkError } = await admin.auth.admin.generateLink({
      type: "recovery",
      email,
      options: { redirectTo: `${SITE_URL}/auth/confirm` },
    });
    const hashed = link?.properties?.hashed_token;
    if (linkError || !hashed) return Response.json({ error: linkError?.message || "Couldn't create a reset link." }, { status: 400 });
    const resetLink = `${SITE_URL}/auth/confirm?token_hash=${hashed}&type=recovery`;
    if (!process.env.RESEND_API_KEY) {
      return Response.json({ error: "Email sending isn't set up on this server." }, { status: 503 });
    }
    const res = await sendResendEmailAlways(
      {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: "MinuteFlow <noreply@minuteflow.click>",
          to: [email],
          subject: "Reset your MinuteFlow password",
          html: clientResetEmail(resetLink),
        }),
      },
      { type: "password_reset", label: email, sublabel: "Client support" }
    );
    if (!res.ok) return Response.json({ error: "The reset link was made but the email didn't send." }, { status: 500 });
    return Response.json({ success: true, message: `Password reset email sent to ${email}.` });
  }

  // set_type: correct whether a client is AAO (no payroll access) or
  // independent — e.g. someone from AAO who signed up without the AAO link.
  if (action === "set_type") {
    const clientType = body?.clientType;
    if (!orgId || (clientType !== "aao" && clientType !== "independent")) {
      return Response.json({ error: "orgId and clientType (aao | independent) are required" }, { status: 400 });
    }
    const admin = serviceClient();
    const allowed = await visibleOrgIds(admin, caller);
    if (allowed && !allowed.includes(orgId)) return Response.json({ error: "Not found" }, { status: 404 });
    const { data: updated, error } = await admin
      .from("organizations")
      .update({ client_type: clientType })
      .eq("id", orgId)
      .select("id");
    if (error) return Response.json({ error: error.message }, { status: 500 });
    if (!updated?.length) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ success: true, message: clientType === "aao" ? "Marked as an AAO client." : "Marked as an independent client." });
  }

  // set_billing_client: which billing client's invoices this company sees in
  // its Admin → Billing. Finance staff only; null clears it.
  if (action === "set_billing_client") {
    if (!caller.seesAll) return Response.json({ error: "Only finance admins can change billing." }, { status: 403 });
    const raw = (body as { billingClientId?: unknown } | null)?.billingClientId;
    const billingClientId = raw === null ? null : typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
    if (!orgId || billingClientId === undefined) {
      return Response.json({ error: "orgId and billingClientId (a number, or null) are required" }, { status: 400 });
    }
    const admin = serviceClient();
    const { data: org } = await admin.from("organizations").select("id").eq("id", orgId).maybeSingle();
    if (!org) return Response.json({ error: "Not found" }, { status: 404 });
    if (billingClientId === null) {
      const { error } = await admin.from("organization_billing_clients").delete().eq("organization_id", orgId);
      if (error) return Response.json({ error: error.message }, { status: 500 });
      return Response.json({ success: true, message: "Billing disconnected — this client sees no invoices now." });
    }
    const { data: billed } = await admin.from("clients").select("id, name").eq("id", billingClientId).maybeSingle();
    if (!billed) return Response.json({ error: "That billing client doesn't exist." }, { status: 400 });
    const { error } = await admin
      .from("organization_billing_clients")
      .upsert({ organization_id: orgId, client_id: billingClientId, set_by: caller.userId, updated_at: new Date().toISOString() }, { onConflict: "organization_id" });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    return Response.json({ success: true, message: `Now shows ${billed.name}'s invoices in this client's Billing.` });
  }

  if (!orgId || !vaId || (action !== "add_va" && action !== "remove_va")) {
    return Response.json({ error: "action (add_va | remove_va | set_type), orgId and vaId are required" }, { status: 400 });
  }

  const admin = serviceClient();
  const allowed = await visibleOrgIds(admin, caller);
  if (allowed && !allowed.includes(orgId)) return Response.json({ error: "Not found" }, { status: 404 });

  if (action === "add_va") {
    const { data: va } = await admin.from("profiles").select("role, is_active").eq("id", vaId).maybeSingle();
    if (!va || va.role !== "va" || va.is_active === false) {
      return Response.json({ error: "Only an active VA can be added to a client's team." }, { status: 400 });
    }
    const now = new Date().toISOString();
    const { data: existing } = await admin
      .from("organization_members")
      .select("id, status")
      .eq("organization_id", orgId)
      .eq("va_id", vaId)
      .maybeSingle();
    const { error } = existing
      ? await admin.from("organization_members").update({ status: "active", joined_at: now }).eq("id", existing.id)
      : await admin
          .from("organization_members")
          .insert({ organization_id: orgId, va_id: vaId, status: "active", invited_by: caller.userId, joined_at: now });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    return Response.json({ success: true, message: "Added to the client's team." });
  }

  const { data: removed, error } = await admin
    .from("organization_members")
    .delete()
    .eq("organization_id", orgId)
    .eq("va_id", vaId)
    .select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!removed?.length) return Response.json({ error: "That VA isn't on this client's team." }, { status: 404 });
  const unassigned = await unassignOpenOrgTasks(admin, orgId, vaId);
  return Response.json({
    success: true,
    message: unassigned > 0 ? `Removed, and taken off ${unassigned} open task${unassigned === 1 ? "" : "s"}.` : "Removed from the client's team.",
  });
}

/** Same look as the self-service reset email (actions/auth.ts). */
function clientResetEmail(resetLink: string): string {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin: 0; padding: 0; background-color: #faf6f0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
  <div style="max-width: 480px; margin: 0 auto; padding: 32px 16px;">
    <div style="background: #fff; border-radius: 12px; border: 1px solid #e8e0d4; overflow: hidden;">
      <div style="padding: 28px 32px; border-bottom: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.8px; color: #9e9080; margin-bottom: 4px;">MinuteFlow</div>
        <div style="font-size: 22px; font-weight: 700; color: #c0704e;">Reset Your Password</div>
      </div>
      <div style="padding: 28px 32px;">
        <p style="font-size: 14px; color: #3d2b1f; line-height: 1.6; margin: 0 0 24px;">
          The MinuteFlow team sent you this link to set a new password for your account.
        </p>
        <a href="${resetLink}" style="display: inline-block; background: #c0704e; color: #fff; font-size: 14px; font-weight: 600; padding: 12px 28px; border-radius: 8px; text-decoration: none;">Reset Password</a>
        <p style="font-size: 12px; color: #9e9080; margin: 24px 0 0; line-height: 1.6;">
          This link expires in 1 hour. If you didn't ask for help with your password, you can ignore this email.
        </p>
      </div>
      <div style="padding: 16px 32px; background: #faf6f0; border-top: 1px solid #e8e0d4; text-align: center;">
        <div style="font-size: 11px; color: #9e9080;">MinuteFlow · noreply@minuteflow.click</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}
