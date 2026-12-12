"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDuration } from "@/lib/utils";

type ClientType = "aao" | "independent";
type OrgRow = {
  id: string;
  name: string;
  clientType: ClientType;
  ownerName: string;
  ownerEmail: string | null;
  createdAt: string;
  newThisWeek: boolean;
  lastLoginAt: string | null;
  lastWorkAt: string | null;
  activity: Activity;
  coAdmins: number;
  activeVas: number;
  invitedVas: number;
  hoursThisMonthMs: number;
  assignedAdmins: { id: string; name: string }[];
};
type Detail = {
  org: { id: string; name: string; createdAt: string; clientType: ClientType; hoursThisMonthMs: number };
  /** Finance staff only (null for everyone else). */
  billing: { clientId: number | null; options: Array<{ id: number; name: string; active: boolean }> } | null;
  owner: ClientLogin | null;
  coAdmins: ClientLogin[];
  vas: { id: string; name: string; status: string; orgRole: string; since: string; hoursThisMonthMs: number }[];
  tasks: { id: number; name: string; status: string; dueDate: string | null; archived: boolean; assignees: { name: string; status: string | null }[] }[];
};
type Person = { id: string; name: string };
type Activity = "active" | "quiet" | "never";
type ClientLogin = { id: string; name: string; active: boolean; email: string | null; lastSignInAt: string | null; confirmed: boolean };

const ACTIVITY_BADGE: Record<Activity, { cls: string; label: string }> = {
  active: { cls: "bg-sage-soft text-sage border-sage/20", label: "Active" },
  quiet: { cls: "bg-amber-soft text-amber border-amber-200", label: "Quiet" },
  never: { cls: "bg-stone/10 text-stone border-stone/20", label: "Never used" },
};

function shortDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "never";
}

function SummaryStat({ value, label }: { value: number; label: string }) {
  return (
    <div className="rounded-xl border border-sand bg-white px-4 py-3">
      <div className="font-serif text-2xl font-bold text-espresso">{value}</div>
      <div className="mt-0.5 text-[11px] font-semibold text-bark">{label}</div>
    </div>
  );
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
  paid: "bg-purple-50 text-purple-600 border-purple-200",
  cancelled: "bg-red-50 text-red-500 border-red-200",
};

/** AAO = came through AAO (no payroll access); Independent = signed up on their own. */
function TypeBadge({ type }: { type: ClientType }) {
  return type === "aao" ? (
    <span className={`${BADGE} bg-sage-soft text-sage border-sage/20`}>AAO</span>
  ) : (
    <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>Independent</span>
  );
}

function hours(ms: number): string {
  return ms > 0 ? formatDuration(ms) : "0h";
}

/**
 * Admin → Client Accounts. The agency's view of its MinuteFlow client
 * companies: who runs each one, its VAs and their hours this month (the
 * agency still pays them), and its tasks. Toni sees every client and assigns
 * admins; an assigned admin sees only their clients. Fix-it tools: add one
 * of our VAs to a client's team, or take one off.
 */
export default function AdminClientAccountsTab() {
  const [orgs, setOrgs] = useState<OrgRow[] | null>(null);
  const [seesAll, setSeesAll] = useState(false);
  const [assignable, setAssignable] = useState<Person[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [activityFilter, setActivityFilter] = useState<Activity | "all">("all");

  const [reloadKey, setReloadKey] = useState(0);
  const loadList = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/client-orgs", { cache: "no-store" })
      .then(async (res) => ({ ok: res.ok, json: await res.json().catch(() => ({})) }))
      .then(({ ok, json }) => {
        if (cancelled) return;
        if (!ok) {
          setError(json.error ?? "Couldn't load client accounts.");
          setOrgs([]);
          return;
        }
        setOrgs(json.orgs ?? []);
        setSeesAll(Boolean(json.seesAll));
        setAssignable(json.assignable ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  if (orgs === null) return <div className="h-48 animate-pulse rounded-xl border border-sand bg-white" />;

  const q = search.trim().toLowerCase();
  const shownOrgs = orgs.filter(
    (o) =>
      (activityFilter === "all" || o.activity === activityFilter) &&
      (!q || [o.name, o.ownerName, o.ownerEmail ?? ""].some((v) => v.toLowerCase().includes(q)))
  );

  if (openId) {
    return (
      <ClientOrgDetail
        orgId={openId}
        seesAll={seesAll}
        assignable={assignable}
        assigned={orgs.find((o) => o.id === openId)?.assignedAdmins ?? []}
        onBack={() => {
          setOpenId(null);
          void loadList();
        }}
      />
    );
  }

  return (
    <div className="space-y-3">
      {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-600">{error}</div>}
      <div className="flex items-start justify-between gap-3">
        <p className="text-[12px] text-stone">
          {seesAll
            ? "Every client company using MinuteFlow. Assign admins to a client so they can see it too."
            : "The client companies you're assigned to."}
        </p>
        <CopyAaoLink />
      </div>
      {orgs.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <SummaryStat value={orgs.length} label="Client companies" />
          <SummaryStat value={orgs.filter((o) => o.activity === "active").length} label="Active (last 14 days)" />
          <SummaryStat value={orgs.filter((o) => o.clientType === "aao").length} label="AAO" />
          <SummaryStat
            value={orgs.filter((o) => o.newThisWeek).length}
            label="New this week"
          />
        </div>
      )}
      {orgs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1.5">
            {(["all", "active", "quiet", "never"] as const).map((a) => (
              <button
                key={a}
                type="button"
                onClick={() => setActivityFilter(a)}
                className={`px-3 py-1 rounded-lg text-[10px] font-semibold transition-colors ${
                  activityFilter === a ? "bg-sage text-white" : "bg-stone/10 text-stone hover:bg-stone/20"
                }`}
              >
                {a === "all" ? "All" : ACTIVITY_BADGE[a].label}
              </button>
            ))}
          </div>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, owner or email…"
            className="flex-1 min-w-[200px] rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          />
        </div>
      )}
      {orgs.length === 0 ? (
        <div className="rounded-xl border border-sand bg-white p-6 text-center text-xs text-stone">
          {seesAll ? "No client accounts yet." : "You're not assigned to any client yet."}
        </div>
      ) : (
        <div className="rounded-xl border border-sand bg-white p-4 space-y-1.5">
          {shownOrgs.length === 0 && <p className="py-3 text-center text-xs text-stone">No client matches that search.</p>}
          {shownOrgs.map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => setOpenId(o.id)}
              className="w-full text-left flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white hover:bg-cream transition-colors"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="flex items-center gap-2 text-[13px] font-semibold text-espresso leading-tight">
                  {o.name}
                  <TypeBadge type={o.clientType} />
                  <span className={`${BADGE} ${ACTIVITY_BADGE[o.activity].cls}`}>{ACTIVITY_BADGE[o.activity].label}</span>
                </span>
                <span className="text-[11px] font-semibold text-walnut">{hours(o.hoursThisMonthMs)} this month</span>
              </div>
              <div className="text-[11px] text-stone/80">
                Owner: {o.ownerName}
                {o.ownerEmail ? ` (${o.ownerEmail})` : ""} · Signed up {shortDate(o.createdAt)} · Last login {shortDate(o.lastLoginAt)} · Last VA work {shortDate(o.lastWorkAt)}
              </div>
              <div className="text-[11px] text-stone/80">
                {o.coAdmins} co-admin{o.coAdmins === 1 ? "" : "s"} · {o.activeVas} VA{o.activeVas === 1 ? "" : "s"}
                {o.invitedVas > 0 ? ` (+${o.invitedVas} invited)` : ""}
                {" · "}
                {o.assignedAdmins.length > 0 ? `Assigned: ${o.assignedAdmins.map((a) => a.name).join(", ")}` : "No admin assigned"}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ClientOrgDetail({
  orgId,
  seesAll,
  assignable,
  assigned,
  onBack,
}: {
  orgId: string;
  seesAll: boolean;
  assignable: Person[];
  assigned: Person[];
  onBack: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [agencyVas, setAgencyVas] = useState<Person[]>([]);
  const [addVaId, setAddVaId] = useState("");
  const [adminIds, setAdminIds] = useState<string[]>(assigned.map((a) => a.id));
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const [detailKey, setDetailKey] = useState(0);
  const load = useCallback(async () => setDetailKey((k) => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/admin/client-orgs?id=${orgId}`, { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as Detail) : null))
      .then((d) => {
        if (cancelled) return;
        if (d) setDetail(d);
        else setNotFound(true);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, detailKey]);

  useEffect(() => {
    fetch("/api/team-members", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) =>
        setAgencyVas(
          ((d.members ?? []) as Array<{ id: string; full_name: string | null; username: string | null; role?: string }>)
            .filter((m) => !m.role || m.role === "va")
            .map((m) => ({ id: m.id, name: m.full_name || m.username || "Unknown" }))
        )
      )
      .catch(() => {});
  }, []);

  const act = async (key: string, method: string, body: unknown) => {
    setBusy(key);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/client-orgs", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      setMessage({ ok: res.ok, text: res.ok ? json.message ?? "Saved." : json.error ?? "Something went wrong." });
      if (res.ok) await load();
      return res.ok;
    } finally {
      setBusy(null);
    }
  };

  if (notFound) {
    return (
      <div className="rounded-xl border border-sand bg-white p-6 text-center space-y-3">
        <p className="text-xs text-stone">This client account isn&apos;t available any more.</p>
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-lg border border-sand px-3 py-1.5 text-[12px] font-medium text-bark transition-all hover:border-terracotta hover:text-terracotta cursor-pointer"
        >
          ← All clients
        </button>
      </div>
    );
  }
  if (!detail) return <div className="h-48 animate-pulse rounded-xl border border-sand bg-white" />;
  const onTeam = new Set(detail.vas.map((v) => v.id));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-lg border border-sand px-3 py-1.5 text-[12px] font-medium text-bark transition-all hover:border-terracotta hover:text-terracotta cursor-pointer"
        >
          ← All clients
        </button>
        <h3 className="text-sm font-bold text-espresso">{detail.org.name}</h3>
        <TypeBadge type={detail.org.clientType} />
        <span className="text-[11px] text-stone">{hours(detail.org.hoursThisMonthMs)} this month</span>
        {/* Read-only snapshot of what this client sees — for support. */}
        <a
          href={`/clients/${orgId}/view`}
          target="_blank"
          rel="noopener noreferrer"
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-sand px-3 py-1.5 text-[12px] font-medium text-bark transition-all hover:border-terracotta hover:text-terracotta"
        >
          View as client ↗
        </a>
      </div>

      {message && (
        <div className={`rounded-lg px-4 py-2 text-xs ${message.ok ? "border border-sage bg-sage-soft text-sage" : "border border-red-200 bg-red-50 text-red-600"}`}>
          {message.text}
        </div>
      )}

      {/* Client type */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Client type</h3>
        <p className="text-[11px] text-stone">
          AAO clients came through AAO — we pay their VAs, so they never get payroll access. Independent clients signed up on their own.
        </p>
        <div className="flex items-center gap-2">
          <select
            value={detail.org.clientType}
            disabled={busy === "type"}
            onChange={(e) => act("type", "POST", { action: "set_type", orgId, clientType: e.target.value })}
            className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
          >
            <option value="aao">AAO</option>
            <option value="independent">Independent</option>
          </select>
        </div>
      </div>

      {/* Billing — which invoices this client sees in their Admin → Billing */}
      {detail.billing && (
        <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Billing</h3>
          <p className="text-[11px] text-stone">
            Pick who this company&apos;s invoices are made out to. They&apos;ll see those invoices (sent, overdue, partly paid and paid — never drafts) in their Admin → Billing.
          </p>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-walnut">Bills as</span>
            <select
              value={detail.billing.clientId ?? ""}
              disabled={busy === "billing"}
              onChange={(e) =>
                act("billing", "POST", {
                  action: "set_billing_client",
                  orgId,
                  billingClientId: e.target.value === "" ? null : Number(e.target.value),
                })
              }
              className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
            >
              <option value="">Not connected</option>
              {detail.billing.options.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.active ? "" : " (inactive)"}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* People who run it */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Client admins</h3>
        <div className="space-y-1.5">
          {detail.owner && (
            <div className="flex items-center justify-between gap-2 py-2.5 px-3 rounded-lg border border-sand bg-white">
              <span>
                <span className="block text-[13px] font-semibold text-espresso">{detail.owner.name}</span>
                <span className="block text-[11px] text-stone/80">
                  {detail.owner.email ?? "—"} · Last login {shortDate(detail.owner.lastSignInAt)}
                </span>
                <SupportButtons orgId={orgId} login={detail.owner} />
              </span>
              <span className={`${BADGE} bg-plum-soft text-plum border-plum/20`}>Owner</span>
            </div>
          )}
          {detail.coAdmins.map((c) => (
            <div key={c.id} className="flex items-center justify-between gap-2 py-2.5 px-3 rounded-lg border border-sand bg-white">
              <span>
                <span className="block text-[13px] font-semibold text-espresso">{c.name}</span>
                <span className="block text-[11px] text-stone/80">
                  {c.email ?? "—"} · Last login {shortDate(c.lastSignInAt)}
                </span>
                <SupportButtons orgId={orgId} login={c} />
              </span>
              <span className={`${BADGE} ${c.active ? "bg-slate-blue-soft text-slate-blue border-slate-blue/20" : "bg-stone/10 text-stone border-stone/20"}`}>
                {c.active ? "Co-admin" : "Removed"}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* VAs */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">VAs on this client</h3>
          <span className="text-[11px] text-stone">Hours this month</span>
        </div>
        {detail.vas.length === 0 ? (
          <p className="py-4 text-center text-xs text-stone">No VAs on this client yet.</p>
        ) : (
          <div className="space-y-1.5">
            {detail.vas.map((v) => (
              <div key={v.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{v.name}</span>
                    <div className="text-[11px] text-stone/80">
                      {v.status === "active" ? `${v.orgRole === "manager" ? "Manager" : "VA"} · since ${v.since.slice(0, 10)}` : "Invited by the client — not accepted yet"}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[12px] font-semibold text-walnut">{hours(v.hoursThisMonthMs)}</span>
                    {confirmRemove !== v.id && (
                      <button
                        type="button"
                        onClick={() => setConfirmRemove(v.id)}
                        className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                {confirmRemove === v.id && (
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-terracotta-soft/50 px-3 py-2">
                    <span className="text-[11px] text-espresso">
                      Take {v.name} off {detail.org.name}? They also come off its unfinished tasks.
                    </span>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmRemove(null)}
                        className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busy === `remove-${v.id}`}
                        onClick={async () => {
                          await act(`remove-${v.id}`, "POST", { action: "remove_va", orgId, vaId: v.id });
                          setConfirmRemove(null);
                        }}
                        className="px-3 py-1 rounded-lg bg-terracotta text-white text-[10px] font-semibold hover:bg-terracotta/90 transition-colors disabled:opacity-50"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <select
            value={addVaId}
            onChange={(e) => setAddVaId(e.target.value)}
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          >
            <option value="">Add one of our VAs to this client…</option>
            {agencyVas
              .filter((v) => !onTeam.has(v.id))
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={!addVaId || busy === "add"}
            onClick={async () => {
              if (await act("add", "POST", { action: "add_va", orgId, vaId: addVaId })) setAddVaId("");
            }}
            className="shrink-0 px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
          >
            Add VA
          </button>
        </div>
      </div>

      {/* Assigned admins (Founder only) */}
      {seesAll && (
        <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Assigned admins</h3>
          <p className="text-[11px] text-stone">Admins assigned here can see this client in Client Accounts. You always see every client.</p>
          <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-lg border border-sand bg-white p-1.5">
            {assignable.map((p) => (
              <label key={p.id} className="flex items-center gap-2 rounded px-1.5 py-1 text-[12px] cursor-pointer hover:bg-cream">
                <input
                  type="checkbox"
                  checked={adminIds.includes(p.id)}
                  onChange={() => setAdminIds((cur) => (cur.includes(p.id) ? cur.filter((x) => x !== p.id) : [...cur, p.id]))}
                  className="accent-terracotta"
                />
                <span className="truncate text-espresso">{p.name}</span>
              </label>
            ))}
          </div>
          <button
            type="button"
            disabled={busy === "assign"}
            onClick={() => act("assign", "PATCH", { orgId, adminIds })}
            className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
          >
            Save assigned admins
          </button>
        </div>
      )}

      {/* Tasks */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Tasks</h3>
        {detail.tasks.length === 0 ? (
          <p className="py-4 text-center text-xs text-stone">No tasks yet.</p>
        ) : (
          <div className="space-y-1.5">
            {detail.tasks.map((t) => (
              <div key={t.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[13px] font-semibold text-espresso leading-tight">{t.name}</span>
                  <span className={`${BADGE} ${STATUS_BADGE[t.status] ?? "bg-stone/10 text-stone border-stone/20"}`}>
                    {t.archived ? "archived" : t.status.replace(/_/g, " ")}
                  </span>
                </div>
                <div className="text-[11px] text-stone/80">
                  {t.assignees.length ? t.assignees.map((a) => a.name).join(", ") : "Unassigned"}
                  {t.dueDate ? ` · due ${t.dueDate}` : ""}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** The AAO signup link: whoever signs up through it creates their own
 *  organization, recorded as an AAO client. */
function CopyAaoLink() {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        const link = `${window.location.origin}/signup-client?from=aao`;
        try {
          await navigator.clipboard.writeText(link);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          window.prompt("Copy the AAO signup link:", link);
        }
      }}
      className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-sand px-3 py-1.5 text-[12px] font-medium text-bark transition-all hover:border-terracotta hover:text-terracotta cursor-pointer"
    >
      {copied ? "Copied!" : "Copy AAO signup link"}
    </button>
  );
}

/** Help a client who can't get in: email them a password reset, or resend the
 *  "Confirm my email" email if they never confirmed. */
function SupportButtons({ orgId, login }: { orgId: string; login: ClientLogin }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (action: "send_reset" | "resend_confirmation") => {
    setBusy(action);
    setMsg(null);
    const res = await fetch("/api/admin/client-orgs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, orgId, profileId: login.id }),
    });
    const d = await res.json().catch(() => ({}));
    setBusy(null);
    setMsg({ ok: res.ok, text: d.message || d.error || (res.ok ? "Done." : "Something went wrong.") });
  };
  if (!login.email) return null;
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {!login.confirmed && (
        <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-amber-soft text-amber border-amber-200">
          Email not confirmed
        </span>
      )}
      <button
        type="button"
        onClick={() => run("send_reset")}
        disabled={busy !== null}
        className="px-2 py-0.5 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-50"
      >
        {busy === "send_reset" ? "Sending…" : "Send password reset"}
      </button>
      {!login.confirmed && (
        <button
          type="button"
          onClick={() => run("resend_confirmation")}
          disabled={busy !== null}
          className="px-2 py-0.5 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-50"
        >
          {busy === "resend_confirmation" ? "Sending…" : "Resend confirmation"}
        </button>
      )}
      {msg && <span className={`text-[10px] font-medium ${msg.ok ? "text-sage" : "text-terracotta"}`}>{msg.text}</span>}
    </span>
  );
}
