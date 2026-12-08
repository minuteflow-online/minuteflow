"use client";

import { useEffect, useState } from "react";
import { formatDuration } from "@/lib/utils";

interface Overview {
  activeCount: number;
  totalVAs: number;
  todayHoursMs: number;
  todayScreenshots: number;
  todayTasks: number;
  todayWizardMs?: number;
}

function StatCard({
  value,
  label,
  sub,
  color,
}: {
  value: string | number;
  label: string;
  sub: string;
  color: "sage" | "terracotta" | "amber" | "slate-blue" | "walnut";
}) {
  const colorClass = {
    sage: "text-sage",
    terracotta: "text-terracotta",
    amber: "text-amber",
    "slate-blue": "text-slate-blue",
    walnut: "text-walnut",
  }[color];

  return (
    <div className="rounded-xl border border-sand bg-white px-5 py-4">
      <div className={`font-serif text-[28px] font-bold ${colorClass}`}>{value}</div>
      <div className="mt-1 text-[11px] font-semibold text-bark">{label}</div>
      {sub && <div className="mt-0.5 text-[10px] text-stone">{sub}</div>}
    </div>
  );
}

export default function ClientAdminOverview({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<Overview | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const res = await fetch("/api/client-admin/overview", { cache: "no-store" });
      if (!res.ok || cancelled) return;
      const json = await res.json();
      if (!cancelled) setData(json);
    };
    void load();
    // Keeps "Active Now / of N VAs" current without pressing Refresh — the
    // same once-a-minute rhythm the dashboard's Your Team uses.
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [refreshKey]);

  if (!data) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
      <StatCard value={data.activeCount} label="Active Now" sub={`of ${data.totalVAs} VA${data.totalVAs === 1 ? "" : "s"}`} color="sage" />
      <StatCard value={formatDuration(data.todayHoursMs)} label="Total Hours Today" sub="across your VAs" color="terracotta" />
      <StatCard
        value={data.todayScreenshots}
        label="Screenshots Today"
        sub={data.totalVAs > 0 ? `${Math.round(data.todayScreenshots / data.totalVAs)} avg per person` : ""}
        color="slate-blue"
      />
      <StatCard value={data.todayTasks} label="Tasks Completed" sub="today" color="amber" />
      <StatCard value={formatDuration(data.todayWizardMs ?? 0)} label="Wizard Time" sub="task entry form time" color="walnut" />
    </div>
  );
}
