"use client";

import { useEffect, useState } from "react";
import {
  getTodayBoundsInTimezone,
  getWeekBoundsInTimezone,
  getMonthBoundsInTimezone,
  getYearBoundsInTimezone,
  formatDuration,
} from "@/lib/utils";

// Shared pieces for the client's Insights → Report / Time Log, which mirror
// the staff Reports and Time Log pages. Data: /api/client-admin/report (this
// client's work only).

export type ReportLog = {
  id: number;
  user_id: string;
  va_name: string;
  task_name: string | null;
  category: string | null;
  project: string | null;
  account: string | null;
  start_time: string;
  end_time: string | null;
  duration_ms: number | null;
  billable: boolean | null;
  form_fill_ms: number | null;
  progress: string | null;
  billing_type: string | null;
  client_memo: string | null;
  is_manual: boolean | null;
  screenshot_count: number;
  screenshot_ids: string[];
};

export type ReportData = {
  timezone: string;
  team: { id: string; name: string }[];
  submissions: number;
  truncated: boolean;
  logs: ReportLog[];
};

export type RangeKey = "today" | "week" | "month" | "year";
export const RANGE_LABEL: Record<RangeKey, string> = { today: "Today", week: "This Week", month: "This Month", year: "This Year" };

export function rangeBounds(range: RangeKey, tz: string) {
  return { today: getTodayBoundsInTimezone, week: getWeekBoundsInTimezone, month: getMonthBoundsInTimezone, year: getYearBoundsInTimezone }[range](tz);
}

/** Category badge colours — same map as the staff Time Log. */
export const CAT_COLORS: Record<string, string> = {
  Task: "bg-terracotta-soft text-terracotta",
  Communication: "bg-slate-blue-soft text-slate-blue",
  Message: "bg-slate-blue-soft text-slate-blue",
  Meeting: "bg-terracotta-soft text-terracotta",
  Planning: "bg-amber-soft text-amber",
  Sorting: "bg-amber-soft text-amber",
  "Sorting Tasks": "bg-amber-soft text-amber",
  Collaboration: "bg-terracotta-soft text-terracotta",
  Personal: "bg-parchment text-walnut",
  Break: "bg-amber-soft text-amber",
  "Clock Out": "bg-stone/10 text-stone",
};

/** The org's timezone (from the client's team context). */
export function useClientTimezone(): string | null {
  const [tz, setTz] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/team-context", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { timezone?: string } | null) => {
        if (!cancelled) setTz(d?.timezone || "UTC");
      })
      .catch(() => {
        if (!cancelled) setTz("UTC");
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return tz;
}

/** Fetch this client's entries for [start, end]; null while loading. */
export function useClientReport(bounds: { start: string; end: string } | null): ReportData | null {
  const [data, setData] = useState<{ key: string; value: ReportData } | null>(null);
  const key = bounds ? `${bounds.start}|${bounds.end}` : "";
  useEffect(() => {
    if (!bounds) return;
    let cancelled = false;
    fetch(`/api/client-admin/report?start=${encodeURIComponent(bounds.start)}&end=${encodeURIComponent(bounds.end)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { timezone: "UTC", team: [], submissions: 0, truncated: false, logs: [] }))
      .then((d: ReportData) => {
        if (!cancelled) setData({ key, value: d });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return data && data.key === key ? data.value : null;
}

const FILTER_BTN = "rounded-lg px-4 py-2 text-[13px] font-semibold transition-all";
const FILTER_ON = "bg-white text-espresso border border-sand shadow-sm";
const FILTER_OFF = "bg-parchment text-walnut border border-sand hover:bg-sand";

/** The staff Reports filter row: team picker, date range buttons, Export CSV. */
export function ReportFilters({
  team,
  va,
  onVa,
  range,
  onRange,
  onExport,
}: {
  team: { id: string; name: string }[];
  va: string;
  onVa: (v: string) => void;
  range: RangeKey;
  onRange: (r: RangeKey) => void;
  onExport?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        value={va}
        onChange={(e) => onVa(e.target.value)}
        className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] font-semibold text-espresso shadow-sm outline-none focus:border-terracotta"
      >
        <option value="all">All Team</option>
        {team.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
      {(["today", "week", "month", "year"] as RangeKey[]).map((r) => (
        <button key={r} onClick={() => onRange(r)} className={`${FILTER_BTN} ${range === r ? FILTER_ON : FILTER_OFF}`}>
          {RANGE_LABEL[r]}
        </button>
      ))}
      {onExport && (
        <button onClick={onExport} className={`${FILTER_BTN} ${FILTER_OFF}`}>
          Export CSV
        </button>
      )}
    </div>
  );
}

/** Period subtitle in the staff style, e.g. "Week of December 7 – 13, 2026". */
export function periodLabel(range: RangeKey, bounds: { start: string; end: string }, tz: string): string {
  const s = new Date(bounds.start);
  const e = new Date(bounds.end);
  if (range === "today") return s.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: tz });
  if (range === "week")
    return `Week of ${s.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: tz })} – ${e.toLocaleDateString("en-US", { day: "numeric", year: "numeric", timeZone: tz })}`;
  if (range === "month") return s.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });
  return s.toLocaleDateString("en-US", { year: "numeric", timeZone: tz });
}

/** Download the shown entries as CSV (client memo only — never internal notes). */
export function exportLogsCsv(logs: ReportLog[], tz: string, filename: string) {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [
    ["Date", "VA", "Project", "Task", "Category", "Start", "End", "Duration", "Billable", "Client memo"],
    ...logs.map((l) => [
      new Date(l.start_time).toLocaleDateString("en-CA", { timeZone: tz }),
      l.va_name,
      l.project ?? "",
      l.task_name ?? "",
      l.category ?? "",
      new Date(l.start_time).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }),
      l.end_time ? new Date(l.end_time).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }) : "live",
      formatDuration(l.duration_ms || 0),
      l.billable ? "Yes" : "No",
      l.client_memo ?? "",
    ]),
  ];
  const blob = new Blob([rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Folds old category spellings into one label (same as staff Reports). */
export function normalizeCategory(raw: string | null | undefined): string {
  const value = (raw || "Task").trim();
  const key = value.toLowerCase().replace(/[\s_-]+/g, "");
  const canonical: Record<string, string> = {
    sortingtasks: "Planning",
    sorting: "Planning",
    message: "Communication",
    meeting: "Collaboration",
    clockin: "Clock In",
    clockout: "Clock Out",
    task: "Task",
    tasks: "Task",
  };
  return canonical[key] || value;
}
