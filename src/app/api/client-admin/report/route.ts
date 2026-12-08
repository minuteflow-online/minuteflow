import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * GET /api/client-admin/report?start=<ISO>&end=<ISO>
 * The time entries behind a client's Insights → Report and Time Log, for one
 * period: only work done for this client (time_logs.organization_id = their
 * org), never another account's. Client memos are included — they're written
 * for the client — internal memos never are. Also returns the org timezone,
 * the team (for the VA filter), the number of submissions on this client's
 * tasks in the period, and each entry's screenshot count.
 */

const MAX_ROWS = 3000;

export async function GET(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, vaIds } = auth;

  const { searchParams } = new URL(request.url);
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (!start || !end || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) {
    return Response.json({ error: "start and end (ISO times) are required" }, { status: 400 });
  }

  const admin = serviceClient();
  const [{ data: tzRow }, { data: logs, error }] = await Promise.all([
    admin.from("organization_settings").select("timezone").limit(1).single(),
    admin
      .from("time_logs")
      .select("id, user_id, task_name, category, project, account, start_time, end_time, duration_ms, billable, form_fill_ms, progress, billing_type, client_memo, is_manual")
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .gte("start_time", start)
      .lte("start_time", end)
      .order("start_time", { ascending: true })
      .limit(MAX_ROWS),
  ]);
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const rows = logs ?? [];
  const peopleIds = Array.from(new Set([...vaIds, ...rows.map((l) => l.user_id as string)]));
  const logIds = rows.map((l) => l.id as number);

  const [{ data: people }, shots, { data: orgTasks }] = await Promise.all([
    peopleIds.length
      ? admin.from("profiles").select("id, full_name").in("id", peopleIds)
      : Promise.resolve({ data: [] as { id: string; full_name: string | null }[] }),
    (async () => {
      const out: { log_id: number; drive_file_id: string | null }[] = [];
      // Page past Supabase's 1000-row cap — 200 logs can easily carry more
      // shots than that — and leave out failed-capture markers, which have no
      // image and aren't screenshots.
      for (let i = 0; i < logIds.length; i += 200) {
        for (let from = 0; ; from += 1000) {
          const { data } = await admin
            .from("task_screenshots")
            .select("log_id, drive_file_id")
            .in("log_id", logIds.slice(i, i + 200))
            .or("screenshot_type.is.null,screenshot_type.neq.failed")
            .order("id", { ascending: true })
            .range(from, from + 999);
          out.push(...((data ?? []) as typeof out));
          if (!data || data.length < 1000) break;
        }
      }
      return out;
    })(),
    admin.from("assigned_tasks").select("id").eq("organization_id", organizationId).is("deleted_at", null),
  ]);

  const taskIds = (orgTasks ?? []).map((t) => t.id as number);
  let submissions = 0;
  for (let i = 0; i < taskIds.length; i += 200) {
    const { count } = await admin
      .from("task_submissions")
      .select("id", { count: "exact", head: true })
      .eq("message_type", "submission")
      .in("assigned_task_id", taskIds.slice(i, i + 200))
      .gte("created_at", start)
      .lte("created_at", end);
    submissions += count ?? 0;
  }

  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string) || "Unknown"]));
  const shotsByLog = new Map<number, string[]>();
  for (const s of shots) {
    const list = shotsByLog.get(s.log_id) ?? [];
    if (s.drive_file_id) list.push(s.drive_file_id);
    else list.push("");
    shotsByLog.set(s.log_id, list);
  }

  return Response.json({
    timezone: (tzRow?.timezone as string) || "UTC",
    team: vaIds.map((id) => ({ id, name: nameOf.get(id) ?? "Unknown" })).sort((a, b) => a.name.localeCompare(b.name)),
    submissions,
    truncated: rows.length >= MAX_ROWS,
    logs: rows.map((l) => {
      const ids = shotsByLog.get(l.id as number) ?? [];
      return {
        ...l,
        va_name: nameOf.get(l.user_id as string) ?? "Unknown",
        screenshot_count: ids.length,
        screenshot_ids: ids.filter(Boolean).slice(0, 3),
      };
    }),
  });
}
