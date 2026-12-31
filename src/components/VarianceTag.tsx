import { formatDurationMs, formatShare, timeVariance, type TaskVarianceInfo } from "@/lib/timeVariance";

/**
 * Small estimate-vs-actual tag for an assigned task (Handling Time). Numbers
 * are for the whole task — every entry logged on it — same as the Submit
 * window. Amber when more than 10% over; quiet otherwise. Hover shows the
 * numbers and the VA's reason. Renders nothing without an estimate.
 */
export default function VarianceTag({ info }: { info: TaskVarianceInfo | undefined }) {
  if (!info || !info.timed) return null;
  const v = timeVariance(info.plannedMinutes, info.actualMs);
  if (!v) return null;
  const label = v.overLimit ? `${formatShare(v.share)} over` : formatShare(v.share);
  const reason = info.varianceReason?.trim();
  const title = [
    `Estimated ${formatDurationMs(v.estimateMs)} · Tracked ${formatDurationMs(v.actualMs)} (whole task)`,
    v.overLimit ? (reason ? `Why: ${reason}` : "No reason given for running over.") : null,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <span
      className={`shrink-0 inline-block py-[1px] px-1 rounded text-[8px] font-semibold ${
        v.overLimit ? "bg-amber-soft text-amber" : "bg-stone/10 text-stone"
      }`}
      title={title}
    >
      {label}
      {v.overLimit && reason ? " · reason" : ""}
    </span>
  );
}
