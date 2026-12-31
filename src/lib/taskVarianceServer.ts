// Server-side loader for estimate vs actual (Handling Time). One formula for
// every screen: the Submit/review thread (one task) and the Activity Log /
// Insights (many tasks at once). Actual = every timed entry played against the
// task, a running one counted up to now.
import type { SupabaseClient } from "@supabase/supabase-js";
import { entryDurationMs } from "@/lib/shiftSummary";
import type { TaskVarianceInfo } from "@/lib/timeVariance";

const ID_CHUNK = 200;
const PAGE = 1000;

type LogRow = { assigned_task_id: number; start_time: string; end_time: string | null; duration_ms: number | null };

/** Needs a service-role client: callers check access to the ids first. Throws on a DB error. */
export async function loadTaskVariances(
  admin: SupabaseClient,
  taskIds: number[]
): Promise<Map<number, TaskVarianceInfo>> {
  const ids = [...new Set(taskIds.filter((id) => Number.isInteger(id) && id > 0))];
  const out = new Map<number, TaskVarianceInfo>();
  const now = Date.now();

  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    const { data: tasks, error: taskError } = await admin
      .from("assigned_tasks")
      .select("id, planned_minutes, original_planned_minutes, variance_reason, fixed_pay_task_id")
      .in("id", chunk);
    if (taskError) throw taskError;

    const actual = new Map<number, number>();
    // Paged: a busy batch of tasks can carry more entries than one response holds.
    for (let from = 0; ; from += PAGE) {
      const { data: logs, error: logError } = await admin
        .from("time_logs")
        .select("assigned_task_id, start_time, end_time, duration_ms")
        .in("assigned_task_id", chunk)
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (logError) throw logError;
      for (const l of (logs ?? []) as LogRow[]) {
        actual.set(l.assigned_task_id, (actual.get(l.assigned_task_id) ?? 0) + entryDurationMs(l, now));
      }
      if (!logs || logs.length < PAGE) break;
    }

    for (const t of tasks ?? []) {
      const planned = (t.planned_minutes as number | null) ?? null;
      out.set(t.id as number, {
        plannedMinutes: planned,
        // Only set once an estimate is changed; until then the current one is the first.
        originalPlannedMinutes: (t.original_planned_minutes as number | null) ?? planned,
        actualMs: actual.get(t.id as number) ?? 0,
        varianceReason: (t.variance_reason as string | null) ?? null,
        timed: t.fixed_pay_task_id == null,
      });
    }
  }
  return out;
}
