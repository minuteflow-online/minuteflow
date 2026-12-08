"use client";

import { useEffect, useState } from "react";
import { formatDuration } from "@/lib/utils";
import { ProgressBar } from "@/components/VAPerformanceMetrics";

// Team Performance on the client's Admin → Overview — the staff Overview's
// compact Team Performance card (VAPerformanceMetrics variant="compact"),
// fed by /api/client-admin/progress so it only counts work for this client.
// Quality and tokens are agency scores, so a client sees Prod, Hours and
// Tasks done instead.

type Period = "today" | "week" | "month" | "year";
type Va = {
  vaId: string;
  name: string;
  current: { totalMs: number; billableMs: number; taskMs: number };
  tasksAssigned: number;
  tasksDone: number;
};

const PERIODS: [Period, string][] = [
  ["today", "Daily"],
  ["week", "Weekly"],
  ["month", "Monthly"],
  ["year", "Yearly"],
];

function MiniStat({ label, value, colorClass }: { label: string; value: string; colorClass: string }) {
  return (
    <div className="text-center">
      <div className={`text-[13px] font-bold ${colorClass}`}>{value}</div>
      <div className="text-[9px] text-bark">{label}</div>
    </div>
  );
}

export default function ClientTeamPerformance() {
  const [period, setPeriod] = useState<Period>("month");
  const [vas, setVas] = useState<Va[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/client-admin/progress?range=${period}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { vas: [] }))
      .then((d: { vas?: Va[] }) => {
        if (!cancelled) setVas(d.vas ?? []);
      })
      .catch(() => {
        if (!cancelled) setVas([]);
      });
    return () => {
      cancelled = true;
    };
  }, [period]);

  if (vas && vas.length === 0) return null;

  return (
    <div className="mb-6 rounded-xl border border-sand bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-parchment px-5 py-4">
        <h2 className="text-sm font-bold text-espresso">Team Performance</h2>
        <div className="flex flex-wrap items-center gap-1">
          {PERIODS.map(([value, label]) => (
            <button
              key={value}
              onClick={() => {
                if (value === period) return;
                setVas(null);
                setPeriod(value);
              }}
              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold transition-colors ${
                period === value ? "bg-sage text-white" : "bg-stone/10 text-stone hover:bg-stone/20"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
        {vas === null
          ? [1, 2, 3].map((i) => <div key={i} className="h-24 animate-pulse rounded-lg border border-sand bg-white" />)
          : vas.map((v) => {
              const prod = v.current.billableMs > 0 ? (v.current.taskMs / v.current.billableMs) * 100 : null;
              const pct = v.tasksAssigned > 0 ? (v.tasksDone / v.tasksAssigned) * 100 : null;
              const label = pct !== null ? (pct >= 90 ? "Ahead" : pct >= 70 ? "On Track" : "Behind") : null;
              const color = label === "Ahead" ? "sage" : label === "On Track" ? "amber" : "terracotta";
              const prodColor = prod === null ? "text-stone" : prod >= 80 ? "text-sage" : prod >= 60 ? "text-amber" : "text-terracotta";
              return (
                <div key={v.vaId} className="rounded-lg border border-sand bg-white p-3">
                  <div className="text-[12px] font-semibold text-espresso mb-2 truncate">{v.name}</div>
                  <div className="grid grid-cols-3 gap-2 mb-2">
                    <MiniStat label="Prod" value={prod !== null ? `${prod.toFixed(0)}%` : "--"} colorClass={prodColor} />
                    <MiniStat label="Hours" value={formatDuration(v.current.totalMs)} colorClass="text-espresso" />
                    <MiniStat label="Tasks done" value={`${v.tasksDone}/${v.tasksAssigned}`} colorClass="text-walnut" />
                  </div>
                  <ProgressBar pct={pct} label={label} color={color} compact />
                </div>
              );
            })}
      </div>
    </div>
  );
}
