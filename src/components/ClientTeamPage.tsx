"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDuration, getInitials, getAvatarColor } from "@/lib/utils";

// Insights → Team for a client, in the same layout as the staff Team page
// (src/app/(app)/(monitoring)/team/page.tsx): header counts, date buttons,
// status filter pills + member picker, the four stat cards, and the compact
// member cards with Current/Last Task, Show Tasks and the Today / Tasks /
// Screenshots footer. Classes are lifted from there. Data comes from
// /api/client-admin/team-monitor, which only counts work done for this
// client — another account's work shows as "Working on another account".

type Range = "today" | "week" | "month";
type Status = "live" | "personal" | "break" | "off";
type Log = { id: number; task_name: string | null; category: string | null; start_time: string; end_time: string | null; duration_ms: number | null };
type Member = {
  profile: { id: string; full_name: string; position: string | null };
  status: Status;
  currentTask: string;
  workingForOrg: boolean;
  todayHoursMs: number;
  todayTasks: number;
  todayScreenshots: number;
  periodHoursMs: number;
  periodTasks: number;
  periodScreenshots: number;
  periodLogs: Log[];
};

const RANGE_LABEL: Record<Range, string> = { today: "Today", week: "This Week", month: "This Month" };

const STATUS_CONFIG: Record<Status, { label: string; bgClass: string; textClass: string }> = {
  live: { label: "Working", bgClass: "bg-sage-soft", textClass: "text-sage" },
  personal: { label: "Personal", bgClass: "bg-clay-rose-soft", textClass: "text-clay-rose" },
  break: { label: "On Break", bgClass: "bg-amber-soft", textClass: "text-amber" },
  off: { label: "Offline", bgClass: "bg-parchment", textClass: "text-stone" },
};

type Filter = "all" | "working" | "on-break" | "away";
const matches = (f: Filter, s: Status) =>
  f === "all" || (f === "working" && (s === "live" || s === "personal")) || (f === "on-break" && s === "break") || (f === "away" && s === "off");

function StatCard({ value, label, color }: { value: string | number; label: string; color: "green" | "terra" | "gold" | "default" }) {
  const colorClass = { green: "text-sage", terra: "text-terracotta", gold: "text-amber", default: "text-espresso" }[color];
  return (
    <div className="rounded-xl border border-sand bg-white px-5 py-[18px]">
      <div className={`font-serif text-[28px] font-bold ${colorClass}`}>{value}</div>
      <div className="mt-1 text-[11px] font-semibold text-bark">{label}</div>
    </div>
  );
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function MemberCard({ member, range, onChanged }: { member: Member; range: Range; onChanged: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmOut, setConfirmOut] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { profile, status } = member;
  const cfg = STATUS_CONFIG[status];
  const isToday = range === "today";
  const logs = [...member.periodLogs].sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());
  const last = logs[logs.length - 1];
  const taskName =
    status === "off" ? (last?.task_name ?? null) : member.workingForOrg ? member.currentTask : status === "live" ? "Working on another account" : member.currentTask;
  const taskMeta =
    status === "off"
      ? last
        ? `${last.category ?? "Task"} · ${fmtTime(last.start_time)}`
        : "No recent activity"
      : status === "live" && !member.workingForOrg
        ? "Not on your work right now"
        : "Right now";

  const act = async (kind: "capture" | "clockout") => {
    setBusy(kind);
    setNote(null);
    const res = await fetch(kind === "capture" ? "/api/client-admin/capture-now" : "/api/client-admin/force-clock-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetUserId: profile.id }),
    });
    const d = await res.json().catch(() => ({}));
    setBusy(null);
    setConfirmOut(false);
    setNote(res.ok ? (kind === "capture" ? "Screenshot requested." : "Clocked out.") : d.error || "Couldn't do that right now.");
    if (res.ok && kind === "clockout") onChanged();
  };

  return (
    <div className="overflow-hidden rounded-xl border border-sand bg-white transition-all hover:shadow-[0_4px_16px_rgba(0,0,0,.06)]">
      {/* Top: Avatar + Name + Status */}
      <div className="flex items-center gap-3.5 px-5 pt-5 pb-4">
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-base font-bold text-white"
          style={{ backgroundColor: getAvatarColor(profile.id) }}
        >
          {getInitials(profile.full_name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-bold text-espresso">{profile.full_name}</div>
          <div className="text-[11px] text-bark">{profile.position || "Team Member"}</div>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-[3px] text-[10px] font-semibold ${cfg.bgClass} ${cfg.textClass}`}>{cfg.label}</span>
      </div>

      {/* Task Info */}
      <div className="px-5 pb-4">
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.5px] text-bark">
          {status === "off" ? "Last Task" : "Current Task"}
        </div>
        <div className="text-[13px] font-semibold text-espresso">{taskName || "—"}</div>
        <div className="mt-0.5 text-[11px] text-stone">{taskMeta}</div>
      </div>

      {/* Expandable Task List Toggle */}
      {logs.length > 0 && (
        <div className="px-5 pb-3">
          <button
            onClick={() => setExpanded(!expanded)}
            className="w-full flex items-center justify-between py-1.5 px-3 rounded-lg bg-parchment/50 hover:bg-parchment text-[11px] font-semibold text-bark cursor-pointer transition-colors"
          >
            <span>{expanded ? "Hide" : "Show"} Tasks ({logs.length})</span>
            <span className="text-[9px]">{expanded ? "▲" : "▼"}</span>
          </button>
          {expanded && (
            <div className="mt-2 space-y-1">
              {logs.map((l) => (
                <div key={l.id} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11px]">
                  <span className="min-w-0 truncate text-espresso">{l.task_name || "Task"}</span>
                  <span className="shrink-0 text-stone">
                    {isToday ? fmtTime(l.start_time) : new Date(l.start_time).toLocaleDateString("en-US", { month: "short", day: "numeric" })} ·{" "}
                    {formatDuration(l.duration_ms || 0)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Client actions — only while they're on your work (the routes check too) */}
      {isToday && status === "live" && member.workingForOrg && (
        <div className="px-5 pb-3 flex flex-wrap items-center gap-2">
          <button
            onClick={() => act("capture")}
            disabled={busy !== null}
            className="flex-1 py-1.5 rounded-lg bg-parchment text-walnut border border-sand text-[11px] font-semibold transition-all hover:bg-sand disabled:opacity-50"
          >
            {busy === "capture" ? "Requesting…" : "Capture Now"}
          </button>
          {confirmOut ? (
            <button
              onClick={() => act("clockout")}
              disabled={busy !== null}
              className="flex-1 py-1.5 rounded-lg bg-terracotta text-white border border-terracotta text-[11px] font-semibold disabled:opacity-50"
            >
              {busy === "clockout" ? "Clocking out…" : "Confirm clock out"}
            </button>
          ) : (
            <button
              onClick={() => setConfirmOut(true)}
              className="flex-1 py-1.5 rounded-lg bg-parchment text-bark border border-sand text-[11px] font-semibold transition-all hover:bg-terracotta-soft hover:text-terracotta hover:border-terracotta"
            >
              Force Clock Out
            </button>
          )}
        </div>
      )}
      {note && <p className="px-5 pb-3 text-[11px] font-medium text-sage">{note}</p>}

      {/* Stats Footer */}
      <div className="grid grid-cols-3 border-t border-parchment bg-parchment/30">
        <div className="border-r border-parchment p-3 text-center">
          <div className={`text-sm font-bold ${status !== "off" ? "text-sage" : "text-espresso"}`}>{formatDuration(member.periodHoursMs)}</div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">{isToday ? "Today" : "Total"}</div>
        </div>
        <div className="border-r border-parchment p-3 text-center">
          <div className="text-sm font-bold text-espresso">{member.periodTasks}</div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">Tasks</div>
        </div>
        <div className="p-3 text-center">
          <div className="text-sm font-bold text-espresso">{member.periodScreenshots}</div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">Screenshots</div>
        </div>
      </div>
    </div>
  );
}

export default function ClientTeamPage() {
  const [range, setRange] = useState<Range>("today");
  const [members, setMembers] = useState<Member[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [memberFilter, setMemberFilter] = useState("all");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/client-admin/team-monitor?range=${range}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { members: [] }))
      .then((d: { members?: Member[] }) => {
        if (!cancelled) setMembers(d.members ?? []);
      })
      .catch(() => {
        if (!cancelled) setMembers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [range, reloadKey]);

  // Same refresh rhythm as the live monitor: statuses change through the day.
  useEffect(() => {
    const t = setInterval(() => setReloadKey((k) => k + 1), 60000);
    return () => clearInterval(t);
  }, []);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);
  const pickRange = (r: Range) => {
    if (r === range) return;
    setMembers(null);
    setRange(r);
  };

  const all = members ?? [];
  const activeCount = all.filter((m) => m.status === "live" || m.status === "personal").length;
  const onBreakCount = all.filter((m) => m.status === "break").length;
  const counts: Record<Filter, number> = {
    all: all.length,
    working: activeCount,
    "on-break": onBreakCount,
    away: all.filter((m) => m.status === "off").length,
  };
  const shown = all.filter((m) => matches(filter, m.status) && (memberFilter === "all" || m.profile.id === memberFilter));
  const isToday = range === "today";

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Team</h1>
          <p className="mt-0.5 text-[13px] text-bark">
            {all.length} members &middot; {activeCount} currently active
            {!isToday && <span className="ml-1.5 text-terracotta font-semibold">&middot; Viewing: {RANGE_LABEL[range]}</span>}
          </p>
        </div>
      </div>

      {/* Date Range Controls */}
      <div className="mb-6 flex flex-wrap items-center gap-2">
        {(["today", "week", "month"] as Range[]).map((r) => (
          <button
            key={r}
            onClick={() => pickRange(r)}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all cursor-pointer ${
              range === r ? "bg-white text-espresso border border-sand shadow-sm" : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            {RANGE_LABEL[r]}
          </button>
        ))}
      </div>

      {/* Status Filter + Member Filter */}
      {all.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          {(["all", "working", "on-break", "away"] as const).map((f) => {
            const labels = { all: "All", working: "Working", "on-break": "On Break", away: "Offline" };
            const colors = {
              all: "text-espresso border-sand",
              working: "text-sage border-sage/40",
              "on-break": "text-amber border-amber/40",
              away: "text-stone border-sand",
            };
            const activeColors = {
              all: "bg-parchment text-espresso border-sand",
              working: "bg-sage-soft text-sage border-sage/40",
              "on-break": "bg-amber-soft text-amber border-amber/40",
              away: "bg-parchment text-stone border-sand",
            };
            return (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`rounded-full px-4 py-1.5 text-[12px] font-semibold border transition-all cursor-pointer ${
                  filter === f ? activeColors[f] : `bg-white ${colors[f]} hover:bg-parchment`
                }`}
              >
                {labels[f]}
                <span className="ml-1.5 opacity-60">({counts[f]})</span>
              </button>
            );
          })}
          <select
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
            className="ml-2 rounded-full border border-sand px-3 py-1.5 text-[12px] font-semibold text-espresso bg-white outline-none cursor-pointer hover:bg-parchment transition-colors"
          >
            <option value="all">All Members</option>
            {all.map((m) => (
              <option key={m.profile.id} value={m.profile.id}>
                {m.profile.full_name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Stats Row */}
      <div className="mb-6 grid gap-4 grid-cols-2 lg:grid-cols-4">
        <StatCard value={activeCount} label="Active Now" color="green" />
        <StatCard value={all.reduce((a, m) => a + m.periodTasks, 0)} label={`Tasks ${isToday ? "Today" : ""}`} color="terra" />
        <StatCard value={formatDuration(all.reduce((a, m) => a + m.periodHoursMs, 0))} label={`Team Total ${isToday ? "Today" : ""}`} color="default" />
        <StatCard value={onBreakCount} label="On Break" color="gold" />
      </div>

      {/* Team Grid */}
      {members === null ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-52 animate-pulse rounded-xl border border-sand bg-white" />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <div className="rounded-xl border border-sand bg-white p-8 text-center">
          <p className="text-sm text-bark">
            {all.length === 0 ? "No VAs on your team yet. Invite one from Admin → Team." : "No members match this filter right now."}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {shown.map((m) => (
            <MemberCard key={m.profile.id} member={m} range={range} onChanged={reload} />
          ))}
        </div>
      )}
    </>
  );
}
