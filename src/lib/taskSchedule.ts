// Shared helpers for reading/rendering scheduled assigned_tasks (start_time/end_time)
// across the Calendar and Assignment "Team" workload view.

// Recurring template repeat options — shared by RecurringTemplatesManager
// (the template's own Repeat field) and TaskEditor (the "also save as a
// recurring template" toggle on a regular task), so both read the exact same
// list rather than keeping two copies in sync by hand.
export type RecurrenceType = "daily" | "weekly" | "biweekly" | "monthly" | "every_2_months" | "every_3_months" | "custom_days" | "custom_weeks";

export const RECURRENCE_OPTIONS: { value: RecurrenceType; label: string; helper: string }[] = [
  { value: "daily", label: "Daily", helper: "Repeats every day from the start date" },
  { value: "weekly", label: "Weekly", helper: "Repeats every week on the same day as the start date" },
  { value: "biweekly", label: "Every 2 weeks", helper: "Repeats every two weeks from the start date" },
  { value: "monthly", label: "Monthly", helper: "Repeats on the same date each month" },
  { value: "every_2_months", label: "Every 2 months", helper: "Repeats every two months on the same date" },
  { value: "every_3_months", label: "Every 3 months", helper: "Repeats every three months on the same date" },
  { value: "custom_days", label: "Every N days", helper: "Repeats every N days from the start date — set N below" },
  { value: "custom_weeks", label: "Every N weeks", helper: "Repeats every N weeks from the start date — set N below" },
];

// Once a task reaches one of these, it's out of the VA's hands — a due date
// in the past no longer means a missed deadline, just that it happened
// before now. Without this, a task submitted right on its due date reads as
// "Overdue" forever afterward, since an overdue check that only compares the
// date to right now can't tell "finished on time" from "still not done".
// Deliberately excludes "revision_needed": that one still has real work
// outstanding, so overdue should keep applying to it.
export const DUE_DATE_FINISHED_STATUSES = new Set([
  "submitted", "reviewing", "approved", "completed", "paid", "cancelled",
]);

export function isOverdueGivenStatus(dueDate: string, compareDate: string, status: string | null | undefined): boolean {
  if (status && DUE_DATE_FINISHED_STATUSES.has(status)) return false;
  return dueDate < compareDate;
}

// A normalized assigned_tasks row, regardless of which shape the API returned it in.
export type RawTask = {
  id: number;
  task_name: string;
  account: string | null;
  due_date: string | null;
  due_time: string | null;
  start_date: string | null;
  end_date: string | null;
  planned_minutes: number | null;
  start_time: string | null;
  end_time: string | null;
  status: string;
  category: string | null;
  projectId: string | null;
  isRecurring: boolean;
  todos: { id: number; text: string; sort_order: number }[];
  task_detail: string | null;
  /** This occurrence of a recurring task was skipped on purpose (see
   *  /api/assigned-tasks/[id]/skip) — its status is "cancelled" too. */
  skipped?: boolean;
  skipReason?: string | null;
  skippedBy?: string | null;
};

export function statusDotClass(status: string): string {
  switch (status) {
    case "in_progress":
    case "revision_needed":
      return "bg-amber";
    case "submitted":
      return "bg-sky-500";
    case "reviewing":
      return "bg-violet-500";
    case "approved":
      return "bg-emerald-500";
    case "completed":
      return "bg-sage";
    case "paid":
      return "bg-purple-500";
    case "cancelled":
      return "bg-terracotta";
    default:
      return "bg-stone"; // on_queue, pending, open, unassigned
  }
}

export function statusBadgeClasses(status: string): string {
  switch (status) {
    case "in_progress":
      return "bg-amber-50 text-amber-500 border-amber-200";
    case "submitted":
      return "bg-sky-50 text-sky-600 border-sky-200";
    case "reviewing":
      return "bg-violet-50 text-violet-600 border-violet-200";
    case "revision_needed":
      return "bg-amber-50 text-amber-600 border-amber-200";
    case "approved":
      return "bg-emerald-50 text-emerald-600 border-emerald-200";
    case "completed":
      return "bg-sage-soft text-sage border-sage/20";
    case "paid":
      return "bg-purple-50 text-purple-600 border-purple-200";
    case "cancelled":
      return "bg-red-50 text-red-500 border-red-200";
    default:
      return "bg-stone/10 text-stone border-stone/20";
  }
}

export function statusLabel(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function getDateInTimezone(tz: string): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: tz });
}

export function addDaysToDateStr(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function formatDayLabel(dateStr: string): string {
  const d = new Date(dateStr + "T12:00:00Z");
  return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// The whole calendar runs on ORG time (Eastern), not the viewer's browser
// timezone — a Manila VA and an Eastern admin look at the same grid and mean
// the same hour by "11am". Every function here that turns an instant into a
// day or an hour reads it in org time, and every time the user types is
// interpreted as org time on the way in (see orgWallClockToUtc).
export const ORG_TIMEZONE = "America/New_York";

// Wall-clock parts of an instant as seen in `tz`.
function partsInTz(iso: string, tz: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(iso));
  const out: Record<string, string> = {};
  for (const p of parts) if (p.type !== "literal") out[p.type] = p.value;
  // Intl renders midnight as "24" in some zones; normalize back to 00.
  if (out.hour === "24") out.hour = "00";
  return out;
}

// Which calendar day a stored instant falls on IN ORG TIME — the day its hour
// block belongs to on the grid. Was previously the browser's local date, which
// put a Manila VA's block on a different day than an Eastern admin saw for the
// very same task.
//
// Takes a real instant (a UTC timestamp from the database). Do NOT pass it an
// already-reanchored value — those are naive org wall-clock strings with no
// zone, and re-converting one shifts it. Slice those directly instead.
export function orgDateOf(iso: string, tz: string = ORG_TIMEZONE): string {
  const p = partsInTz(iso, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

// "HH:MM:SS" — the org-timezone wall clock, regardless of the viewer's browser
// timezone. Counterpart to orgDateOf; used to re-anchor a multi-day span's
// time-of-day onto a different calendar day (see reanchorToDate below).
export function timeOfDay(iso: string, tz: string = ORG_TIMEZONE): string {
  const p = partsInTz(iso, tz);
  return `${p.hour}:${p.minute}:${p.second}`;
}

// "YYYY-MM-DD" + "HH:MM" as typed on an org-time calendar → the UTC instant to
// store. THIS is the direction that was broken: the form built its timestamp
// with `new Date("2026-08-18T11:00")`, which the browser reads in ITS OWN zone,
// so a Manila VA entering 11am stored 11am Manila (= 11pm Eastern the day
// before) and her block landed off the bottom of the 6am–9pm Eastern grid.
export function orgWallClockToUtc(dateStr: string, timeStr: string, tz: string = ORG_TIMEZONE): string {
  const [year, month, day] = dateStr.split("-").map(Number);
  const [hour, minute] = timeStr.split(":").map(Number);
  // Start from the wall clock read as if it were UTC, then subtract however far
  // that guess lands from the target zone. One correction is enough: zone
  // offsets shift by at most an hour or two and the guess is already within
  // a day, so re-reading the corrected instant cannot cross another boundary.
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const p = partsInTz(new Date(guess).toISOString(), tz);
  const asSeenInTz = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour), Number(p.minute), Number(p.second), 0
  );
  return new Date(guess - (asSeenInTz - guess)).toISOString();
}

// Inclusive date-range membership. A missing/earlier endDate collapses the
// range to just startDate, so single-day tasks (no end_date) keep matching
// only their one day.
export function isDateInSpan(dateStr: string, startDate: string, endDate: string | null | undefined): boolean {
  const end = endDate && endDate > startDate ? endDate : startDate;
  return dateStr >= startDate && dateStr <= end;
}

// Re-anchors a task's start_time/end_time onto dateStr, keeping the original
// ORG time-of-day — this is what turns a single start_time/end_time pair into
// a "daily window" applied across a multi-day span. Identity transform when
// dateStr already matches the task's own anchor day.
//
// The result is a NAIVE "YYYY-MM-DDTHH:MM:SS" org wall clock, not an instant.
// That is deliberate: `new Date(naive).getHours()` parses and reads in the same
// browser zone, so it returns the org hour unchanged in every timezone, which
// is what lets blockPosition/formatTimeRange stay zone-agnostic. Never feed one
// back into orgDateOf/timeOfDay.
export function reanchorToDate(task: RawTask, dateStr: string): RawTask {
  if (!task.start_time || !task.end_time) return task;
  return {
    ...task,
    start_time: `${dateStr}T${timeOfDay(task.start_time)}`,
    end_time: `${dateStr}T${timeOfDay(task.end_time)}`,
  };
}

// Label for a Day/Week block within a multi-day span: which day of the span
// is this? No label at all for a plain single-day task.
export function spanLabel(task: RawTask, dateStr: string): "Start" | "In Progress" | "Due" | null {
  if (!task.end_date || task.end_date === task.start_date) return null;
  if (dateStr === task.start_date) return "Start";
  if (dateStr === task.due_date) return "Due";
  if (task.start_date && dateStr > task.start_date && dateStr < task.end_date) return "In Progress";
  return null;
}

// The 6 real categories, sourced from TaskEntryForm.tsx's CATEGORIES list — the
// single source of truth for every task-creation form on the site.
export const CATEGORY_OPTIONS = ["Task", "Communication", "Planning", "Collaboration", "Personal", "Break"];

// Auto-category rules — originally hand-coded in TaskEntryForm.tsx's "Log a
// Task" panel (Virtual Concierge only, keyed off the Objective/project name
// and, for "Operations & Admin Work", the task name). Extracted here so
// every task-creation surface (TaskEditor included) applies the same rule
// instead of drifting. Returns null when no rule matches — callers should
// leave the category as-is in that case, not clear it.
export function autoCategoryForTask(account: string, projectName: string, taskName: string): string | null {
  if (account !== "Virtual Concierge") return null;
  if (projectName === "Organizing") return "Planning";
  if (projectName === "Team Development" || projectName === "Personal Improvement") return "Collaboration";
  if (projectName === "Operations & Admin Work") {
    return taskName.toLowerCase().includes("meeting") ? "Collaboration" : "Task";
  }
  return null;
}

// Category color coding — hand-tuned medium hues (not raw Tailwind-500,
// which read as neon; not the brand `amber` token either, which is a dark
// goldenrod that reads as brown). Each is a clear, recognizable mid-tone
// version of its hue at moderate saturation.
const CATEGORY_DOT_CLASSES: Record<string, string> = {
  Task: "bg-[#4fb37a]",
  Communication: "bg-[#f0ad3f]",
  Planning: "bg-[#a878d6]",
  Collaboration: "bg-[#f2954a]",
  Personal: "bg-[#3fc0b0]",
  Break: "bg-[#4f9fea]",
};

export function categoryDotClass(category: string): string {
  return CATEGORY_DOT_CLASSES[category] ?? "bg-stone-300";
}

// Full block styling (border + background + text) for Calendar hour blocks.
// Start-date-driven blocks fill at 45% opacity — noticeably lighter than the
// due-date variant so the two are easy to tell apart at a glance; due-date-
// driven blocks are fully opaque (the established rule: due dates get 100%
// opacity, start dates stay lighter). Text uses a deep shade of the SAME
// hue (not white) — reads clearly against the lightened fill.
const CATEGORY_BLOCK_CLASSES: Record<string, string> = {
  Task: "border-[#3a8f5f] bg-[#4fb37a]/45 text-[#1f5c3a]",
  Communication: "border-[#cc8a1f] bg-[#f0ad3f]/45 text-[#7a5410]",
  Planning: "border-[#8a5cc0] bg-[#a878d6]/45 text-[#5c3a82]",
  Collaboration: "border-[#d97830] bg-[#f2954a]/45 text-[#8a4a1f]",
  Personal: "border-[#2fa595] bg-[#3fc0b0]/45 text-[#1f6b60]",
  Break: "border-[#3a80cc] bg-[#4f9fea]/45 text-[#1f4a82]",
};

// Due-date-driven blocks: fully opaque fill, white text (the solid color
// itself provides contrast, unlike the 70%-opacity variant above where
// white washed out against the page-blended fill).
const CATEGORY_BLOCK_CLASSES_SOLID: Record<string, string> = {
  Task: "border-[#3a8f5f] bg-[#4fb37a] text-white",
  Communication: "border-[#cc8a1f] bg-[#f0ad3f] text-white",
  Planning: "border-[#8a5cc0] bg-[#a878d6] text-white",
  Collaboration: "border-[#d97830] bg-[#f2954a] text-white",
  Personal: "border-[#2fa595] bg-[#3fc0b0] text-white",
  Break: "border-[#3a80cc] bg-[#4f9fea] text-white",
};

export function categoryBlockClasses(category: string | null | undefined, fullOpacity: boolean = false): string {
  // Neutral gray, not sage — sage sits in the same green hue as the "Task"
  // category and was getting mistaken for it when category is unset.
  const map = fullOpacity ? CATEGORY_BLOCK_CLASSES_SOLID : CATEGORY_BLOCK_CLASSES;
  const fallback = fullOpacity ? "border-stone-400 bg-stone-300 text-white" : "border-stone-400 bg-stone-300/70 text-stone-800";
  return (category && map[category]) || fallback;
}

export function formatTimeRange(task: Pick<RawTask, "start_time" | "end_time">): string {
  const start = new Date(task.start_time!);
  const end = new Date(task.end_time!);
  const fmt = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `${fmt(start)} – ${fmt(end)}`;
}

// due_time is stored as a plain "HH:MM" (24h) string, independent of
// start_time/end_time — it marks a single deadline moment on due_date, not a
// work-span block. Formats it for display without going through Date/timezone
// conversion since it isn't a timestamp.
export function formatDueTime(dueTime: string): string {
  const [h, m] = dueTime.split(":").map(Number);
  const period = h >= 12 ? "PM" : "AM";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${period}`;
}

// /api/assigned-tasks returns two different shapes depending on the query:
// - admin/flat (bare ?view=, or ?view=&vaId=): task fields on the row itself,
//   with an assigned_task_assignees[] array.
// - VA/nested (?selfOnly=true, or ?viewAsVa=): the row is an assignee record
//   with the task fields nested under assigned_tasks.
function normalizeTodos(raw: unknown): { id: number; text: string; sort_order: number }[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<{ id: number; text: string; sort_order: number }>)
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order);
}

export function normalizeAssignedRows(rawRows: Array<Record<string, unknown>>, currentUserId: string): RawTask[] {
  return rawRows
    .map((row): RawTask => {
      const nested = row.assigned_tasks as Record<string, unknown> | undefined;
      if (nested && typeof nested === "object") {
        return {
          id: nested.id as number,
          task_name: nested.task_name as string,
          account: (nested.account as string | null) ?? null,
          due_date: (nested.due_date as string | null) ?? null,
          due_time: (nested.due_time as string | null) ?? null,
          planned_minutes: (nested.planned_minutes as number | null) ?? null,
          start_date: (nested.start_date as string | null) ?? null,
          end_date: (nested.end_date as string | null) ?? null,
          start_time: (nested.start_time as string | null) ?? null,
          end_time: (nested.end_time as string | null) ?? null,
          status: row.status as string,
          category: (nested.category as string | null) ?? null,
          projectId: (nested.project_id as string | null) ?? null,
          isRecurring: Boolean(nested.recurring_template_id),
          todos: normalizeTodos(nested.task_todos),
          task_detail: (nested.task_detail as string | null) ?? null,
          skipped: Boolean(nested.skipped_at),
          skipReason: (nested.skip_reason as string | null) ?? null,
          skippedBy: (nested.skipped_by as string | null) ?? null,
        };
      }
      const assignees = (row.assigned_task_assignees ?? []) as Array<{ va_id: string; status: string }>;
      const mine = assignees.find((a) => a.va_id === currentUserId);
      return {
        id: row.id as number,
        task_name: row.task_name as string,
        account: (row.account as string | null) ?? null,
        due_date: (row.due_date as string | null) ?? null,
        due_time: (row.due_time as string | null) ?? null,
        planned_minutes: (row.planned_minutes as number | null) ?? null,
        start_date: (row.start_date as string | null) ?? null,
        end_date: (row.end_date as string | null) ?? null,
        start_time: (row.start_time as string | null) ?? null,
        end_time: (row.end_time as string | null) ?? null,
        status: mine?.status || assignees[0]?.status || "on_queue",
        category: (row.category as string | null) ?? null,
        projectId: (row.project_id as string | null) ?? null,
        isRecurring: Boolean(row.recurring_template_id),
        todos: normalizeTodos(row.task_todos),
        task_detail: (row.task_detail as string | null) ?? null,
        skipped: Boolean(row.skipped_at),
        skipReason: (row.skip_reason as string | null) ?? null,
        skippedBy: (row.skipped_by as string | null) ?? null,
      };
    })
    .filter((t): t is RawTask => Boolean(t.id && t.task_name));
}

/**
 * "2h", "90m", "1h 30m", "1.5h", "45" -> minutes. Null when it can't be read,
 * which is also how an empty box reads, so the caller treats both as "not set".
 * Deliberately forgiving about how people actually type a duration.
 *
 * Lives here rather than in TaskEditor because the recurring-template form has
 * its own hand-rolled fields and needs to read durations identically — two
 * parsers would drift, and "2h" meaning different things on two screens is
 * exactly the kind of divergence that's hard to notice.
 */
export function parseDurationToMinutes(input: string): number | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;
  const hm = text.match(/^(\d+(?:\.\d+)?)\s*h(?:ours?)?(?:\s*(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?)?$/);
  if (hm) {
    const minutes = Math.round(Number(hm[1]) * 60 + (hm[2] ? Number(hm[2]) : 0));
    return minutes > 0 ? minutes : null;
  }
  const m = text.match(/^(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?$/);
  if (m) {
    const minutes = Math.round(Number(m[1]));
    return minutes > 0 ? minutes : null;
  }
  const bare = text.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) {
    const minutes = Math.round(Number(bare[1]));
    return minutes > 0 ? minutes : null;
  }
  return null;
}

/** Minutes back to the shorthand the field accepts, for prefilling. */
export function formatMinutesInput(minutes: number): string {
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hrs === 0) return `${mins}m`;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

// Recurring templates now pre-generate a rolling window of real rows (see
// recurringOccurrences.ts) so the Calendar can show a task on every date it
// actually falls on. List/table views (Subtasks, Task Assignments) read the
// exact same rows, but a flat list has no "date" axis to spread them across —
// every future occurrence just piles up as another row for the same task,
// which is what made a plain recurring series look like duplicated/broken
// data (and is what led to occurrences being bulk-archived/deleted by hand).
//
// This collapses each recurring series down to the one occurrence that's
// actually actionable right now: the earliest one not yet finished. Once
// today's is completed, the next one takes its place automatically — nothing
// to prune by hand. Non-recurring tasks and single-occurrence series pass
// through untouched. The Calendar does NOT use this — it keeps showing every
// real row on its own date, which is the whole point of pre-generating them.
const SERIES_DONE_STATUSES = new Set(["completed", "paid", "cancelled"]);

export function collapseRecurringSeries<
  T extends { recurring_template_id?: string | number | null; due_date?: string | null; status?: string | null }
>(tasks: T[]): T[] {
  const groups = new Map<string, T[]>();
  const out: T[] = [];
  for (const task of tasks) {
    const templateId = task.recurring_template_id;
    if (!templateId) {
      out.push(task);
      continue;
    }
    const key = String(templateId);
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? ""));
    const notDone = sorted.filter((t) => !SERIES_DONE_STATUSES.has(t.status ?? ""));
    out.push(notDone[0] ?? sorted[sorted.length - 1]);
  }
  return out;
}

/**
 * Same idea as collapseRecurringSeries, for callers whose rows nest the
 * recurring/date/status fields instead of carrying them at the top level —
 * an assignee row with a nested `assigned_tasks` object (AssignedTasksWidget,
 * the Assignment page's own-tasks list), rather than an assigned_tasks row
 * itself. `get` extracts what to group/sort on; the items themselves pass
 * through unchanged.
 */
export function collapseRecurringSeriesBy<T>(
  items: T[],
  get: (item: T) => { recurring_template_id?: string | number | null; due_date?: string | null; status?: string | null }
): T[] {
  const keyed = items.map((item) => ({ ...get(item), __item: item }));
  return collapseRecurringSeries(keyed).map((k) => k.__item);
}
