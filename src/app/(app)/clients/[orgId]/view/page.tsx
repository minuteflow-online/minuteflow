import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { serviceClient, orgOwnedLogIds } from "@/lib/clientAdminAccess";
import { hasAdminPanelAccess, hasFinancialAccess } from "@/lib/financialAccess";
import { formatDateLocalTZ, formatDuration } from "@/lib/utils";
import { isOnBreak, isOnPersonal } from "@/lib/breakState";

export const dynamic = "force-dynamic";

/*
 * "View as client" — a read-only snapshot of what one client company sees in
 * MinuteFlow, for helping them when they're stuck. Same approach as the staff
 * "login-as" VA view: it never signs in as the client, it reads their data on
 * the server and shows it here, so nothing on this page can change their
 * account.
 *
 * Who may open it: the same people who can see that client under Clients —
 * Founder/CEO and Accounting see every client, other admin-panel staff only
 * the ones assigned to them.
 */

type ActiveTask = { logId?: number | string; task_name?: string; account?: string; isBreak?: boolean; category?: string } | null;

/** ISO time N days ago — kept outside the component (render stays pure). */
function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString();
}

const BADGE = "text-[10px] font-semibold px-2 py-[2px] rounded-full border";
const STATUS_BADGE: Record<string, string> = {
  pending: "bg-stone/10 text-stone border-stone/20",
  on_queue: "bg-stone/10 text-stone border-stone/20",
  in_progress: "bg-amber-50 text-amber-500 border-amber-200",
  submitted: "bg-sky-50 text-sky-600 border-sky-200",
  reviewing: "bg-violet-50 text-violet-600 border-violet-200",
  revision_needed: "bg-amber-50 text-amber-600 border-amber-200",
  approved: "bg-emerald-50 text-emerald-600 border-emerald-200",
  completed: "bg-sage-soft text-sage border-sage/20",
  cancelled: "bg-red-50 text-red-500 border-red-200",
};
const LIVE_BADGE: Record<string, { cls: string; label: string }> = {
  live: { cls: "bg-sage-soft text-sage border-sage/20", label: "Working" },
  break: { cls: "bg-amber-soft text-amber border-amber-200", label: "On break" },
  personal: { cls: "bg-slate-blue-soft text-slate-blue border-slate-blue/20", label: "Personal" },
  off: { cls: "bg-stone/10 text-stone border-stone/20", label: "Offline" },
};

function label(s: string) {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function Card({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">{title}</h3>
        {count !== undefined && <span className="text-[11px] text-stone">{count}</span>}
      </div>
      {children}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="text-[12px] text-stone">{text}</p>;
}

function Row({ title, badge, meta }: { title: string; badge?: React.ReactNode; meta?: string }) {
  return (
    <div className="flex flex-col gap-1 py-2 px-3 rounded-lg border border-sand bg-white">
      <div className="flex items-start justify-between gap-2">
        <span className="text-[13px] font-semibold text-espresso leading-tight">{title}</span>
        {badge}
      </div>
      {meta && <div className="text-[11px] text-stone/80">{meta}</div>}
    </div>
  );
}

export default async function ViewAsClientPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;

  // ── Who's asking ──
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const { data: me } = await supabase.from("profiles").select("role, department").eq("id", user.id).single();
  if (!hasAdminPanelAccess(me)) redirect("/dashboard");

  const admin = serviceClient();
  if (!hasFinancialAccess(me)) {
    const { data: assigned } = await admin
      .from("organization_agency_admins")
      .select("organization_id")
      .eq("admin_id", user.id)
      .eq("organization_id", orgId)
      .maybeSingle();
    if (!assigned) redirect("/admin?tab=client_accounts");
  }

  const { data: org } = await admin
    .from("organizations")
    .select("id, name, client_type, created_at, owner_profile_id, track_messaging_time, quick_pick_message, quick_pick_planning")
    .eq("id", orgId)
    .maybeSingle();
  if (!org) redirect("/admin?tab=client_accounts");

  const { data: tzRow } = await admin.from("organization_settings").select("timezone").limit(1).single();
  const timezone = (tzRow?.timezone as string) || "UTC";
  const todayStr = formatDateLocalTZ(new Date(), timezone);
  const weekAgo = daysAgoIso(7);

  // ── Everything the client sees, read on the server ──
  const [
    { data: clientLogins },
    { data: members },
    { data: tasks },
    { data: logs },
    { data: topics },
    { data: broadcasts },
    { data: sops },
    { data: requests },
    { data: feedback },
    { data: bankProjects },
    { data: bankTasks },
  ] = await Promise.all([
    admin.from("profiles").select("id, full_name").eq("role", "client").eq("organization_id", orgId),
    admin.from("organization_members").select("va_id, status").eq("organization_id", orgId),
    admin
      .from("assigned_tasks")
      .select("id, task_name, project, status, due_date, created_at, archived_at, assigned_task_assignees(va_id, status)")
      .eq("organization_id", orgId)
      .is("deleted_at", null)
      .is("archived_at", null)
      .order("created_at", { ascending: false })
      .limit(40),
    admin
      .from("time_logs")
      .select("id, user_id, task_name, category, duration_ms, start_time")
      .eq("organization_id", orgId)
      .is("deleted_at", null)
      .gte("start_time", weekAgo)
      .order("start_time", { ascending: false })
      .limit(40),
    admin
      .from("project_messages")
      .select("id, title, created_at")
      .eq("organization_id", orgId)
      .is("deleted_at", null)
      .is("archived_at", null)
      .order("created_at", { ascending: false })
      .limit(8),
    admin.from("org_broadcasts").select("id, title, created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(5),
    admin.from("org_resources").select("id, title").eq("organization_id", orgId).order("sort_order").limit(10),
    admin
      .from("org_va_requests")
      .select("id, user_id, subject, type, status, created_at")
      .eq("organization_id", orgId)
      .order("created_at", { ascending: false })
      .limit(10),
    admin
      .from("org_va_feedback")
      .select("id, user_id, subject, status, created_at")
      .eq("organization_id", orgId)
      .order("created_at", { ascending: false })
      .limit(10),
    admin.from("org_projects").select("id, name").eq("organization_id", orgId),
    admin.from("org_task_library").select("id").eq("organization_id", orgId),
  ]);

  const loginIds = Array.from(
    new Set([org.owner_profile_id as string | null, ...(clientLogins ?? []).map((c) => c.id as string)].filter((v): v is string => Boolean(v)))
  );
  const vaIds = (members ?? []).map((m) => m.va_id as string);
  const peopleIds = Array.from(
    new Set([
      ...loginIds,
      ...vaIds,
      ...(tasks ?? []).flatMap((t) => ((t.assigned_task_assignees ?? []) as { va_id: string | null }[]).map((a) => a.va_id ?? "")),
      ...(logs ?? []).map((l) => l.user_id as string),
      ...(requests ?? []).map((r) => r.user_id as string),
      ...(feedback ?? []).map((f) => f.user_id as string),
    ].filter(Boolean))
  );
  const [{ data: people }, { data: sessions }, { data: personalTasks }, { data: bugs }] = await Promise.all([
    peopleIds.length
      ? admin.from("profiles").select("id, full_name").in("id", peopleIds)
      : Promise.resolve({ data: [] as { id: string; full_name: string | null }[] }),
    vaIds.length
      ? admin.from("sessions").select("user_id, clocked_in, active_task").in("user_id", vaIds)
      : Promise.resolve({ data: [] as { user_id: string; clocked_in: boolean; active_task: ActiveTask }[] }),
    loginIds.length
      ? admin.from("client_personal_tasks").select("id, task_name, completed").in("user_id", loginIds).order("sort_order").limit(10)
      : Promise.resolve({ data: [] as { id: number; task_name: string; completed: boolean }[] }),
    loginIds.length
      ? admin.from("bug_reports").select("id, title, status, report_type, created_at").in("user_id", loginIds).order("created_at", { ascending: false }).limit(5)
      : Promise.resolve({ data: [] as { id: number; title: string; status: string; report_type: string | null; created_at: string }[] }),
  ]);
  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string) || "Unknown"]));

  // Live status the way the client's team monitor shows it: another
  // account's work is never named, only "Working on another account".
  const activeLogIds = (sessions ?? [])
    .map((s) => Number((s.active_task as ActiveTask)?.logId))
    .filter((n) => Number.isFinite(n));
  const ownedActive = await orgOwnedLogIds(admin, orgId, activeLogIds);
  const team = (members ?? []).map((m) => {
    const s = (sessions ?? []).find((x) => x.user_id === m.va_id);
    const active = s?.active_task as ActiveTask;
    let status: keyof typeof LIVE_BADGE = "off";
    let doing = "No activity today";
    if (s?.clocked_in && active) {
      if (isOnBreak(active)) {
        status = "break";
        doing = "On break";
      } else if (isOnPersonal(active)) {
        status = "personal";
        doing = "Personal time";
      } else if (ownedActive.has(Number(active.logId))) {
        status = "live";
        doing = active.task_name || "Working";
      } else {
        status = "live";
        doing = "Working on another account";
      }
    }
    const todayMs = (logs ?? [])
      .filter((l) => l.user_id === m.va_id && formatDateLocalTZ(new Date(l.start_time as string), timezone) === todayStr)
      .reduce((a, l) => a + ((l.duration_ms as number) || 0), 0);
    return { id: m.va_id as string, name: nameOf.get(m.va_id as string) ?? "Unknown", invited: m.status !== "active", status, doing, todayMs };
  });

  const pendingRequests = (requests ?? []).filter((r) => r.status === "pending");
  const newFeedback = (feedback ?? []).filter((f) => f.status === "new");
  const when = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

  return (
    <div className="space-y-6">
      {/* Read-only banner */}
      <div className="rounded-xl border border-amber-200 bg-amber-soft px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[13px] font-semibold text-espresso">
            Viewing as {org.name as string} · read-only
          </p>
          <p className="text-[11px] text-walnut">
            What this client sees in MinuteFlow right now. You&apos;re not signed in as them, and nothing here changes their account.
          </p>
        </div>
        <Link
          href="/admin?tab=client_accounts"
          className="shrink-0 px-3 py-1.5 rounded-lg border border-sand bg-white text-[11px] font-semibold text-walnut hover:border-terracotta hover:text-terracotta transition-colors"
        >
          ← Back to Client Accounts
        </Link>
      </div>

      <div>
        <h1 className="font-serif text-2xl font-bold text-espresso">{org.name as string}</h1>
        <p className="mt-0.5 text-[13px] text-bark">
          {org.client_type === "aao" ? "AAO client" : "Independent client"} · on MinuteFlow since {when(org.created_at as string)} · run by{" "}
          {loginIds.map((id) => nameOf.get(id) ?? "Unknown").join(", ") || "—"}
        </p>
      </div>

      {/* Dashboard */}
      <div className="grid gap-5 grid-cols-1 lg:grid-cols-[1fr_1fr_280px]">
        <Card title="Assigned Tasks" count={(tasks ?? []).length}>
          {(tasks ?? []).length === 0 ? (
            <Empty text="No open tasks." />
          ) : (
            <div className="space-y-1.5">
              {(tasks ?? []).slice(0, 12).map((t) => {
                const who = ((t.assigned_task_assignees ?? []) as { va_id: string | null }[])
                  .map((a) => (a.va_id ? nameOf.get(a.va_id) ?? "Unknown" : null))
                  .filter(Boolean)
                  .join(", ");
                return (
                  <Row
                    key={t.id as number}
                    title={t.task_name as string}
                    badge={<span className={`${BADGE} shrink-0 ${STATUS_BADGE[t.status as string] ?? STATUS_BADGE.pending}`}>{label(t.status as string)}</span>}
                    meta={[who || "Unassigned", t.project as string | null, t.due_date ? `due ${when(t.due_date as string)}` : null].filter(Boolean).join(" · ")}
                  />
                );
              })}
            </div>
          )}
        </Card>

        <Card title="Messages · General" count={(topics ?? []).length}>
          {(topics ?? []).length === 0 ? (
            <Empty text="No topics yet." />
          ) : (
            <div className="space-y-1.5">
              {(topics ?? []).map((m) => (
                <Row key={m.id as string} title={(m.title as string) || "Untitled"} meta={when(m.created_at as string)} />
              ))}
            </div>
          )}
        </Card>

        <div className="space-y-5">
          <Card title="Your Team" count={team.length}>
            {team.length === 0 ? (
              <Empty text="No VAs yet — they'd see “Add a VA first”." />
            ) : (
              <div className="space-y-1.5">
                {team.map((v) => (
                  <Row
                    key={v.id}
                    title={v.name}
                    badge={
                      <span className={`${BADGE} shrink-0 ${v.invited ? "bg-stone/10 text-stone border-stone/20" : LIVE_BADGE[v.status].cls}`}>
                        {v.invited ? "Invited" : LIVE_BADGE[v.status].label}
                      </span>
                    }
                    meta={v.invited ? "Hasn't accepted yet" : `${v.doing} · ${formatDuration(v.todayMs)} today`}
                  />
                ))}
              </div>
            )}
          </Card>
          <Card title="My Tasks" count={(personalTasks ?? []).length}>
            {(personalTasks ?? []).length === 0 ? (
              <Empty text="Nothing on their list." />
            ) : (
              <div className="space-y-1">
                {(personalTasks ?? []).map((p) => (
                  <p key={p.id as number} className={`text-[12px] ${p.completed ? "text-stone line-through" : "text-espresso"}`}>
                    {p.task_name as string}
                  </p>
                ))}
              </div>
            )}
          </Card>
          <Card title="Settings">
            <div className="space-y-1 text-[12px] text-espresso">
              <p>Messaging time billable: <b>{org.track_messaging_time ? "On" : "Off"}</b></p>
              <p>Quick Pick “Message”: <b>{org.quick_pick_message ? "On" : "Off"}</b></p>
              <p>Quick Pick “Planning”: <b>{org.quick_pick_planning ? "On" : "Off"}</b></p>
            </div>
          </Card>
        </div>
      </div>

      <Card title="Activity · last 7 days" count={(logs ?? []).length}>
        {(logs ?? []).length === 0 ? (
          <Empty text="No VA work logged for them in the last 7 days." />
        ) : (
          <div className="space-y-1.5">
            {(logs ?? []).slice(0, 15).map((l) => (
              <Row
                key={l.id as number}
                title={(l.task_name as string) || "Task"}
                meta={`${nameOf.get(l.user_id as string) ?? "Unknown"} · ${l.category ?? "Task"} · ${formatDuration((l.duration_ms as number) || 0)} · ${when(l.start_time as string)}`}
              />
            ))}
          </div>
        )}
      </Card>

      {/* Admin pages */}
      <div className="grid gap-5 grid-cols-1 md:grid-cols-2">
        <Card title="Requests from VAs" count={pendingRequests.length}>
          {(requests ?? []).length === 0 ? (
            <Empty text="No requests." />
          ) : (
            <div className="space-y-1.5">
              {(requests ?? []).slice(0, 6).map((r) => (
                <Row
                  key={r.id as number}
                  title={r.subject as string}
                  badge={<span className={`${BADGE} shrink-0 ${r.status === "pending" ? "bg-amber-soft text-amber border-amber-200" : "bg-stone/10 text-stone border-stone/20"}`}>{label(r.status as string)}</span>}
                  meta={`${nameOf.get(r.user_id as string) ?? "Unknown"} · ${label(r.type as string)} · ${when(r.created_at as string)}`}
                />
              ))}
            </div>
          )}
        </Card>
        <Card title="VA Feedback" count={newFeedback.length}>
          {(feedback ?? []).length === 0 ? (
            <Empty text="No feedback." />
          ) : (
            <div className="space-y-1.5">
              {(feedback ?? []).slice(0, 6).map((f) => (
                <Row
                  key={f.id as number}
                  title={f.subject as string}
                  badge={<span className={`${BADGE} shrink-0 ${f.status === "new" ? "bg-amber-soft text-amber border-amber-200" : "bg-stone/10 text-stone border-stone/20"}`}>{label(f.status as string)}</span>}
                  meta={`${nameOf.get(f.user_id as string) ?? "Unknown"} · ${when(f.created_at as string)}`}
                />
              ))}
            </div>
          )}
        </Card>
        <Card title="Broadcasts" count={(broadcasts ?? []).length}>
          {(broadcasts ?? []).length === 0 ? (
            <Empty text="None sent." />
          ) : (
            <div className="space-y-1.5">
              {(broadcasts ?? []).map((b) => (
                <Row key={b.id as string} title={b.title as string} meta={when(b.created_at as string)} />
              ))}
            </div>
          )}
        </Card>
        <Card title="VA Resources & Task Bank">
          <div className="space-y-1 text-[12px] text-espresso">
            <p><b>{(sops ?? []).length}</b> SOP{(sops ?? []).length === 1 ? "" : "s"}{(sops ?? []).length ? `: ${(sops ?? []).map((s) => s.title as string).slice(0, 4).join(", ")}` : ""}</p>
            <p><b>{(bankProjects ?? []).length}</b> project{(bankProjects ?? []).length === 1 ? "" : "s"}, <b>{(bankTasks ?? []).length}</b> task{(bankTasks ?? []).length === 1 ? "" : "s"} in their task bank</p>
          </div>
        </Card>
        <Card title="Their Bug Reports" count={(bugs ?? []).length}>
          {(bugs ?? []).length === 0 ? (
            <Empty text="They haven't reported anything." />
          ) : (
            <div className="space-y-1.5">
              {(bugs ?? []).map((b) => (
                <Row
                  key={b.id as number}
                  title={b.title as string}
                  badge={<span className={`${BADGE} shrink-0 bg-stone/10 text-stone border-stone/20`}>{label(b.status as string)}</span>}
                  meta={`${b.report_type === "feature" ? "Feature request" : "Bug"} · ${when(b.created_at as string)}`}
                />
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
