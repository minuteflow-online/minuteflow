"use client";

import { useMemo, useState } from "react";
import { formatDuration, getDayBoundsInTimezone, getMonthBoundsForDate } from "@/lib/utils";
import {
  CAT_COLORS,
  exportLogsCsv,
  normalizeCategory,
  useClientReport,
  useClientTimezone,
  type ReportLog,
} from "@/components/clientReportsShared";

// Insights → Time Log for a client, in the staff Time Log layout
// (src/app/(app)/(monitoring)/timelog/page.tsx): VA filter + Export CSV, the
// ← → / Today / date picker navigator with Day · Week · Month, the week strip,
// the timeline table and the summary footer. Read-only — a client doesn't add,
// edit or delete their VAs' time. Only this client's work is shown; memos are
// the client memo only.

type Mode = "day" | "week" | "month";

function ymd(d: Date, tz: string) {
  return d.toLocaleDateString("en-CA", { timeZone: tz });
}
function addDays(d: Date, n: number) {
  return new Date(d.getTime() + n * 86400000);
}
/** Monday of the week containing d (in tz), at local noon to stay clear of DST edges. */
function mondayOf(d: Date, tz: string) {
  const [y, m, day] = ymd(d, tz).split("-").map(Number);
  const local = new Date(Date.UTC(y, m - 1, day, 12));
  const dow = local.getUTCDay();
  return addDays(local, dow === 0 ? -6 : 1 - dow);
}

function SummaryItem({ value, label, colorClass }: { value: string; label: string; colorClass: string }) {
  return (
    <div>
      <div className={`font-serif text-lg font-bold ${colorClass}`}>{value}</div>
      <div className="mt-0.5 text-[10px] font-semibold text-bark">{label}</div>
    </div>
  );
}

function fmtTime(iso: string, tz: string) {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz });
}

export default function ClientTimeLogPanel() {
  const tz = useClientTimezone();
  const [anchor, setAnchor] = useState(() => new Date());
  const [mode, setMode] = useState<Mode>("day");
  const [va, setVa] = useState("all");
  const [openId, setOpenId] = useState<number | null>(null);

  // Fetch the whole week (for the strip) or the whole month, then narrow.
  const fetchBounds = useMemo(() => {
    if (!tz) return null;
    if (mode === "month") return getMonthBoundsForDate(anchor, tz);
    const mon = mondayOf(anchor, tz);
    return { start: getDayBoundsInTimezone(mon, tz).start, end: getDayBoundsInTimezone(addDays(mon, 6), tz).end };
  }, [tz, mode, anchor]);
  const data = useClientReport(fetchBounds);

  const all = useMemo(() => (data?.logs ?? []).filter((l) => va === "all" || l.user_id === va), [data, va]);
  const anchorKey = tz ? ymd(anchor, tz) : "";
  const todayKey = tz ? ymd(new Date(), tz) : "";
  const shown: ReportLog[] = useMemo(
    () => (mode === "day" && tz ? all.filter((l) => ymd(new Date(l.start_time), tz) === anchorKey) : all),
    [all, mode, tz, anchorKey]
  );

  const weekDays = useMemo(() => {
    if (!tz || mode === "month") return [];
    const mon = mondayOf(anchor, tz);
    return Array.from({ length: 7 }, (_, i) => {
      const d = addDays(mon, i);
      const key = ymd(d, tz);
      const dayLogs = all.filter((l) => ymd(new Date(l.start_time), tz) === key && l.category !== "Clock Out");
      return {
        key,
        date: d,
        dayName: d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
        dayNum: Number(key.slice(8, 10)),
        billableMs: dayLogs.filter((l) => l.billable).reduce((a, l) => a + (l.duration_ms || 0), 0),
        taskCount: dayLogs.filter((l) => l.category !== "Break").length,
      };
    });
  }, [tz, mode, anchor, all]);

  const work = shown.filter((l) => l.category !== "Clock Out");
  const total = work.reduce((a, l) => a + (l.duration_ms || 0), 0);
  const billable = work.filter((l) => l.billable).reduce((a, l) => a + (l.duration_ms || 0), 0);
  const taskMs = work.filter((l) => normalizeCategory(l.category) === "Task").reduce((a, l) => a + (l.duration_ms || 0), 0);
  const wizard = work.reduce((a, l) => a + (l.form_fill_ms || 0), 0);
  const fixed = work.filter((l) => l.billing_type === "fixed").length;
  const inProgress = work.filter((l) => l.progress === "in_progress" || (!l.end_time && !l.progress)).length;
  const completed = work.filter((l) => l.progress === "completed").length;

  const step = (dir: 1 | -1) =>
    setAnchor((a) => {
      if (mode === "day") return addDays(a, dir);
      if (mode === "week") return addDays(a, 7 * dir);
      const d = new Date(a);
      d.setUTCMonth(d.getUTCMonth() + dir);
      return d;
    });

  const displayLabel = !tz
    ? ""
    : mode === "day"
      ? anchor.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: tz })
      : mode === "week" && weekDays.length
        ? `${weekDays[0].date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} – ${weekDays[6].date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}`
        : anchor.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Time Log</h1>
          <p className="mt-0.5 text-[13px] text-bark">Your team&apos;s time on your work</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={va}
            onChange={(e) => setVa(e.target.value)}
            className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] font-semibold text-espresso shadow-sm outline-none focus:border-terracotta"
          >
            <option value="all">All VAs</option>
            {(data?.team ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <button
            onClick={() => tz && exportLogsCsv(shown, tz, `MinuteFlow-TimeLog-${anchorKey}.csv`)}
            className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] font-semibold text-walnut transition-all hover:bg-sand"
          >
            Export CSV
          </button>
        </div>
      </div>

      {/* Date Navigation */}
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <div className="flex gap-1">
          <button
            onClick={() => step(-1)}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
          >
            &larr;
          </button>
          <button
            onClick={() => step(1)}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
          >
            &rarr;
          </button>
        </div>
        <span className="font-serif text-base font-bold text-espresso">{displayLabel}</span>
        <button
          onClick={() => setAnchor(new Date())}
          className="ml-1 rounded-lg border border-sand bg-white px-3 py-1.5 text-xs font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
        >
          Today
        </button>
        <input
          type="date"
          value={anchorKey}
          onChange={(e) => {
            if (!e.target.value) return;
            const [y, m, d] = e.target.value.split("-").map(Number);
            setAnchor(new Date(Date.UTC(y, m - 1, d, 12)));
            setMode("day");
          }}
          className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs font-semibold text-walnut outline-none transition-colors hover:border-terracotta focus:border-terracotta"
        />
        <div className="ml-auto flex gap-1">
          {(["day", "week", "month"] as Mode[]).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold capitalize transition-all ${
                mode === m ? "bg-espresso text-cream border border-espresso" : "border border-sand bg-white text-walnut hover:border-terracotta hover:text-terracotta"
              }`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      {!data || !tz ? (
        <div className="space-y-4">
          <div className="h-24 animate-pulse rounded-xl border border-sand bg-white" />
          <div className="h-80 animate-pulse rounded-xl border border-sand bg-white" />
        </div>
      ) : (
        <>
          {/* Week Overview Cards */}
          {mode !== "month" && (
            <div className="mb-5 rounded-xl border border-sand bg-white">
              <div className="grid grid-cols-7 gap-2 p-4 max-md:grid-cols-3 max-md:gap-3">
                {weekDays.map((day) => {
                  const isSelected = mode === "day" && day.key === anchorKey;
                  const isToday = day.key === todayKey;
                  return (
                    <button
                      key={day.key}
                      onClick={() => {
                        setAnchor(day.date);
                        setMode("day");
                      }}
                      className={`rounded-[10px] px-3 py-3.5 text-center transition-all cursor-pointer ${
                        isSelected
                          ? "bg-espresso/10 border-2 border-espresso ring-1 ring-espresso/20"
                          : isToday
                            ? "bg-terracotta-soft border border-terracotta"
                            : "bg-parchment hover:bg-sand border border-transparent"
                      }`}
                    >
                      <div className="text-[10px] font-semibold uppercase tracking-[1px] text-bark">{day.dayName}</div>
                      <div className="my-1.5 font-serif text-xl font-bold text-espresso">{day.dayNum}</div>
                      <div className="text-xs font-semibold text-sage">{day.billableMs > 0 ? formatDuration(day.billableMs) : "—"}</div>
                      <div className="mt-0.5 text-[10px] text-stone">
                        {day.taskCount > 0 ? `${day.taskCount} task${day.taskCount !== 1 ? "s" : ""}` : " "}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Timeline Card */}
          <div className="rounded-xl border border-sand bg-white">
            <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
              <h3 className="text-sm font-bold text-espresso">
                {mode === "day" ? (anchorKey === todayKey ? "Today's Timeline" : "Timeline") : mode === "week" ? "This Week's Entries" : "This Month's Entries"}
              </h3>
              <span className="text-[11px] text-bark">
                {shown.length} {shown.length === 1 ? "entry" : "entries"}
              </span>
            </div>

            {shown.length === 0 ? (
              <div className="px-5 py-12 text-center">
                <p className="text-sm text-bark">No time entries for this period</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-3 py-2.5">User</th>
                      <th className="px-3 py-2.5">Project</th>
                      <th className="px-3 py-2.5">Task</th>
                      <th className="px-3 py-2.5">Category</th>
                      <th className="px-3 py-2.5 text-right">Duration</th>
                      <th className="px-3 py-2.5">Memos</th>
                      <th className="px-3 py-2.5">Screenshots</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {shown.map((log) => {
                      const live = !log.end_time;
                      const isOpen = openId === log.id;
                      return (
                        <tr
                          key={log.id}
                          onClick={() => setOpenId(isOpen ? null : log.id)}
                          className={`transition-colors cursor-pointer ${isOpen ? "bg-parchment/50" : "hover:bg-parchment/30"} ${live ? "bg-sage-soft/20" : ""}`}
                        >
                          <td className="px-3 py-2.5 align-top">
                            <div className="text-[12px] font-medium text-espresso">{log.va_name}</div>
                          </td>
                          <td className="px-3 py-2.5 align-top max-w-[140px]">
                            <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-[12px] text-espresso">{log.project || "—"}</span>
                          </td>
                          <td className="px-3 py-2.5 align-top max-w-[220px]">
                            <div className="flex items-center gap-1">
                              <span className={`font-semibold text-espresso text-[12px] ${isOpen ? "whitespace-pre-wrap break-words" : "overflow-hidden text-ellipsis whitespace-nowrap"}`}>
                                {log.task_name || "Task"}
                              </span>
                              {live && <span className="inline-block h-2 w-2 rounded-full bg-terracotta animate-pulse shrink-0" />}
                              {log.is_manual && (
                                <span className="shrink-0 inline-block py-[1px] px-1 rounded text-[8px] font-semibold bg-slate-blue-soft text-slate-blue">M</span>
                              )}
                            </div>
                            <div className="text-[10px] text-stone mt-0.5 whitespace-nowrap">
                              {mode !== "day" && `${new Date(log.start_time).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })} · `}
                              {fmtTime(log.start_time, tz)}
                            </div>
                            {isOpen && log.client_memo && (
                              <div className="mt-2 p-2 rounded bg-slate-blue-soft/50 border border-slate-blue/20 text-[11px]">
                                <span className="font-semibold text-slate-blue text-[9px] uppercase tracking-wide">Client</span>
                                <p className="text-espresso mt-0.5 whitespace-pre-wrap">{log.client_memo}</p>
                              </div>
                            )}
                          </td>
                          <td className="pl-1 pr-3 py-2.5 align-top">
                            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${CAT_COLORS[log.category ?? ""] || "bg-parchment text-bark"}`}>
                              {log.category || "Task"}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 align-top text-right">
                            <div className={`font-serif text-[13px] font-bold ${live ? "text-terracotta" : "text-sage"}`}>
                              {live ? "live" : formatDuration(log.duration_ms || 0)}
                            </div>
                            <div className="text-[10px] text-stone whitespace-nowrap">
                              {fmtTime(log.start_time, tz)}
                              {log.end_time ? ` – ${fmtTime(log.end_time, tz)}` : ""}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            {log.client_memo ? (
                              <span className="inline-block py-[1px] px-1.5 rounded text-[9px] font-semibold bg-slate-blue-soft text-slate-blue" title="Client memo — click the row">
                                C
                              </span>
                            ) : (
                              <span className="text-stone">&mdash;</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            {log.screenshot_count === 0 ? (
                              <span className="text-stone">&mdash;</span>
                            ) : (
                              <div className="flex items-center gap-1">
                                {log.screenshot_ids.map((id) => (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img key={id} src={`/api/drive-image?id=${id}`} alt="" className="h-6 w-9 rounded border border-sand object-cover" />
                                ))}
                                {log.screenshot_count > log.screenshot_ids.length && (
                                  <span className="text-[10px] text-stone">+{log.screenshot_count - log.screenshot_ids.length}</span>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Summary footer */}
            {shown.length > 0 && (
              <div className="border-t border-sand bg-parchment px-5 py-4 rounded-b-xl">
                <div className="flex flex-wrap items-end gap-7">
                  <SummaryItem value={formatDuration(total)} label="Total" colorClass="text-espresso" />
                  <SummaryItem value={formatDuration(billable)} label="Billable" colorClass="text-sage" />
                  <SummaryItem value={formatDuration(taskMs)} label="Task" colorClass="text-terracotta" />
                  <SummaryItem value={formatDuration(wizard)} label="Wizard Time" colorClass="text-walnut" />
                  <SummaryItem value={String(work.length)} label="Entries" colorClass="text-espresso" />
                </div>
                <div className="flex gap-4 mt-3 pt-3 border-t border-sand/60 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-sage"></span>
                    <span className="text-[11px] font-semibold text-espresso">{work.length - fixed}</span>
                    <span className="text-[10px] text-bark">Time-based</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-slate-blue"></span>
                    <span className="text-[11px] font-semibold text-espresso">{fixed}</span>
                    <span className="text-[10px] text-bark">Output Based</span>
                  </div>
                  <div className="w-px h-4 bg-sand/80 self-center"></div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-terracotta"></span>
                    <span className="text-[11px] font-semibold text-espresso">{inProgress}</span>
                    <span className="text-[10px] text-bark">In Progress</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-sage"></span>
                    <span className="text-[11px] font-semibold text-espresso">{completed}</span>
                    <span className="text-[10px] text-bark">Completed</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
