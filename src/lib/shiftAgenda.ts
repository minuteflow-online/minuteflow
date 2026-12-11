import { createClient as createServiceClient } from "@supabase/supabase-js";
import { esc } from "@/lib/telegram";
import { entryDurationMs, humanDuration } from "@/lib/shiftSummary";

/**
 * What someone is walking into at clock-in, and what they actually did by
 * clock-out.
 *
 * Both lists name work by its client memo (assigned_tasks.task_detail) rather
 * than its task name. Shem's queue is four rows called "System Setup" and two
 * called "WebUpdate Revision"; the memo is the only thing telling them apart,
 * and it is required before a task can exist.
 *
 * Each task takes two lines: the memo, then its account/project and figures
 * underneath. One line would read fine in this file and wrap into mush on a
 * phone, which is what happened to the first shift-anomaly alert.
 *
 * There is no priority field on assigned_tasks — it exists on job_orders and
 * planned_tasks only — so priority is absent rather than invented.
 */

/** Longer than this and the message stops being readable on a phone. */
const MAX_LISTED = 12;

export interface QueueTask {
  id: number;
  task_detail: string | null;
  task_name: string | null;
  account: string | null;
  project: string | null;
  status: string;
  planned_minutes: number | null;
  todos: number;
  todosDone: number;
}

export interface TackledTask extends QueueTask {
  workedMs: number;
  submitted: boolean;
}

/** The memo, falling back to the label only when the memo is genuinely absent. */
export function taskLabel(t: { task_detail: string | null; task_name: string | null }): string {
  return (t.task_detail ?? "").trim() || (t.task_name ?? "").trim() || "(untitled task)";
}

function whereLine(t: QueueTask): string | null {
  const parts = [t.account, t.project].map((p) => (p ?? "").trim()).filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : null;
}

/**
 * "4h", "45m", or "NTB" where no time budget is set.
 *
 * Said out loud rather than left blank. Toni is rolling time budgets out, and
 * a silent gap looks the same as a task nobody has got to — NTB names which
 * tasks still need one. Budgets are whole minutes, so no seconds to show.
 */
function budget(minutes: number | null): string {
  return minutes && minutes > 0 ? humanDuration(minutes * 60_000) : "NTB";
}

function todoNote(t: QueueTask, withProgress: boolean): string | null {
  if (t.todos === 0) return null;
  return withProgress ? `${t.todosDone}/${t.todos} to-dos` : `${t.todos} to-dos`;
}

/**
 * Telegram has no coloured text — bold, italic, underline, strikethrough and
 * monospace are the whole set — so emoji carry the colour instead, and weight
 * carries the rest. A wall of same-weight text joined by middots is what made
 * the first version unreadable.
 */
const em = (s: string) => `<i>${esc(s)}</i>`;
const strong = (s: string) => `<b>${esc(s)}</b>`;

/**
 * An icon plus its value. The icon is the separator: it marks where one field
 * ends and the next begins far more sharply than a middot does, and it sits in
 * the same position on every task, so the eye can jump straight to the field
 * it wants instead of reading the line to find it.
 */
const chip = (icon: string, value: string) => `${icon} ${value}`;

/** Where the work lives. */
const WHERE = "🏢";
/** Time: budgeted at clock-in, spent at clock-out. */
const BUDGET = "⏳";
const SPENT = "⏱";
/** To-do counts. */
const TODOS = "☑️";

/**
 * The memo, then where it lives, then its figures — three short lines rather
 * than one long one. One line reads fine in this file and wraps into mush on a
 * phone, which is exactly what happened to the first shift alert.
 */
function taskBlock(t: QueueTask, figures: (string | null)[]): string[] {
  const lines = [`• ${esc(taskLabel(t))}`];
  const where = whereLine(t);
  if (where) lines.push(`   ${chip(WHERE, em(where))}`);
  const kept = figures.filter(Boolean);
  // Two spaces, not a middot: the icons already separate the fields, and a
  // middot between them would be one more thing on the line to look past.
  if (kept.length > 0) lines.push(`   ${kept.join("  ")}`);
  return lines;
}

/**
 * The clock-in agenda: what is on the dashboard right now.
 *
 * Exactly the statuses the VA's own dashboard shows — on_queue and
 * in_progress. "pending" is deliberately out: it is not shown to VAs, and
 * including it would have handed Arianne a list of 399.
 */
export function formatAgenda(tasks: QueueTask[]): string | null {
  if (tasks.length === 0) return null;

  // The projected total only covers the tasks that carry a budget, so it says
  // how many that is whenever some are missing. Without that, a queue where
  // two of twelve are budgeted reads as a four-hour day.
  const budgeted = tasks.filter((t) => (t.planned_minutes ?? 0) > 0);
  const projectedMinutes = budgeted.reduce((sum, t) => sum + (t.planned_minutes ?? 0), 0);
  const projected =
    budgeted.length === 0
      ? " · no time budgets set"
      : budgeted.length === tasks.length
        ? ` · ${humanDuration(projectedMinutes * 60_000)} projected`
        : ` · ${humanDuration(projectedMinutes * 60_000)} projected (${budgeted.length} of ${tasks.length} budgeted)`;

  const lines = [
    `📋 <b>On queue</b> — ${tasks.length} task${tasks.length === 1 ? "" : "s"}${projected}`,
  ];

  const groups: [string, string][] = [
    ["in_progress", "In progress"],
    ["on_queue", "Not started"],
  ];

  let listed = 0;
  for (const [status, heading] of groups) {
    const group = tasks.filter((t) => t.status === status);
    if (group.length === 0) continue;
    lines.push("", `<i>${heading}</i>`);
    for (const [index, t] of group.entries()) {
      if (listed >= MAX_LISTED) break;
      const note = todoNote(t, false);
      // A blank line between tasks, but not between a heading and the first
      // task under it. Three lines each with nothing between them is one block
      // of text again, which is the problem this is solving.
      if (index > 0) lines.push("");
      lines.push(
        ...taskBlock(t, [
          chip(BUDGET, strong(budget(t.planned_minutes))),
          note && chip(TODOS, esc(note)),
        ])
      );
      listed++;
    }
  }

  if (tasks.length > listed) lines.push("", `…and ${tasks.length - listed} more`);
  return lines.join("\n");
}

/**
 * Green for done, amber for still going, red for not handed in.
 *
 * The two halves of the status answer different questions and so get a chip
 * each rather than one "Complete/Submitted" run. "Complete" is about the work;
 * "Submitted" is about whether Toni can see it — they submit daily whatever
 * state the work is in, so a red dot next to amber is the line worth noticing,
 * and it can be spotted without reading a word.
 */
function doneChip(status: string): string {
  return status === "in_progress"
    ? chip("🟡", strong("In progress"))
    : chip("✅", strong("Complete"));
}

function handedChip(submitted: boolean): string {
  return submitted ? chip("📨", strong("Submitted")) : chip("🔴", strong("Not submitted"));
}

/**
 * The clock-out recap: what was touched today, and whether it was handed in.
 */
export function formatRecap(tasks: TackledTask[]): string | null {
  if (tasks.length === 0) return null;

  const submitted = tasks.filter((t) => t.submitted);
  const submittedMs = submitted.reduce((sum, t) => sum + t.workedMs, 0);
  const pendingMs = tasks.filter((t) => !t.submitted).reduce((sum, t) => sum + t.workedMs, 0);

  const lines = [
    `📋 <b>Tasks tackled</b> — ${tasks.length} · ${submitted.length} submitted`,
    "",
  ];

  for (const [index, t] of tasks.slice(0, MAX_LISTED).entries()) {
    const note = todoNote(t, true);
    // See formatAgenda: three lines a task need a blank line between them.
    if (index > 0) lines.push("");
    lines.push(
      ...taskBlock(t, [
        chip(SPENT, strong(humanDuration(t.workedMs))),
        doneChip(t.status),
        handedChip(t.submitted),
        note && chip(TODOS, esc(note)),
      ])
    );
  }
  if (tasks.length > MAX_LISTED) lines.push(`…and ${tasks.length - MAX_LISTED} more`);

  // Split rather than one total: the second number says what is still sitting
  // unseen at the end of the day — green when that is nothing, since a red dot
  // against 0m would be crying wolf on a day that went fine.
  lines.push(
    "",
    [
      chip("📨", `Submitted ${strong(humanDuration(submittedMs))}`),
      chip(pendingMs > 0 ? "🔴" : "✅", `To submit ${strong(humanDuration(pendingMs))}`),
    ].join("  ")
  );
  return lines.join("\n");
}

/** Statuses the VA's own dashboard shows — see AssignedTasksWidget. */
const DASHBOARD_STATUSES = ["on_queue", "in_progress"];

const TASK_FIELDS = "id, task_detail, task_name, account, project, status, planned_minutes";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Service = ReturnType<typeof createServiceClient<any>>;

async function todoCounts(supabase: Service, taskIds: number[]) {
  const counts = new Map<number, { total: number; done: number }>();
  if (taskIds.length === 0) return counts;
  const { data } = await supabase
    .from("task_todos")
    .select("assigned_task_id, completed")
    .in("assigned_task_id", taskIds);
  for (const row of data ?? []) {
    const id = row.assigned_task_id as number;
    const entry = counts.get(id) ?? { total: 0, done: 0 };
    entry.total++;
    if (row.completed) entry.done++;
    counts.set(id, entry);
  }
  return counts;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toQueueTask(t: any, counts: Map<number, { total: number; done: number }>): QueueTask {
  return {
    id: t.id as number,
    task_detail: t.task_detail as string | null,
    task_name: t.task_name as string | null,
    account: t.account as string | null,
    project: t.project as string | null,
    status: t.status as string,
    planned_minutes: t.planned_minutes as number | null,
    todos: counts.get(t.id as number)?.total ?? 0,
    todosDone: counts.get(t.id as number)?.done ?? 0,
  };
}

export async function buildAgenda(supabase: Service, userId: string): Promise<string | null> {
  const { data: rows } = await supabase
    .from("assigned_task_assignees")
    .select(`assigned_tasks!inner(${TASK_FIELDS}, deleted_at, archived_at)`)
    .eq("va_id", userId);

  const tasks = (rows ?? [])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((r) => (r as any).assigned_tasks)
    .filter((t) => t && !t.deleted_at && !t.archived_at && DASHBOARD_STATUSES.includes(t.status));

  const counts = await todoCounts(supabase, tasks.map((t) => t.id as number));
  return formatAgenda(tasks.map((t) => toQueueTask(t, counts)));
}

export async function buildRecap(
  supabase: Service,
  userId: string,
  sessionDate: string
): Promise<string | null> {
  // What they actually touched today, by the logs played against a task.
  const { data: logs } = await supabase
    .from("time_logs")
    .select("assigned_task_id, duration_ms, start_time, end_time")
    .eq("user_id", userId)
    .eq("session_date", sessionDate)
    .not("assigned_task_id", "is", null)
    .is("deleted_at", null);

  const workedByTask = new Map<number, number>();
  for (const l of logs ?? []) {
    const id = l.assigned_task_id as number;
    workedByTask.set(
      id,
      (workedByTask.get(id) ?? 0) +
        entryDurationMs(
          l as { start_time: string; end_time: string | null; duration_ms: number | null }
        )
    );
  }
  const taskIds = [...workedByTask.keys()];
  if (taskIds.length === 0) return null;

  const [{ data: taskRows }, { data: subs }, counts] = await Promise.all([
    supabase.from("assigned_tasks").select(TASK_FIELDS).in("id", taskIds),
    supabase
      .from("task_submissions")
      .select("assigned_task_id")
      .in("assigned_task_id", taskIds)
      .eq("message_type", "submission")
      .eq("user_id", userId)
      .is("deleted_at", null),
    todoCounts(supabase, taskIds),
  ]);

  const submittedIds = new Set((subs ?? []).map((s) => s.assigned_task_id as number));

  const tackled: TackledTask[] = (taskRows ?? []).map((t) => ({
    ...toQueueTask(t, counts),
    workedMs: workedByTask.get(t.id as number) ?? 0,
    submitted: submittedIds.has(t.id as number),
  }));

  // Longest first: the day's real work leads, not whatever was opened last.
  tackled.sort((a, b) => b.workedMs - a.workedMs);
  return formatRecap(tackled);
}
