"use client";

import { useEffect, useState } from "react";
import {
  formatDurationMs,
  formatShare,
  timeVariance,
  type TaskVarianceInfo,
} from "@/lib/timeVariance";

/**
 * Estimate vs actual for one task, with the VA's reason when it ran more than
 * 10% over (Handling Time, scoring draft 2026-12-30). Shown to reviewers on
 * the Review window and the task details. Renders nothing when the task has
 * no estimate, isn't timed (output-based), or the caller can't see it.
 */
export default function TimeVarianceSummary({ taskId }: { taskId: number }) {
  const [info, setInfo] = useState<TaskVarianceInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/assigned-tasks/${taskId}/submissions`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setInfo((data?.variance as TaskVarianceInfo | undefined) ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  if (!info?.timed) return null;
  const v = timeVariance(info.plannedMinutes, info.actualMs);
  if (!v) return null;
  const originalChanged =
    info.originalPlannedMinutes != null &&
    info.originalPlannedMinutes > 0 &&
    info.originalPlannedMinutes !== info.plannedMinutes;

  return (
    <div className={`rounded-lg border p-2.5 ${v.overLimit ? "border-amber-200 bg-amber-50" : "border-sand bg-cream/40"}`}>
      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-walnut">Estimate vs actual</p>
      <p className="text-[12px] text-espresso">
        Estimated <span className="font-semibold">{formatDurationMs(v.estimateMs)}</span>
        {" · "}Tracked <span className="font-semibold">{formatDurationMs(v.actualMs)}</span>
        <span className={`ml-1 ${v.overLimit ? "font-semibold text-amber-600" : "text-stone"}`}>({formatShare(v.share)})</span>
      </p>
      {originalChanged && (
        <p className="mt-0.5 text-[10px] text-stone">
          First estimate: {formatDurationMs((info.originalPlannedMinutes as number) * 60_000)}
        </p>
      )}
      {v.overLimit &&
        (info.varianceReason ? (
          <p className="mt-1 whitespace-pre-wrap text-[11px] leading-snug text-espresso">
            <span className="font-semibold">Why it took longer:</span> {info.varianceReason}
          </p>
        ) : (
          <p className="mt-1 text-[10px] text-amber-600">No reason given for running over.</p>
        ))}
    </div>
  );
}
