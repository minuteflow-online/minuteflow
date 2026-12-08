"use client";

import { useEffect, useState } from "react";
import { formatDuration, getInitials, getAvatarColor } from "@/lib/utils";
import { ProductivityMeterWidget } from "@/components/ProductivityMeterWidget";
import { ProgressBar } from "@/components/VAPerformanceMetrics";
import { ReportFilters, periodLabel, rangeBounds, useClientTimezone } from "@/components/clientReportsShared";

// The staff Progress tab (src/app/(app)/(monitoring)/reports/page.tsx,
// reportTab === "progress") for a client: one card per VA with productivity,
// hours vs the previous period, category meters and task completion. Card
// markup is lifted from there; data comes from /api/client-admin/progress,
// which only ever reads this client's own org.

type RangeKey = "today" | "week" | "month" | "year";

type Metrics = {
  totalMs: number;
  billableMs: number;
  wizardMs: number;
  taskMs: number;
  planningMs: number;
  communicationMs: number;
  collaborationMs: number;
};

type VaProgress = {
  vaId: string;
  name: string;
  position: string | null;
  current: Metrics;
  previous: Metrics;
  tasksAssigned: number;
  tasksDone: number;
};

const RANGES: { key: RangeKey; label: string; prev: string }[] = [
  { key: "today", label: "Today", prev: "yesterday" },
  { key: "week", label: "This Week", prev: "last week" },
  { key: "month", label: "This Month", prev: "last month" },
  { key: "year", label: "This Year", prev: "last year" },
];

const score = (m: Metrics) => (m.billableMs > 0 ? (m.taskMs / m.billableMs) * 100 : 0);

export default function ClientProgressPanel() {
  const [range, setRange] = useState<RangeKey>("week");
  const [vas, setVas] = useState<VaProgress[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/client-admin/progress?range=${range}`, { cache: "no-store" });
      const json = res.ok ? await res.json() : { vas: [] };
      if (!cancelled) setVas(json.vas ?? []);
    })()
      .catch(() => {
        if (!cancelled) setVas([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range]);

  const compLabel = RANGES.find((r) => r.key === range)?.prev ?? "previous period";
  const tz = useClientTimezone();
  const [va, setVa] = useState("all");
  const shownVas = (vas ?? []).filter((v) => va === "all" || v.vaId === va);

  return (
    <div className="space-y-5">
      {/* Same header + filter row as the staff Reports → Progress tab */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Reports</h1>
          <p className="mt-0.5 text-[13px] text-bark">{tz ? periodLabel(range, rangeBounds(range, tz), tz) : " "}</p>
        </div>
        <ReportFilters
          team={(vas ?? []).map((v) => ({ id: v.vaId, name: v.name }))}
          va={va}
          onVa={setVa}
          range={range}
          onRange={(r) => {
            if (r === range) return;
            setLoading(true);
            setRange(r);
          }}
        />
      </div>

      {loading || !vas ? (
        <div className="flex items-center gap-2 py-6 text-sm text-stone">
          <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
          Loading...
        </div>
      ) : vas.length === 0 ? (
        <div className="rounded-xl border border-sand bg-white px-5 py-10 text-center">
          <p className="text-[13px] text-bark">No VAs on your team yet.</p>
          <p className="mt-1 text-xs text-stone">Invite a VA from Admin → Team to see their progress here.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {shownVas.map((va) => {
            const initials = getInitials(va.name);
            const avatarColor = getAvatarColor(va.name);
            const currScore = score(va.current);
            const scoreChange = currScore - score(va.previous);
            const hoursChange =
              va.previous.totalMs > 0
                ? ((va.current.totalMs - va.previous.totalMs) / va.previous.totalMs) * 100
                : null;
            const pct = va.tasksAssigned > 0 ? (va.tasksDone / va.tasksAssigned) * 100 : null;
            const label = pct !== null ? (pct >= 90 ? "Ahead" : pct >= 70 ? "On Track" : "Behind") : null;
            const color = label === "Ahead" ? "sage" : label === "On Track" ? "amber" : "terracotta";

            return (
              <div key={va.vaId} className="rounded-xl border border-sand bg-white">
                {/* Card Header */}
                <div className="flex flex-wrap items-center gap-4 border-b border-parchment px-5 py-4">
                  <div
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[12px] font-bold text-white"
                    style={{ backgroundColor: avatarColor }}
                  >
                    {initials}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[14px] font-bold text-espresso">{va.name}</div>
                    {va.position && <div className="text-[11px] text-bark">{va.position}</div>}
                  </div>
                  {/* Productivity Score */}
                  <div className="text-right">
                    <div
                      className={`font-serif text-2xl font-bold ${
                        currScore >= 80 ? "text-sage" : currScore >= 60 ? "text-amber" : "text-terracotta"
                      }`}
                    >
                      {currScore.toFixed(0)}%
                    </div>
                    <div className="flex items-center justify-end gap-1 text-[10px] text-bark">
                      <span>Productivity</span>
                      {Math.abs(scoreChange) >= 1 && (
                        <span className={`font-semibold ${scoreChange > 0 ? "text-sage" : "text-terracotta"}`}>
                          {scoreChange > 0 ? "↑" : "↓"}
                          {Math.abs(scoreChange).toFixed(0)}pp
                        </span>
                      )}
                    </div>
                  </div>
                  {/* Total Hours */}
                  <div className="text-right border-l border-parchment pl-4">
                    <div className="font-serif text-base font-bold text-espresso">
                      {formatDuration(va.current.totalMs)}
                    </div>
                    <div className="text-[10px] text-bark">
                      vs {formatDuration(va.previous.totalMs)}
                      {hoursChange !== null && Math.abs(hoursChange) >= 1 && (
                        <span className={`ml-1 font-semibold ${hoursChange > 0 ? "text-sage" : "text-terracotta"}`}>
                          {hoursChange > 0 ? "+" : ""}
                          {hoursChange.toFixed(0)}%
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Productivity Meters */}
                <div className="px-5 py-4">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">
                    Productivity Meters — vs {compLabel}
                  </div>
                  <div className="space-y-3">
                    <ProductivityMeterWidget
                      label="Task"
                      currentMs={va.current.taskMs}
                      denominatorMs={va.current.billableMs}
                      prevMs={va.previous.taskMs}
                      prevDenominatorMs={va.previous.billableMs}
                      improvementDirection="higher_better"
                    />
                    <ProductivityMeterWidget
                      label="Planning"
                      currentMs={va.current.planningMs}
                      denominatorMs={va.current.billableMs}
                      prevMs={va.previous.planningMs}
                      prevDenominatorMs={va.previous.billableMs}
                      improvementDirection="lower_better"
                    />
                    <ProductivityMeterWidget
                      label="Communication"
                      currentMs={va.current.communicationMs}
                      denominatorMs={va.current.billableMs}
                      prevMs={va.previous.communicationMs}
                      prevDenominatorMs={va.previous.billableMs}
                      improvementDirection="neutral"
                    />
                    <ProductivityMeterWidget
                      label="Collaboration"
                      currentMs={va.current.collaborationMs}
                      denominatorMs={va.current.billableMs}
                      prevMs={va.previous.collaborationMs}
                      prevDenominatorMs={va.previous.billableMs}
                      improvementDirection="neutral"
                    />
                    <ProductivityMeterWidget
                      label="Wizard Time"
                      currentMs={va.current.wizardMs}
                      denominatorMs={va.current.billableMs}
                      prevMs={va.previous.wizardMs}
                      prevDenominatorMs={va.previous.billableMs}
                      improvementDirection="lower_better"
                    />
                  </div>

                  {/* Task completion */}
                  <div className="mt-4">
                    <ProgressBar pct={pct} label={label} color={color} />
                    <p className="mt-1 text-[10px] text-stone">
                      {va.tasksAssigned > 0
                        ? `${va.tasksDone} of ${va.tasksAssigned} assigned task${va.tasksAssigned !== 1 ? "s" : ""} done`
                        : "No tasks assigned in this period"}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
