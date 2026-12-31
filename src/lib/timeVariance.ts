// Estimate vs actual — Handling Time in Toni's performance scoring draft
// (2026-12-30): "Tracked time vs. estimated duration." A task more than 10%
// over its estimate with no variance reason recorded spends Handling Time; a
// documented reason means no spend (manual Memo 05). So the reason is asked
// for, never forced, and it lives on the task.
//
// Browser-safe: no server imports.

/** Over by more than this share of the estimate = ask why. */
export const OVER_ESTIMATE_SHARE = 0.1;

export const VARIANCE_REASON_MAX = 1000;

export type TimeVariance = {
  estimateMs: number;
  actualMs: number;
  /** actual − estimate; negative when under. */
  diffMs: number;
  /** diff ÷ estimate, e.g. 0.25 = 25% over. */
  share: number;
  /** More than 10% over — the case that needs a reason. */
  overLimit: boolean;
};

/** Null when there's no estimate to compare against. */
export function timeVariance(plannedMinutes: number | null | undefined, actualMs: number): TimeVariance | null {
  if (plannedMinutes == null || !Number.isFinite(plannedMinutes) || plannedMinutes <= 0) return null;
  const estimateMs = plannedMinutes * 60_000;
  const actual = Math.max(0, Number.isFinite(actualMs) ? actualMs : 0);
  const diffMs = actual - estimateMs;
  const share = diffMs / estimateMs;
  return { estimateMs, actualMs: actual, diffMs, share, overLimit: share > OVER_ESTIMATE_SHARE };
}

/** "1h 20m", "45m", "0m". */
export function formatDurationMs(ms: number): string {
  const totalMinutes = Math.round(Math.max(0, ms) / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/** "+33%" / "−10%" / "on estimate". */
export function formatShare(share: number): string {
  const pct = Math.round(share * 100);
  if (pct === 0) return "on estimate";
  return pct > 0 ? `+${pct}%` : `\u2212${Math.abs(pct)}%`;
}

/** Trimmed, capped, or null when empty. */
export function cleanVarianceReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  return text.slice(0, VARIANCE_REASON_MAX);
}

/** What the task API hands the Submit and review screens. */
export type TaskVarianceInfo = {
  plannedMinutes: number | null;
  originalPlannedMinutes: number | null;
  actualMs: number;
  varianceReason: string | null;
  /** Output-based (fixed-pay) work isn't timed, so there's nothing to compare. */
  timed: boolean;
};

/**
 * Where one task lands for Handling Time (scoring draft: "Each task more than
 * 10% over its estimate with no variance reason recorded" spends −2; a
 * documented reason means no spend). Data only — no points here; the draft
 * runs a no-consequence period first.
 *   untimed        — output-based (fixed-pay) work, not judged at all
 *   no_estimate    — no duration set, nothing to compare
 *   within         — at most 10% over (or under)
 *   over_reason    — over, with a reason: no spend
 *   over_no_reason — over, no reason: the case the −2 is for
 */
export type HandlingBucket = "untimed" | "no_estimate" | "within" | "over_reason" | "over_no_reason";

export function handlingBucket(info: TaskVarianceInfo): HandlingBucket {
  if (!info.timed) return "untimed";
  const v = timeVariance(info.plannedMinutes, info.actualMs);
  if (!v) return "no_estimate";
  if (!v.overLimit) return "within";
  return info.varianceReason?.trim() ? "over_reason" : "over_no_reason";
}

export type HandlingCounts = { within: number; overReason: number; overNoReason: number; noEstimate: number };

export const EMPTY_HANDLING_COUNTS: HandlingCounts = { within: 0, overReason: 0, overNoReason: 0, noEstimate: 0 };

/**
 * Per-person Handling Time counts. Each (person, task) pair counts once, however
 * many times it was submitted; untimed work is left out.
 */
export function summarizeHandlingTime(
  items: Array<{ userId: string; taskId: number }>,
  infoByTask: ReadonlyMap<number, TaskVarianceInfo>
): { byUser: Map<string, HandlingCounts>; totals: HandlingCounts } {
  const byUser = new Map<string, HandlingCounts>();
  const totals: HandlingCounts = { ...EMPTY_HANDLING_COUNTS };
  const seen = new Set<string>();
  for (const { userId, taskId } of items) {
    const key = `${userId}:${taskId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const info = infoByTask.get(taskId);
    if (!info) continue;
    const bucket = handlingBucket(info);
    if (bucket === "untimed") continue;
    const counts = byUser.get(userId) ?? { ...EMPTY_HANDLING_COUNTS };
    const field: keyof HandlingCounts =
      bucket === "within" ? "within" : bucket === "over_reason" ? "overReason" : bucket === "over_no_reason" ? "overNoReason" : "noEstimate";
    counts[field] += 1;
    totals[field] += 1;
    byUser.set(userId, counts);
  }
  return { byUser, totals };
}
