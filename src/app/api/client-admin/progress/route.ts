import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import {
  getTodayBoundsInTimezone,
  getWeekBoundsInTimezone,
  getMonthBoundsInTimezone,
  getYearBoundsInTimezone,
} from "@/lib/utils";

export const dynamic = "force-dynamic";

type RangeKey = "today" | "week" | "month" | "year";

// Same folding as the staff Reports page (normalizeCategoryLabel there), so a
// category reads the same on both Progress tabs.
function normalizeCategory(raw: string | null | undefined): string {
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

type LogRow = {
  user_id: string;
  category: string | null;
  duration_ms: number | null;
  form_fill_ms: number | null;
  billable: boolean | null;
};

function metrics(logs: LogRow[]) {
  const byCat: Record<string, number> = {};
  let totalMs = 0;
  let billableMs = 0;
  let wizardMs = 0;
  for (const l of logs) {
    const ms = l.duration_ms || 0;
    totalMs += ms;
    if (l.billable) billableMs += ms;
    wizardMs += l.form_fill_ms || 0;
    const cat = normalizeCategory(l.category);
    byCat[cat] = (byCat[cat] || 0) + ms;
  }
  return {
    totalMs,
    billableMs,
    wizardMs,
    taskMs: byCat["Task"] || 0,
    planningMs: byCat["Planning"] || 0,
    communicationMs: byCat["Communication"] || 0,
    collaborationMs: byCat["Collaboration"] || 0,
  };
}

/**
 * GET /api/client-admin/progress?range=today|week|month|year
 * The staff Progress tab for a client: per VA, this period vs the one before
 * (time split by category, productivity, task completion). Only this client's
 * own org — every query filters by organization_id.
 */
export async function GET(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, vaIds } = auth;

  const { searchParams } = new URL(request.url);
  const rangeParam = searchParams.get("range");
  const range: RangeKey =
    rangeParam === "today" || rangeParam === "month" || rangeParam === "year" ? rangeParam : "week";

  const admin = serviceClient();
  const { data: tzRow } = await admin.from("organization_settings").select("timezone").limit(1).single();
  const timezone = tzRow?.timezone || "UTC";

  const bounds = {
    today: getTodayBoundsInTimezone,
    week: getWeekBoundsInTimezone,
    month: getMonthBoundsInTimezone,
    year: getYearBoundsInTimezone,
  }[range](timezone);
  const startMs = new Date(bounds.start).getTime();
  const endMs = new Date(bounds.end).getTime();
  const prevStart = new Date(startMs - (endMs - startMs)).toISOString();
  const prevEnd = new Date(startMs - 1).toISOString();

  const logCols = "user_id, category, duration_ms, form_fill_ms, billable";
  const [{ data: currLogs }, { data: prevLogs }, { data: assignees }] = await Promise.all([
    admin
      .from("time_logs")
      .select(logCols)
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .gte("start_time", bounds.start)
      .lte("start_time", bounds.end),
    admin
      .from("time_logs")
      .select(logCols)
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .gte("start_time", prevStart)
      .lte("start_time", prevEnd),
    admin
      .from("assigned_task_assignees")
      .select("va_id, status, assigned_tasks!inner(organization_id)")
      .eq("assigned_tasks.organization_id", organizationId)
      .gte("assigned_at", bounds.start)
      .lte("assigned_at", bounds.end),
  ]);

  const curr = (currLogs ?? []) as LogRow[];
  const prev = (prevLogs ?? []) as LogRow[];
  const ids = Array.from(new Set([...vaIds, ...curr.map((l) => l.user_id), ...prev.map((l) => l.user_id)]));

  const { data: profiles } = ids.length
    ? await admin.from("profiles").select("id, full_name, username, position").in("id", ids)
    : { data: [] as { id: string; full_name: string | null; username: string | null; position: string | null }[] };
  const profileById = new Map((profiles ?? []).map((p) => [p.id as string, p]));

  const vas = ids
    .map((id) => {
      const c = metrics(curr.filter((l) => l.user_id === id));
      const p = metrics(prev.filter((l) => l.user_id === id));
      const mine = (assignees ?? []).filter((a) => a.va_id === id);
      const done = mine.filter((a) => a.status === "completed" || a.status === "approved").length;
      const profile = profileById.get(id);
      return {
        vaId: id,
        name: profile?.full_name || profile?.username || "Unknown",
        position: profile?.position ?? null,
        current: c,
        previous: p,
        tasksAssigned: mine.length,
        tasksDone: done,
      };
    })
    .sort((a, b) => b.current.totalMs - a.current.totalMs);

  return Response.json({ range, vas });
}
