"use client";

import { useMemo, useState } from "react";
import { formatDuration } from "@/lib/utils";
import {
  ReportFilters,
  exportLogsCsv,
  normalizeCategory,
  periodLabel,
  rangeBounds,
  useClientReport,
  useClientTimezone,
  type RangeKey,
  type ReportLog,
} from "@/components/clientReportsShared";

// Insights → Report for a client, in the staff Reports layout
// (src/app/(app)/(monitoring)/reports/page.tsx): filter row, Overview +
// Categories cards, Daily Hours chart and the Projects / Tasks / Team
// breakdown. Only this client's work is counted.

const CAT_BAR: Record<string, string> = {
  task: "bg-terracotta",
  break: "bg-amber",
  communication: "bg-slate-blue",
  personal: "bg-clay-rose",
  planning: "bg-amber",
  collaboration: "bg-terracotta",
  "wizard time": "bg-walnut",
};
const BAR_COLORS = [
  "var(--color-terracotta)",
  "var(--color-sage)",
  "var(--color-amber)",
  "var(--color-clay-rose)",
  "var(--color-slate-blue)",
  "var(--color-walnut)",
];

function dayKey(iso: string, tz: string) {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
}

function buildDays(range: RangeKey, bounds: { start: string; end: string }, tz: string, logs: ReportLog[]) {
  // One bar per day (per month for This Year), billable time only — as staff.
  const sums = new Map<string, number>();
  const keyOf = (iso: string) => (range === "year" ? dayKey(iso, tz).slice(0, 7) : dayKey(iso, tz));
  for (const l of logs) if (l.billable) sums.set(keyOf(l.start_time), (sums.get(keyOf(l.start_time)) ?? 0) + (l.duration_ms || 0));

  const out: { key: string; label: string; ms: number }[] = [];
  if (range === "year") {
    const year = dayKey(bounds.start, tz).slice(0, 4);
    for (let m = 1; m <= 12; m++) {
      const k = `${year}-${String(m).padStart(2, "0")}`;
      out.push({ key: k, label: new Date(Number(year), m - 1, 1).toLocaleDateString("en-US", { month: "short" }), ms: sums.get(k) ?? 0 });
    }
    return out;
  }
  const startMs = new Date(bounds.start).getTime();
  const endMs = new Date(bounds.end).getTime();
  for (let t = startMs + 12 * 3600000; t <= endMs; t += 86400000) {
    const iso = new Date(t).toISOString();
    const k = dayKey(iso, tz);
    if (out.some((d) => d.key === k)) continue;
    const label =
      range === "month"
        ? String(Number(k.slice(8, 10)))
        : new Date(iso).toLocaleDateString("en-US", { weekday: "short", timeZone: tz });
    out.push({ key: k, label, ms: sums.get(k) ?? 0 });
  }
  return out;
}

export default function ClientReportPanel() {
  const tz = useClientTimezone();
  const [range, setRange] = useState<RangeKey>("week");
  const [va, setVa] = useState("all");
  const [tab, setTab] = useState<"project" | "task" | "team">("project");
  const bounds = useMemo(() => (tz ? rangeBounds(range, tz) : null), [tz, range]);
  const data = useClientReport(bounds);

  const logs = useMemo(() => (data?.logs ?? []).filter((l) => va === "all" || l.user_id === va), [data, va]);
  const work = useMemo(() => logs.filter((l) => l.category !== "Clock Out"), [logs]);

  const totalMs = work.reduce((a, l) => a + (l.duration_ms || 0), 0);
  const billableMs = work.filter((l) => l.billable).reduce((a, l) => a + (l.duration_ms || 0), 0);
  const wizardMs = work.reduce((a, l) => a + (l.form_fill_ms || 0), 0);
  const fixedCount = work.filter((l) => l.billing_type === "fixed").length;
  const inProgress = work.filter((l) => l.progress === "in_progress" || (!l.end_time && !l.progress)).length;
  const completed = work.filter((l) => l.progress === "completed").length;
  const onHold = work.filter((l) => l.progress === "on_hold").length;

  const categories = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of work) {
      const c = normalizeCategory(l.category);
      m.set(c, (m.get(c) ?? 0) + (l.duration_ms || 0));
    }
    const list = [...m.entries()].map(([name, ms]) => ({ name, ms })).sort((a, b) => a.name.localeCompare(b.name));
    if (wizardMs > 0) list.push({ name: "Wizard Time", ms: wizardMs });
    return list;
  }, [work, wizardMs]);

  const breakdown = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of work) {
      const k = tab === "project" ? l.project || "Client Work" : tab === "task" ? l.task_name || "Untitled" : l.va_name;
      m.set(k, (m.get(k) ?? 0) + (l.duration_ms || 0));
    }
    return [...m.entries()].map(([name, ms]) => ({ name, ms })).sort((a, b) => b.ms - a.ms);
  }, [work, tab]);
  const maxBreak = Math.max(1, ...breakdown.map((b) => b.ms));

  const days = useMemo(() => (bounds && tz ? buildDays(range, bounds, tz, work) : []), [range, bounds, tz, work]);
  const maxDay = Math.max(1, ...days.map((d) => d.ms));

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Reports</h1>
          <p className="mt-0.5 text-[13px] text-bark">{bounds && tz ? periodLabel(range, bounds, tz) : " "}</p>
        </div>
        <ReportFilters
          team={data?.team ?? []}
          va={va}
          onVa={setVa}
          range={range}
          onRange={setRange}
          onExport={() => tz && exportLogsCsv(logs, tz, `MinuteFlow-Report-${range}.csv`)}
        />
      </div>

      {!data || !tz ? (
        <div className="space-y-4">
          <div className="h-40 animate-pulse rounded-xl border border-sand bg-white" />
          <div className="h-56 animate-pulse rounded-xl border border-sand bg-white" />
        </div>
      ) : (
        <>
          <div className="mb-6 grid gap-4 grid-cols-1 lg:grid-cols-[3fr_2fr]">
            {/* Overview */}
            <div className="rounded-xl border border-sand bg-white px-5 py-4">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">Overview</div>
              <div className="flex flex-wrap gap-x-6 gap-y-4">
                <div>
                  <div className="font-serif text-xl font-bold text-espresso">{formatDuration(totalMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Total Logged</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-sage">{formatDuration(billableMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Billable</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-walnut">{formatDuration(wizardMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Wizard Time</div>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-x-6 gap-y-4 border-t border-parchment pt-4">
                <div>
                  <div className="font-serif text-xl font-bold text-espresso">{work.length}</div>
                  <div className="text-[10px] text-bark mt-0.5">Total Entries</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-sage">{work.length - fixedCount}</div>
                  <div className="text-[10px] text-bark mt-0.5">Time-based</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-slate-blue">{fixedCount}</div>
                  <div className="text-[10px] text-bark mt-0.5">Output Based</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-clay-rose">{data.submissions}</div>
                  <div className="text-[10px] text-bark mt-0.5">Submissions</div>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-3 border-t border-parchment pt-3">
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-terracotta"></span>
                  <span className="text-[11px] font-semibold">{inProgress}</span>
                  <span className="text-[10px] text-bark">In Progress</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-sage"></span>
                  <span className="text-[11px] font-semibold">{completed}</span>
                  <span className="text-[10px] text-bark">Completed</span>
                </div>
                {onHold > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber"></span>
                    <span className="text-[11px] font-semibold">{onHold}</span>
                    <span className="text-[10px] text-bark">On Hold</span>
                  </div>
                )}
              </div>
            </div>

            {/* Categories */}
            <div className="rounded-xl border border-sand bg-white px-5 py-4">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">Categories</div>
              <div className="space-y-1.5">
                {categories.map((cat) => {
                  const pct = totalMs > 0 ? (cat.ms / totalMs) * 100 : 0;
                  return (
                    <div key={cat.name} className="flex items-center gap-2">
                      <span className="text-[11px] text-espresso w-[128px] truncate">{cat.name}</span>
                      <div className="flex-1 h-1.5 rounded bg-parchment overflow-hidden">
                        <div className={`h-full rounded ${CAT_BAR[cat.name.toLowerCase()] || "bg-bark"}`} style={{ width: `${Math.max(pct, 2)}%` }} />
                      </div>
                      <span className="text-[11px] font-semibold text-espresso w-[60px] text-right">{formatDuration(cat.ms)}</span>
                    </div>
                  );
                })}
                {categories.length === 0 && <span className="text-[11px] text-bark">No data</span>}
              </div>
            </div>
          </div>

          {/* Daily Hours */}
          <div className="mb-6 rounded-xl border border-sand bg-white">
            <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
              <h3 className="text-sm font-bold text-espresso">{range === "year" ? "Monthly Hours" : "Daily Hours"}</h3>
              <span className="text-[11px] text-bark">{range === "today" ? "Today" : range === "week" ? "This week" : range === "month" ? "This month" : "This year"}</span>
            </div>
            <div className="flex items-end gap-1.5 px-5 py-5 overflow-x-auto" style={{ height: 220 }}>
              {days.map((d) => {
                const has = d.ms > 0;
                return (
                  <div key={d.key} className="flex flex-1 min-w-[18px] flex-col items-center gap-1.5">
                    <span className="text-[10px] font-bold text-espresso whitespace-nowrap">{has ? formatDuration(d.ms) : "—"}</span>
                    <div
                      className="w-full rounded-t-md bg-sage"
                      style={{ height: `${has ? Math.max((d.ms / maxDay) * 140, 4) : 2}px`, opacity: has ? 1 : 0.2 }}
                    />
                    <span className="text-[10px] font-semibold text-bark">{d.label}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Breakdown */}
          <div className="mb-6 rounded-xl border border-sand bg-white">
            <div className="flex justify-center border-b border-parchment px-5 py-3">
              <div className="flex gap-1">
                {([
                  ["project", "Projects"],
                  ["task", "Tasks"],
                  ["team", "Team"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setTab(key)}
                    className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
                      tab === key ? "bg-sage text-white" : "bg-stone/10 text-stone hover:bg-stone/20"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="px-5 py-4">
              {breakdown.length === 0 ? (
                <p className="text-[13px] text-bark">No data yet</p>
              ) : (
                breakdown.map((item, i) => (
                  <div key={item.name} className="flex w-full items-center gap-3.5 py-3 border-b border-parchment last:border-b-0">
                    <div className="flex-1 text-[13px] font-semibold text-espresso truncate">{item.name}</div>
                    <div className="flex-[2] h-2 overflow-hidden rounded bg-parchment">
                      <div className="h-full rounded" style={{ width: `${(item.ms / maxBreak) * 100}%`, backgroundColor: BAR_COLORS[i % BAR_COLORS.length] }} />
                    </div>
                    <div className="w-[70px] text-right font-serif text-sm font-bold text-sage">{formatDuration(item.ms)}</div>
                  </div>
                ))
              )}
            </div>
          </div>
          {data.truncated && <p className="text-[11px] text-stone">Showing the first 3,000 entries for this period.</p>}
        </>
      )}
    </>
  );
}
