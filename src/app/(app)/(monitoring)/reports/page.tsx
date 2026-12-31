"use client";

import { useEffect, useState, useMemo, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import type { Profile, TimeLog, UserRole } from "@/types/database";
import { normalizePosition } from "@/types/database";
import { fetchScreenshotCountsInRange, type ScreenshotCountsByUser } from "@/lib/screenshots";
import {
  formatDuration,
  getInitials,
  getAvatarColor,
  getTodayBoundsInTimezone,
  getWeekBoundsInTimezone,
  getMonthBoundsInTimezone,
  getYearBoundsInTimezone,
} from "@/lib/utils";
import { ProductivityMeterWidget } from "@/components/ProductivityMeterWidget";
import { useUrlTab } from "@/hooks/useUrlTab";
import { ProgressBar } from "@/components/VAPerformanceMetrics";
import { isLate } from "@/lib/onTime";
import { formatDurationMs, formatShare, handlingBucket, summarizeHandlingTime, timeVariance } from "@/lib/timeVariance";
import { useTaskVariances } from "@/hooks/useTaskVariances";
import { shiftHoursFromProfile, workDaysFromProfile } from "@/lib/budget";
import { isBreakLike } from "@/lib/awayCategories";
import { shownInFilters } from "@/lib/filterVisibility";
import { useWorkPlace } from "@/hooks/useWorkPlace";
import { filterToPlace, inPlace, peopleInPlace } from "@/lib/workPlace";

/* ── Types ────────────────────────────────────────────────── */

type DateRange = "today" | "week" | "month" | "year" | "custom";

type DailyData = {
  label: string;
  date: string;
  billableMs: number;
  totalMs: number;
};

type AccountHours = {
  account: string;
  totalMs: number;
};

type PersonHours = {
  profile: Profile;
  totalMs: number;
  taskCount: number;
};

type ProjectSummaryItem = {
  name: string;
  totalMs: number;
  count: number;
};

type TaskSummaryItem = {
  name: string;
  totalMs: number;
  count: number;
};

/* Rows pulled straight from task_submissions / assigned_tasks — only the
   columns this report reads, not the full table shape. */
type SubmissionRow = {
  id: number;
  assigned_task_id: number | null;
  user_id: string;
  created_at: string;
};

type AssignedTaskRow = {
  id: number;
  task_name: string;
  account: string | null;
  due_date: string | null;
  due_time: string | null;
  end_date: string | null;
  end_time: string | null;
  revision_count: number | null;
};

/* A revision entry that moved the deadline — only the fields the On-Time
   report needs to find, per task, the most recent one issued before a given
   resubmission. See `@/lib/onTime`'s isLate for how this is used. */
type RevisionDeadlineRow = {
  assigned_task_id: number | null;
  created_at: string;
  due_at: string;
};

/* One submitted task inside an account's drill-down. A task resubmitted after a
   revision produces several task_submissions rows; those collapse into a single
   item here (submissionCount holds the tally) so its logged time isn't counted
   once per round. */
type SubmittedTaskItem = {
  assignedTaskId: number;
  taskName: string;
  vaName: string;
  lastSubmittedAt: string;
  submissionCount: number;
  revisionCount: number;
  overdue: boolean;
  /* Time matched from time_logs by assigned_task_id (falling back to task
     name + account + VA for older logs) — see submissionsByAccount for why
     this can come back zero. */
  totalMs: number;
  matched: boolean;
};

type AccountBreakdown = {
  account: string;
  totalMs: number;
  submissions: SubmittedTaskItem[];
};

type CategoryTrend = {
  name: string;
  currentMs: number;
  currentPct: number;
  prevMs: number;
  prevPct: number;
  deltaPct: number;
};

type VAProgress = {
  userId: string;
  profile: Profile | undefined;
  currentTotalMs: number;
  prevTotalMs: number;
  productivityScore: number;
  prevProductivityScore: number;
  taskMs: number;
  prevTaskMs: number;
  planningMs: number;
  prevPlanningMs: number;
  communicationMs: number;
  prevCommunicationMs: number;
  collaborationMs: number;
  prevCollaborationMs: number;
  wizardMs: number;
  prevWizardMs: number;
  billableMs: number;
  prevBillableMs: number;
  breakMs: number;
  prevBreakMs: number;
  breakThresholdMs: number;
  prevBreakThresholdMs: number;
  categories: CategoryTrend[];
  screenshotCount: number;
};

/**
 * Was a submission late?
 *
 * due_date/due_time are wall-clock values with no zone attached, so the
 * submission timestamp is rendered into the org's timezone and the two are
 * compared as strings in the same "YYYY-MM-DDTHH:MM:SS" shape. A task with no
 * due date is never overdue; a due date with no time is due end of that day.
 */
function isPastDue(
  task: Pick<AssignedTaskRow, "due_date" | "due_time">,
  submittedAtISO: string,
  timezone: string
): boolean {
  if (!task.due_date) return false;
  const due = `${task.due_date}T${task.due_time ?? "23:59:59"}`;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(submittedAtISO));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  // Intl renders midnight as hour "24" in some zones; normalize it back to 00.
  const hour = String(Number(get("hour")) % 24).padStart(2, "0");
  const submitted = `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}`;

  return submitted > due;
}

// Time log `category` has accumulated inconsistent free-text variants over time
// (casing, hyphens, pluralization). Fold those into one canonical label so report
// breakdowns don't split the same category across multiple rows.
function normalizeCategoryLabel(raw: string | null | undefined): string {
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

/* ── Page Component ───────────────────────────────────────── */

export default function ReportsPage() {
  const [logs, setLogs] = useState<TimeLog[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [screenshotCounts, setScreenshotCounts] = useState<ScreenshotCountsByUser>({ total: 0, byUser: {} });
  const [dateRange, setDateRange] = useState<DateRange>("week");
  const [selectedVA, setSelectedVA] = useState<string>("all");
  const [customStart, setCustomStart] = useState<string>("");
  const [customEnd, setCustomEnd] = useState<string>("");
  const [appliedStart, setAppliedStart] = useState<string>("");
  const [appliedEnd, setAppliedEnd] = useState<string>("");
  const [customMode, setCustomMode] = useState<"range" | "compare" | null>(null);
  const [customCompStart, setCustomCompStart] = useState<string>("");
  const [customCompEnd, setCustomCompEnd] = useState<string>("");
  const [appliedCompStart, setAppliedCompStart] = useState<string>("");
  const [appliedCompEnd, setAppliedCompEnd] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState<string | null>(null);
  const [role, setRole] = useState<UserRole>("va");
  const [orgTimezone, setOrgTimezone] = useState<string>("UTC");
  const [selectedAccount, setSelectedAccount] = useState<string>("all");
  const [selectedClient, setSelectedClient] = useState<string>("all");
  const [submissions, setSubmissions] = useState<SubmissionRow[]>([]);
  const [assignedTasks, setAssignedTasks] = useState<AssignedTaskRow[]>([]);
  const [revisionDeadlines, setRevisionDeadlines] = useState<RevisionDeadlineRow[]>([]);
  const [summaryTab, setSummaryTab] = useState<"account" | "project" | "task" | "team">("account");
  const [expandedAccounts, setExpandedAccounts] = useState<Set<string>>(new Set());
  const [submissionPage, setSubmissionPage] = useState<Record<string, number>>({});
  const [reportTab] = useUrlTab<"overview" | "progress">("tab", "overview", ["overview", "progress"]);
  const [compLogs, setCompLogs] = useState<TimeLog[]>([]);
  // Only the place they're working in now ("Working for"): the agency's
  // people and logs, or just that client team's.
  const workPlace = useWorkPlace();

  /* ── Fetch org timezone on mount ────────────────────────── */

  useEffect(() => {
    async function fetchTimezone() {
      const supabase = createClient();
      const { data } = await supabase
        .from("organization_settings")
        .select("timezone")
        .limit(1)
        .single();
      if (data?.timezone) setOrgTimezone(data.timezone);
    }
    fetchTimezone();
  }, []);

  /* ── Compute date range as ISO strings (stable primitives) ── */

  const { startISO, endISO, start, end, periodLabel } = useMemo(() => {
    if (dateRange === "today") {
      const { start: s, end: e } = getTodayBoundsInTimezone(orgTimezone);
      const label = new Date(s).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: orgTimezone });
      return { startISO: s, endISO: e, start: new Date(s), end: new Date(e), periodLabel: label };
    } else if (dateRange === "week") {
      const { start: s, end: e } = getWeekBoundsInTimezone(orgTimezone);
      const label = `Week of ${new Date(s).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: orgTimezone })} \u2013 ${new Date(e).toLocaleDateString("en-US", { day: "numeric", year: "numeric", timeZone: orgTimezone })}`;
      return { startISO: s, endISO: e, start: new Date(s), end: new Date(e), periodLabel: label };
    } else if (dateRange === "year") {
      const { start: s, end: e } = getYearBoundsInTimezone(orgTimezone);
      const label = new Date(s).toLocaleDateString("en-US", { year: "numeric", timeZone: orgTimezone });
      return { startISO: s, endISO: e, start: new Date(s), end: new Date(e), periodLabel: label };
    } else if (dateRange === "custom" && appliedStart && appliedEnd) {
      const s = new Date(appliedStart + "T12:00:00");
      const e = new Date(appliedEnd + "T12:00:00");
      const label = `${s.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: orgTimezone })} \u2013 ${e.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: orgTimezone })}`;
      return { startISO: s.toISOString(), endISO: e.toISOString(), start: s, end: e, periodLabel: label };
    } else if (dateRange === "custom") {
      // Custom selected but no dates applied yet — don't fetch, show placeholder
      const s = new Date(0);
      const e = new Date(0);
      return { startISO: "", endISO: "", start: s, end: e, periodLabel: "Select date range" };
    } else {
      const { start: s, end: e } = getMonthBoundsInTimezone(orgTimezone);
      const label = new Date(s).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: orgTimezone });
      return { startISO: s, endISO: e, start: new Date(s), end: new Date(e), periodLabel: label };
    }
  }, [dateRange, appliedStart, appliedEnd, orgTimezone]);

  /* ── Comparison period — computed as YYYY-MM-DD session_date strings ──────── */
  // We compute the comparison range directly as session_date strings so there is
  // no UTC-to-local roundtrip that can silently shift the date boundary.

  const { compSessionStart, compSessionEnd, compLabel } = useMemo(() => {
    const empty = { compSessionStart: "", compSessionEnd: "", compLabel: "" };

    // Range mode: no comparison
    if (dateRange === "custom" && customMode === "range") return empty;

    // Compare mode: user picked Period B dates directly (already YYYY-MM-DD strings)
    if (dateRange === "custom" && customMode === "compare") {
      if (!appliedCompStart || !appliedCompEnd) return empty;
      const sDate = new Date(appliedCompStart + "T12:00:00");
      const eDate = new Date(appliedCompEnd + "T12:00:00");
      const label = `${sDate.toLocaleDateString("en-US", { month: "short", day: "numeric" })} – ${eDate.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
      return { compSessionStart: appliedCompStart, compSessionEnd: appliedCompEnd, compLabel: label };
    }

    if (!startISO || !endISO) return empty;

    // Convert current period to local YYYY-MM-DD dates
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: orgTimezone });
    const startDate = fmt.format(new Date(startISO));   // e.g. "2026-06-01"
    const endDate   = fmt.format(new Date(endISO));     // e.g. "2026-06-30"
    const [yr, mo] = startDate.split("-").map(Number);

    // Helper: shift a YYYY-MM-DD string by N calendar days
    const shiftDate = (dateStr: string, days: number): string => {
      const d = new Date(dateStr + "T12:00:00");
      d.setDate(d.getDate() + days);
      return new Intl.DateTimeFormat("en-CA").format(d);
    };

    if (dateRange === "month") {
      // Previous calendar month (handles year rollover)
      const prevMo = mo === 1 ? 12 : mo - 1;
      const prevYr = mo === 1 ? yr - 1 : yr;
      const lastDay = new Date(prevYr, prevMo, 0).getDate(); // day 0 of month M = last day of M-1
      const cs = `${prevYr}-${String(prevMo).padStart(2, "0")}-01`;
      const ce = `${prevYr}-${String(prevMo).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
      return { compSessionStart: cs, compSessionEnd: ce, compLabel: "last month" };
    }

    if (dateRange === "year") {
      return { compSessionStart: `${yr - 1}-01-01`, compSessionEnd: `${yr - 1}-12-31`, compLabel: "last year" };
    }

    // today / week / custom-range: shift back by the same number of calendar days
    const durDays =
      Math.round(
        (new Date(endDate + "T12:00:00").getTime() - new Date(startDate + "T12:00:00").getTime()) / 86400000
      ) + 1; // inclusive
    const cs = shiftDate(startDate, -durDays);
    const ce = shiftDate(endDate,   -durDays);
    let label = "previous period";
    if (dateRange === "today") label = "yesterday";
    else if (dateRange === "week") label = "last week";
    return { compSessionStart: cs, compSessionEnd: ce, compLabel: label };
  }, [startISO, endISO, dateRange, customMode, appliedCompStart, appliedCompEnd, orgTimezone]);

  /* ── Whether a comparison period is active ─────────────────── */

  const isComparisonActive = dateRange !== "custom" || customMode === "compare";

  /* ── Fetch data — uses ISO strings so deps are stable primitives ── */

  // Extract a local YYYY-MM-DD date string from an ISO timestamp, respecting orgTimezone
  const toLocalDate = useCallback((iso: string, tz: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso)), []);

  const fetchData = useCallback(async (qStart: string, qEnd: string, tz: string) => {
    if (!qStart || !qEnd) {
      setLoading(false);
      return;
    }
    // Wait for the place, so another place's data never flashes up.
    if (!workPlace.ready) return;
    const { place, peopleIds } = workPlace;
    setLoading(true);
    try {
      const supabase = createClient();

      // Get current user and role
      const { data: { user } } = await supabase.auth.getUser();
      const currentUserId = user?.id || null;
      setUserId(currentUserId);

      if (currentUserId) {
        const { data: profileData } = await supabase
          .from("profiles")
          .select("role")
          .eq("id", currentUserId)
          .single();
        const userRole = (profileData?.role as UserRole) || "va";
        setRole(userRole);
      }

      // Profiles first (small table) so the screenshot count queries below can be
      // scoped per user — counting is fast even over a year of data; paging through
      // every row just to count them is what made wide ranges slow to load.
      const profilesRes = await supabase.from("profiles").select("*");
      const allProfiles = peopleInPlace((profilesRes.data ?? []) as Profile[], place, peopleIds);
      const profileIds = allProfiles.map((p) => p.id);

      const logsPromise = Promise.resolve(
        filterToPlace(supabase.from("time_logs").select("*"), place)
          .is("deleted_at", null)
          .gte("session_date", toLocalDate(qStart, tz))
          .lte("session_date", toLocalDate(qEnd, tz))
          .order("start_time", { ascending: true })
      );
      // On a client team a person may also have agency screenshots — count
      // only the ones taken on that team's logs.
      const countsPromise =
        place && !place.agency
          ? logsPromise.then((r) =>
              fetchScreenshotCountsInRange(supabase, qStart, qEnd, profileIds, ((r.data ?? []) as TimeLog[]).map((l) => l.id))
            )
          : fetchScreenshotCountsInRange(supabase, qStart, qEnd, profileIds);

      const [logsRes, screenshotCountsRes, submissionsRes] = await Promise.all([
        logsPromise,
        countsPromise,
        supabase
          .from("task_submissions")
          .select("id, assigned_task_id, user_id, created_at")
          .eq("message_type", "submission")
          .gte("created_at", qStart)
          .lte("created_at", qEnd)
          .order("created_at", { ascending: true }),
      ]);

      setLogs((logsRes.data ?? []) as TimeLog[]);
      setProfiles(allProfiles);
      setScreenshotCounts(screenshotCountsRes);

      // Parent tasks carry the account, due date, and revision tally the
      // drill-down needs; fetched by id so the query stays scoped to the
      // submissions actually in range.
      const subRows = (submissionsRes.data ?? []) as SubmissionRow[];
      const taskIds = Array.from(
        new Set(subRows.map((s) => s.assigned_task_id).filter((id): id is number => id != null))
      );
      if (taskIds.length > 0) {
        const [{ data: taskRows }, { data: revisionRows }] = await Promise.all([
          supabase
            .from("assigned_tasks")
            .select("id, organization_id, task_name, account, due_date, due_time, end_date, end_time, revision_count")
            .in("id", taskIds),
          // Every revision that moved a deadline for these tasks, regardless
          // of when the revision itself was issued — the On-Time report
          // judges each resubmission against whichever one was in force when
          // it landed, same as the "On time" badge on the Submissions page.
          supabase
            .from("task_submissions")
            .select("assigned_task_id, created_at, due_at")
            .eq("message_type", "revision")
            .in("assigned_task_id", taskIds)
            .not("due_at", "is", null),
        ]);
        // Only the submissions on the current place's tasks.
        const placeTasks = ((taskRows ?? []) as Array<AssignedTaskRow & { organization_id?: string | null }>).filter((t) =>
          inPlace(place, t.organization_id)
        );
        const placeTaskIds = new Set(placeTasks.map((t) => t.id));
        setSubmissions(
          subRows.filter((s) => (s.assigned_task_id == null ? inPlace(place, null) : placeTaskIds.has(s.assigned_task_id)))
        );
        setAssignedTasks(placeTasks);
        setRevisionDeadlines((revisionRows ?? []) as RevisionDeadlineRow[]);
      } else {
        setSubmissions(subRows.filter(() => inPlace(place, null)));
        setAssignedTasks([]);
        setRevisionDeadlines([]);
      }
    } catch (err) {
      console.error("Reports fetch error:", err);
      // Ensure we still show the page (with empty data) rather than stuck loading
    } finally {
      setLoading(false);
    }
  }, [toLocalDate, workPlace]);

  /* ── Fetch comparison data (previous period) ────────────── */
  // sessionStart / sessionEnd are already YYYY-MM-DD strings — no timezone conversion needed.

  const fetchCompData = useCallback(async (sessionStart: string, sessionEnd: string) => {
    if (!sessionStart || !sessionEnd || !workPlace.ready) return;
    try {
      const supabase = createClient();
      const { data } = await filterToPlace(supabase.from("time_logs").select("*"), workPlace.place)
        .is("deleted_at", null)
        .gte("session_date", sessionStart)
        .lte("session_date", sessionEnd);
      setCompLogs((data ?? []) as TimeLog[]);
    } catch (err) {
      console.error("Comparison fetch error:", err);
    }
  }, [workPlace]);

  /* ── Auto-fetch when startISO/endISO change (for non-custom ranges) ── */

  useEffect(() => {
    if (startISO && endISO) {
      fetchData(startISO, endISO, orgTimezone);
    } else if (dateRange === "custom" && !appliedStart) {
      // Just switched to custom, no dates yet — stop loading, show picker
      setLoading(false);
    }
  }, [startISO, endISO, fetchData, dateRange, appliedStart, orgTimezone]);

  useEffect(() => {
    if (compSessionStart && compSessionEnd) fetchCompData(compSessionStart, compSessionEnd);
  }, [compSessionStart, compSessionEnd, fetchCompData]);

  /* ── Filter by selected VA / Account / Client ───────────── */

  const filteredLogs = useMemo(() => {
    let result = selectedVA === "all" ? logs : logs.filter((l) => l.user_id === selectedVA);
    if (selectedAccount !== "all") result = result.filter((l) => l.account === selectedAccount);
    if (selectedClient !== "all") result = result.filter((l) => l.client_name === selectedClient);
    return result.filter((l) => l.category !== "Clock Out");
  }, [logs, selectedVA, selectedAccount, selectedClient]);

  /* ── Derived filter options ──────────────────────────────── */

  const accountOptions = useMemo(() => {
    const accounts = new Set<string>();
    logs.forEach((l) => { if (l.account) accounts.add(l.account); });
    return Array.from(accounts).sort();
  }, [logs]);

  const clientOptions = useMemo(() => {
    const clients = new Set<string>();
    logs.forEach((l) => { if (l.client_name) clients.add(l.client_name); });
    return Array.from(clients).sort();
  }, [logs]);

  const filteredScreenshotTotal = useMemo(
    () =>
      selectedVA === "all"
        ? screenshotCounts.total
        : screenshotCounts.byUser[selectedVA] || 0,
    [screenshotCounts, selectedVA]
  );

  /* ── Filtered comparison logs ────────────────────────────── */

  const compFilteredLogs = useMemo(() => {
    let result = selectedVA === "all" ? compLogs : compLogs.filter((l) => l.user_id === selectedVA);
    if (selectedAccount !== "all") result = result.filter((l) => l.account === selectedAccount);
    if (selectedClient !== "all") result = result.filter((l) => l.client_name === selectedClient);
    return result.filter((l) => l.category !== "Clock Out");
  }, [compLogs, selectedVA, selectedAccount, selectedClient]);

  /* ── Computed stats (matches Activity Log summary + type/status) ── */

  const reportSummary = useMemo(() => {
    let totalMs = 0;
    let billableMs = 0;
    let wizardMs = 0;
    let fixedCount = 0;
    let hourlyCount = 0;
    let inProgressCount = 0;
    let completedCount = 0;
    let onHoldCount = 0;
    const categoryMs: Record<string, number> = {};

    filteredLogs.forEach((l) => {
      totalMs += l.duration_ms || 0;
      if (l.billable) billableMs += l.duration_ms || 0;
      wizardMs += l.form_fill_ms || 0;

      const cat = normalizeCategoryLabel(l.category);
      categoryMs[cat] = (categoryMs[cat] || 0) + (l.duration_ms || 0);

      // Fixed vs hourly
      if (l.billing_type === "fixed") fixedCount++;
      else hourlyCount++;

      // Progress status
      if (l.progress === "in_progress") inProgressCount++;
      else if (l.progress === "completed") completedCount++;
      else if (l.progress === "on_hold") onHoldCount++;
    });

    // Build sorted category entries (alphabetical; Personal Time is excluded
    // entirely — it's no longer a loggable category, see TaskEntryForm. Pause
    // is excluded too — it's a leftover category from the desktop app's old
    // Pause feature (removed, see memory), already treated as break-like
    // everywhere else (isBreakLike), just never folded into this breakdown.)
    const categories = Object.entries(categoryMs)
      .filter(([name, ms]) => ms > 0 && !["personal", "pause"].includes(name.toLowerCase()))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, ms]) => ({ name, ms }));

    if (wizardMs > 0) {
      categories.push({ name: "Wizard Time", ms: wizardMs });
    }

    return {
      totalMs,
      billableMs,
      wizardMs,
      entries: filteredLogs.length,
      categories,
      fixedCount,
      hourlyCount,
      inProgressCount,
      completedCount,
      onHoldCount,
    };
  }, [filteredLogs]);

  /* ── Progress Report per VA ──────────────────────────────── */

  const progressReports = useMemo((): VAProgress[] => {
    const normCat = normalizeCategoryLabel;

    // allLogs: full date-range logs for this user, NOT filtered by account/client.
    // Used for personal time, break time, and threshold computation — these are
    // person-wide metrics, not account-specific. Filtering by account would zero
    // them out because personal/break logs have account = null.
    const computeMetrics = (logs: TimeLog[], allLogs?: TimeLog[]) => {
      const base = allLogs ?? logs;

      const totalMs = logs.reduce((s, l) => s + (l.duration_ms || 0), 0);
      const billableMs = logs.reduce((s, l) => l.billable ? s + (l.duration_ms || 0) : s, 0);
      const wizardMs = logs.reduce((s, l) => s + (l.form_fill_ms || 0), 0);

      const catMap: Record<string, number> = {};
      logs.forEach((l) => {
        const cat = normCat(l.category || "Task");
        catMap[cat] = (catMap[cat] || 0) + (l.duration_ms || 0);
      });

      const taskMs = catMap["Task"] || 0;
      const planningMs = catMap["Planning"] || 0;
      const communicationMs = catMap["Communication"] || 0;
      const collaborationMs = catMap["Collaboration"] || 0;

      // Break: computed from ALL user logs (base), not account-filtered logs —
      // break logs have account = null, so they vanish when an account filter
      // is active.
      const baseCatMap: Record<string, number> = {};
      base.forEach((l) => {
        const cat = normCat(l.category || "Task");
        baseCatMap[cat] = (baseCatMap[cat] || 0) + (l.duration_ms || 0);
      });
      const breakMs = baseCatMap["Break"] || 0;

      // Per-session-date threshold — also from ALL user logs (base)
      const byDate: Record<string, number> = {};
      base.forEach((l) => {
        const d = l.session_date || (l.start_time ? new Date(l.start_time).toLocaleDateString("en-CA", { timeZone: orgTimezone }) : "unknown");
        byDate[d] = (byDate[d] || 0) + (l.duration_ms || 0);
      });
      let breakThresholdMs = 0;
      Object.values(byDate).forEach((sessionMs) => {
        if (sessionMs >= 8 * 3600000) breakThresholdMs += 45 * 60000;
        else if (sessionMs >= 6 * 3600000) breakThresholdMs += 30 * 60000;
        else if (sessionMs >= 4 * 3600000) breakThresholdMs += 15 * 60000;
      });

      const productivityScore = billableMs > 0 ? (taskMs / billableMs) * 100 : 0;

      return {
        totalMs, billableMs, wizardMs, taskMs, planningMs, communicationMs, collaborationMs,
        breakMs, breakThresholdMs, productivityScore, catMap,
      };
    };

    const userIds = new Set<string>([
      ...filteredLogs.map((l) => l.user_id),
      ...compFilteredLogs.map((l) => l.user_id),
    ]);

    return Array.from(userIds).map((uid) => {
      const currLogs = filteredLogs.filter((l) => l.user_id === uid);
      // Unfiltered-by-account logs for this user (personal/break are not account-specific)
      const allCurrLogs = logs.filter((l) => l.user_id === uid);
      const prevLogs = compFilteredLogs.filter((l) => l.user_id === uid);
      const allPrevLogs = compLogs.filter((l) => l.user_id === uid);
      const curr = computeMetrics(currLogs, allCurrLogs);
      const prev = computeMetrics(prevLogs, allPrevLogs);

      // CategoryTrend[] kept for insights section (% of billableMs)
      const allCats = new Set([...Object.keys(curr.catMap), ...Object.keys(prev.catMap)]);
      const categories: CategoryTrend[] = Array.from(allCats).map((name) => {
        const currentMs = curr.catMap[name] || 0;
        const prevMs = prev.catMap[name] || 0;
        const currentPct = curr.billableMs > 0 ? (currentMs / curr.billableMs) * 100 : 0;
        const prevPct = prev.billableMs > 0 ? (prevMs / prev.billableMs) * 100 : 0;
        return { name, currentMs, currentPct, prevMs, prevPct, deltaPct: currentPct - prevPct };
      }).sort((a, b) => b.currentMs - a.currentMs);

      return {
        userId: uid,
        profile: profiles.find((p) => p.id === uid),
        currentTotalMs: curr.totalMs,
        prevTotalMs: prev.totalMs,
        productivityScore: curr.productivityScore,
        prevProductivityScore: prev.productivityScore,
        taskMs: curr.taskMs,
        prevTaskMs: prev.taskMs,
        planningMs: curr.planningMs,
        prevPlanningMs: prev.planningMs,
        communicationMs: curr.communicationMs,
        prevCommunicationMs: prev.communicationMs,
        collaborationMs: curr.collaborationMs,
        prevCollaborationMs: prev.collaborationMs,
        wizardMs: curr.wizardMs,
        prevWizardMs: prev.wizardMs,
        billableMs: curr.billableMs,
        prevBillableMs: prev.billableMs,
        breakMs: curr.breakMs,
        prevBreakMs: prev.breakMs,
        breakThresholdMs: curr.breakThresholdMs,
        prevBreakThresholdMs: prev.breakThresholdMs,
        categories,
        screenshotCount: screenshotCounts.byUser[uid] || 0,
      };
    }).sort((a, b) => b.currentTotalMs - a.currentTotalMs);
  }, [filteredLogs, compFilteredLogs, logs, compLogs, profiles, screenshotCounts, orgTimezone]);

  // Keep these for the daily chart and financial summary
  const totalHoursMs = reportSummary.totalMs;
  const billableMs = reportSummary.billableMs;
  const breakMs = reportSummary.categories.find((c) => c.name === "Break")?.ms || 0;
  const tasksCompleted = filteredLogs.filter((l) => l.end_time && !isBreakLike(l.category)).length;

  /* ── Daily chart data ────────────────────────────────────── */

  const dailyData: DailyData[] = useMemo(() => {
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    const buildDay = (dateStr: string, label: string): DailyData => {
      const dayLogs = filteredLogs.filter(
        (l) =>
          (l.session_date ||
            (l.start_time
              ? new Date(l.start_time).toLocaleDateString("en-CA", { timeZone: orgTimezone })
              : "")) === dateStr
      );
      return {
        label,
        date: dateStr,
        billableMs: dayLogs
          .filter((l) => l.billable)
          .reduce((sum, l) => sum + (l.duration_ms || 0), 0),
        totalMs: dayLogs.reduce((sum, l) => sum + (l.duration_ms || 0), 0),
      };
    };

    if (dateRange === "today") {
      const dateStr = new Date().toLocaleDateString("en-CA", { timeZone: orgTimezone });
      const label = new Date().toLocaleDateString("en-US", { weekday: "short", timeZone: orgTimezone });
      return [buildDay(dateStr, label)];
    } else if (dateRange === "week") {
      const days: DailyData[] = [];
      const ws = new Date(getWeekBoundsInTimezone(orgTimezone).start);
      for (let i = 0; i < 7; i++) {
        const d = new Date(ws.getTime() + i * 86400000);
        const dateStr = d.toLocaleDateString("en-CA", { timeZone: orgTimezone });
        const label = d.toLocaleDateString("en-US", { weekday: "short", timeZone: orgTimezone });
        days.push(buildDay(dateStr, label));
      }
      return days;
    } else if (dateRange === "year") {
      const months: DailyData[] = [];
      const yearStr = startISO ? new Date(startISO).toLocaleDateString("en-CA", { timeZone: orgTimezone }).slice(0, 4) : String(new Date().getFullYear());
      const year = parseInt(yearStr);
      const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      for (let m = 0; m < 12; m++) {
        const prefix = `${year}-${String(m + 1).padStart(2, "0")}`;
        const monthLogs = filteredLogs.filter((l) => {
          const d = l.session_date || (l.start_time ? new Date(l.start_time).toLocaleDateString("en-CA", { timeZone: orgTimezone }) : "");
          return d.startsWith(prefix);
        });
        months.push({
          label: monthNames[m],
          date: `${prefix}-01`,
          billableMs: monthLogs.filter((l) => l.billable).reduce((s, l) => s + (l.duration_ms || 0), 0),
          totalMs: monthLogs.reduce((s, l) => s + (l.duration_ms || 0), 0),
        });
      }
      return months;
    } else if (dateRange === "custom" && appliedStart && appliedEnd) {
      const days: DailyData[] = [];
      const s = new Date(appliedStart + "T12:00:00");
      const e = new Date(appliedEnd + "T12:00:00");
      const diffDays = Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
      for (let i = 0; i < diffDays && i < 90; i++) {
        const d = new Date(s.getTime() + i * 86400000);
        const dateStr = d.toLocaleDateString("en-CA", { timeZone: orgTimezone });
        // For short ranges show day names, for longer ranges show date
        const label =
          diffDays <= 14
            ? `${dayNames[d.getDay()]} ${d.getDate()}`
            : d.getDate().toString();
        days.push(buildDay(dateStr, label));
      }
      return days;
    } else {
      const days: DailyData[] = [];
      const monthStr = new Date(startISO).toLocaleDateString("en-CA", { timeZone: orgTimezone }).slice(0, 7);
      const [yearStr, monthNumStr] = monthStr.split("-");
      const year = Number(yearStr);
      const monthNum = Number(monthNumStr);
      const daysInMonth = new Date(year, monthNum, 0).getDate();
      for (let i = 1; i <= daysInMonth; i++) {
        const d = new Date(`${monthStr}-${String(i).padStart(2, "0")}T12:00:00`);
        const dateStr = d.toLocaleDateString("en-CA", { timeZone: orgTimezone });
        days.push(buildDay(dateStr, i.toString()));
      }
      return days;
    }
  }, [filteredLogs, dateRange, startISO, appliedStart, appliedEnd, orgTimezone]);

  const maxDayMs = useMemo(
    () => Math.max(...dailyData.map((d) => d.totalMs), 1),
    [dailyData]
  );

  /* ── By account ──────────────────────────────────────────── */

  const accountHours: AccountHours[] = useMemo(() => {
    const map: Record<string, number> = {};
    filteredLogs.forEach((l) => {
      const key = (l.billable && l.account) ? l.account : "Personal / Unbilled";
      map[key] = (map[key] || 0) + (l.duration_ms || 0);
    });
    return Object.entries(map)
      .map(([account, totalMs]) => ({ account, totalMs }))
      .sort((a, b) => {
        // "Personal / Unbilled" always goes last
        if (a.account === "Personal / Unbilled") return 1;
        if (b.account === "Personal / Unbilled") return -1;
        return b.totalMs - a.totalMs;
      });
  }, [filteredLogs]);

  const maxAccountMs = useMemo(
    () => Math.max(...accountHours.map((a) => a.totalMs), 1),
    [accountHours]
  );

  /* ── Submissions, itemized under their account ───────────── */
  //
  // Logged time is matched to a submitted task by time_logs.assigned_task_id
  // first (stamped when the task is started/resumed — see the PATCH handler
  // at src/app/api/assigned-tasks/[id]/route.ts). Older logs from before that
  // stamping existed fall back to task name + account + VA, which collapses
  // distinct tasks that happen to share a name (e.g. recurring "MinuteFlow
  // Work" entries) onto the same total — kept only as a best-effort fallback,
  // not used once id-matched logs exist for a task.

  const filteredSubmissions = useMemo(() => {
    const taskById = new Map(assignedTasks.map((t) => [t.id, t]));
    return submissions.filter((s) => {
      if (selectedVA !== "all" && s.user_id !== selectedVA) return false;
      if (selectedAccount !== "all") {
        const task = s.assigned_task_id != null ? taskById.get(s.assigned_task_id) : undefined;
        if (task?.account !== selectedAccount) return false;
      }
      return true;
    });
  }, [submissions, assignedTasks, selectedVA, selectedAccount]);

  const submissionsByAccount = useMemo(() => {
    const taskById = new Map(assignedTasks.map((t) => [t.id, t]));

    // Logged ms keyed by assigned_task_id — the precise match — and as a
    // fallback by "user|account|task name" for logs stamped before that
    // column existed.
    const msByTaskId = new Map<number, number>();
    const loggedMs = new Map<string, number>();
    const matchKey = (userId: string, account: string | null, taskName: string | null) =>
      `${userId}|${(account ?? "").trim().toLowerCase()}|${(taskName ?? "").trim().toLowerCase()}`;
    filteredLogs.forEach((l) => {
      if (l.assigned_task_id != null) {
        msByTaskId.set(l.assigned_task_id, (msByTaskId.get(l.assigned_task_id) ?? 0) + (l.duration_ms || 0));
      }
      const key = matchKey(l.user_id, l.account, l.task_name);
      loggedMs.set(key, (loggedMs.get(key) ?? 0) + (l.duration_ms || 0));
    });

    // Collapse repeat submissions of the same task into one item.
    const byTask = new Map<number, SubmittedTaskItem>();
    filteredSubmissions.forEach((s) => {
      if (s.assigned_task_id == null) return;
      const task = taskById.get(s.assigned_task_id);
      if (!task) return;

      const existing = byTask.get(task.id);
      if (existing) {
        existing.submissionCount += 1;
        if (s.created_at > existing.lastSubmittedAt) {
          existing.lastSubmittedAt = s.created_at;
          existing.overdue = isPastDue(task, s.created_at, orgTimezone);
        }
        return;
      }

      const profile = profiles.find((p) => p.id === s.user_id);
      const idMs = msByTaskId.get(task.id);
      const key = matchKey(s.user_id, task.account, task.task_name);
      const ms = idMs ?? loggedMs.get(key);
      byTask.set(task.id, {
        assignedTaskId: task.id,
        taskName: task.task_name,
        vaName: profile?.full_name || profile?.username || "Unknown",
        lastSubmittedAt: s.created_at,
        submissionCount: 1,
        revisionCount: task.revision_count ?? 0,
        overdue: isPastDue(task, s.created_at, orgTimezone),
        totalMs: ms ?? 0,
        matched: ms != null,
      });
    });

    const byAccount = new Map<string, SubmittedTaskItem[]>();
    byTask.forEach((item) => {
      const task = taskById.get(item.assignedTaskId);
      const account = task?.account?.trim() || "No Account";
      if (!byAccount.has(account)) byAccount.set(account, []);
      byAccount.get(account)!.push(item);
    });
    byAccount.forEach((items) =>
      items.sort((a, b) => b.lastSubmittedAt.localeCompare(a.lastSubmittedAt))
    );
    return byAccount;
  }, [filteredSubmissions, assignedTasks, filteredLogs, profiles, orgTimezone]);

  const accountBreakdown: AccountBreakdown[] = useMemo(
    () =>
      accountHours.map((a) => ({
        account: a.account,
        totalMs: a.totalMs,
        submissions: submissionsByAccount.get(a.account) ?? [],
      })),
    [accountHours, submissionsByAccount]
  );

  /* ── On-Time Report ───────────────────────────────────────
   * Per submission, judged against the task's own due date, or the most
   * recent revision deadline issued before it — exactly the same formula
   * behind the "On time" badge on the Submissions page (see @/lib/onTime).
   * A submission whose task carries no deadline at all isn't judged either
   * way; it's counted separately so it doesn't silently inflate or deflate
   * the percentage. */
  const onTimeByVa = useMemo(() => {
    const taskById = new Map(assignedTasks.map((t) => [t.id, t]));
    const revisionsByTask = new Map<number, RevisionDeadlineRow[]>();
    revisionDeadlines.forEach((r) => {
      if (r.assigned_task_id == null) return;
      const list = revisionsByTask.get(r.assigned_task_id) ?? [];
      list.push(r);
      revisionsByTask.set(r.assigned_task_id, list);
    });

    const byVa = new Map<
      string,
      { judged: number; onTime: number; late: number; noDeadline: number }
    >();

    filteredSubmissions.forEach((s) => {
      const entry = byVa.get(s.user_id) ?? { judged: 0, onTime: 0, late: 0, noDeadline: 0 };
      const task = s.assigned_task_id != null ? taskById.get(s.assigned_task_id) : undefined;
      const priorRevision =
        s.assigned_task_id != null
          ? (revisionsByTask.get(s.assigned_task_id) ?? [])
              .filter((r) => r.created_at < s.created_at)
              .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
          : undefined;
      const late = isLate(s.created_at, task ?? null, orgTimezone, priorRevision?.due_at ?? null);
      if (late === null) entry.noDeadline += 1;
      else {
        entry.judged += 1;
        if (late) entry.late += 1;
        else entry.onTime += 1;
      }
      byVa.set(s.user_id, entry);
    });

    const rows = Array.from(byVa.entries()).map(([vaId, stats]) => {
      const profile = profiles.find((p) => p.id === vaId);
      return {
        userId: vaId,
        name: profile?.full_name || profile?.username || "Unknown",
        ...stats,
        onTimePct: stats.judged > 0 ? (stats.onTime / stats.judged) * 100 : null,
      };
    });
    rows.sort((a, b) => a.name.localeCompare(b.name));

    const totals = rows.reduce(
      (sum, r) => ({
        judged: sum.judged + r.judged,
        onTime: sum.onTime + r.onTime,
        late: sum.late + r.late,
        noDeadline: sum.noDeadline + r.noDeadline,
      }),
      { judged: 0, onTime: 0, late: 0, noDeadline: 0 }
    );

    return { rows, totals };
  }, [filteredSubmissions, assignedTasks, revisionDeadlines, profiles, orgTimezone]);

  /* ── Handling Time ────────────────────────────────────────
   * Estimate vs actual on each task submitted in range, from the same loader
   * as the Submit window (whole-task time). Counts per VA via
   * summarizeHandlingTime; the over-estimate list carries the reasons, which
   * the draft wants accessible in Insights. */
  const handlingTaskIds = useMemo(() => filteredSubmissions.map((s) => s.assigned_task_id), [filteredSubmissions]);
  const varianceByTask = useTaskVariances(handlingTaskIds);
  const handlingByVa = useMemo(() => {
    const items = filteredSubmissions
      .filter((s): s is SubmissionRow & { assigned_task_id: number } => s.assigned_task_id != null)
      .map((s) => ({ userId: s.user_id, taskId: s.assigned_task_id }));
    const { byUser, totals } = summarizeHandlingTime(items, varianceByTask);
    const nameOf = (id: string) => {
      const p = profiles.find((x) => x.id === id);
      return p?.full_name || p?.username || "Unknown";
    };
    const rows = Array.from(byUser.entries())
      .map(([userId, c]) => ({ userId, name: nameOf(userId), ...c }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const taskById = new Map(assignedTasks.map((t) => [t.id, t]));
    const seen = new Set<string>();
    const overTasks: Array<{
      userId: string;
      taskId: number;
      taskName: string;
      vaName: string;
      estimateMs: number;
      actualMs: number;
      share: number;
      reason: string | null;
    }> = [];
    for (const { userId, taskId } of items) {
      const key = `${userId}:${taskId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const info = varianceByTask.get(taskId);
      if (!info) continue;
      const bucket = handlingBucket(info);
      if (bucket !== "over_reason" && bucket !== "over_no_reason") continue;
      const v = timeVariance(info.plannedMinutes, info.actualMs);
      if (!v) continue;
      overTasks.push({
        userId,
        taskId,
        taskName: taskById.get(taskId)?.task_name || "Untitled task",
        vaName: nameOf(userId),
        estimateMs: v.estimateMs,
        actualMs: v.actualMs,
        share: v.share,
        reason: info.varianceReason?.trim() || null,
      });
    }
    overTasks.sort((a, b) => b.share - a.share);
    return { rows, totals, overTasks };
  }, [filteredSubmissions, varianceByTask, profiles, assignedTasks]);

  /* ── Planning Time (part of Calendar Set-Up) ─────────────────────────────
   * Time logged under the "Planning" category (Sorting Tasks), as a share of
   * each VA's scheduled hours — Toni confirmed 5% of the weekly shift as the
   * threshold (2026-09-29). Scheduled hours reuse shiftHoursFromProfile /
   * workDaysFromProfile, the same helpers behind the Portal's own Schedule
   * card and the Budget widget, so this can't disagree with what a VA
   * already sees there. Prorated by how many days the selected range covers,
   * so "This Month" or "This Year" scale the same weekly figure rather than
   * needing a separate formula per range length.
   *
   * NOT included here: whether the plan was submitted by Friday 5pm EST —
   * there's no timestamp recorded anywhere for when a VA's schedule was last
   * set, so that half can't be built without a decision first. See the PR
   * description.
   */
  const planningTimeByVa = useMemo(() => {
    const rangeDays = start && end ? Math.max((end.getTime() - start.getTime()) / 86400000, 0) : 0;

    const msByVa = new Map<string, number>();
    filteredLogs.forEach((l) => {
      if (normalizeCategoryLabel(l.category || "Task") !== "Planning") return;
      msByVa.set(l.user_id, (msByVa.get(l.user_id) ?? 0) + (l.duration_ms || 0));
    });

    const relevantProfiles = selectedVA === "all" ? profiles : profiles.filter((p) => p.id === selectedVA);

    const rows = relevantProfiles.map((profile) => {
      const dailyHours = shiftHoursFromProfile(profile);
      const days = workDaysFromProfile(profile).length;
      const weeklyScheduledMs = dailyHours ? dailyHours * days * 3600000 : null;
      const scheduledMs = weeklyScheduledMs != null ? weeklyScheduledMs * (rangeDays / 7) : null;
      const planningMs = msByVa.get(profile.id) ?? 0;
      return {
        userId: profile.id,
        name: profile.full_name || profile.username || "Unknown",
        planningMs,
        scheduledMs,
        pct: scheduledMs && scheduledMs > 0 ? (planningMs / scheduledMs) * 100 : null,
      };
    });

    // Only show a VA who either logged some planning time or has a schedule
    // set — someone with neither has nothing this report can say about them.
    const filtered = rows.filter((r) => r.planningMs > 0 || r.scheduledMs != null);
    filtered.sort((a, b) => a.name.localeCompare(b.name));
    return filtered;
  }, [filteredLogs, profiles, selectedVA, start, end]);

  /* ── By person ───────────────────────────────────────────── */

  const personHours: PersonHours[] = useMemo(() => {
    const map: Record<string, { totalMs: number; taskCount: number }> = {};
    filteredLogs
      .forEach((l) => {
        if (!map[l.user_id]) map[l.user_id] = { totalMs: 0, taskCount: 0 };
        map[l.user_id].totalMs += l.duration_ms || 0;
        map[l.user_id].taskCount += 1;
      });
    return profiles
      .map((p) => ({
        profile: p,
        totalMs: map[p.id]?.totalMs || 0,
        taskCount: map[p.id]?.taskCount || 0,
      }))
      .sort((a, b) => b.totalMs - a.totalMs);
  }, [filteredLogs, profiles]);

  /* ── VA Breakdown (per-VA hours + projects + tasks) ─────── */

  const vaBreakdown = useMemo(() => {
    const map: Record<string, {
      profile: Profile | undefined;
      totalMs: number;
      projects: Record<string, number>;
      tasks: Record<string, number>;
    }> = {};

    filteredLogs
      .filter((l) => l.end_time && !isBreakLike(l.category))
      .forEach((l) => {
        if (!map[l.user_id]) {
          map[l.user_id] = {
            profile: profiles.find((p) => p.id === l.user_id),
            totalMs: 0,
            projects: {},
            tasks: {},
          };
        }
        map[l.user_id].totalMs += l.duration_ms || 0;
        const proj = l.project || "No Project";
        map[l.user_id].projects[proj] = (map[l.user_id].projects[proj] || 0) + (l.duration_ms || 0);
        const task = l.task_name || "Untitled";
        map[l.user_id].tasks[task] = (map[l.user_id].tasks[task] || 0) + (l.duration_ms || 0);
      });

    return Object.values(map)
      .filter((v) => v.totalMs > 0)
      .sort((a, b) => b.totalMs - a.totalMs);
  }, [filteredLogs, profiles]);

  /* ── Project & Task Summary ──────────────────────────────── */

  const projectSummary: ProjectSummaryItem[] = useMemo(() => {
    const map: Record<string, { totalMs: number; count: number }> = {};
    filteredLogs
      .filter((l) => l.end_time && !isBreakLike(l.category) && l.category !== "Personal")
      .forEach((l) => {
        const proj = l.project || "No Project";
        if (!map[proj]) map[proj] = { totalMs: 0, count: 0 };
        map[proj].totalMs += l.duration_ms || 0;
        map[proj].count += 1;
      });
    return Object.entries(map)
      .map(([name, data]) => ({ name, totalMs: data.totalMs, count: data.count }))
      .sort((a, b) => b.totalMs - a.totalMs);
  }, [filteredLogs]);

  const taskSummary: TaskSummaryItem[] = useMemo(() => {
    const map: Record<string, { totalMs: number; count: number }> = {};
    filteredLogs
      .filter((l) => l.end_time && !isBreakLike(l.category) && l.category !== "Personal")
      .forEach((l) => {
        const task = l.task_name || "Untitled Task";
        if (!map[task]) map[task] = { totalMs: 0, count: 0 };
        map[task].totalMs += l.duration_ms || 0;
        map[task].count += 1;
      });
    return Object.entries(map)
      .map(([name, data]) => ({ name, totalMs: data.totalMs, count: data.count }))
      .sort((a, b) => b.totalMs - a.totalMs);
  }, [filteredLogs]);

  /* ── Export CSV ───────────────────────────────────────────── */

  const exportCSV = useCallback(() => {
    const header = [
      "Date",
      "Start Time",
      "End Time",
      "Duration (min)",
      "User",
      "Full Name",
      "Task",
      "Category",
      "Project",
      "Account",
      "Client",
      "Billable",
      "Client Memo",
      "Internal Memo",
    ];

    const rows = filteredLogs.map((l) => {
      const startDate = l.start_time
        ? new Date(l.start_time).toLocaleDateString("en-US", { timeZone: orgTimezone })
        : "";
      const startTime = l.start_time
        ? new Date(l.start_time).toLocaleTimeString("en-US", { timeZone: orgTimezone })
        : "";
      const endTime = l.end_time
        ? new Date(l.end_time).toLocaleTimeString("en-US", { timeZone: orgTimezone })
        : "";
      const mins = l.duration_ms ? Math.round(l.duration_ms / 60000) : 0;
      return [
        startDate,
        startTime,
        endTime,
        mins.toString(),
        l.username || "",
        l.full_name || "",
        l.task_name || "",
        l.category || "",
        l.project || "",
        l.account || "",
        l.client_name || "",
        l.billable ? "Yes" : "No",
        l.client_memo || "",
        l.internal_memo || "",
      ];
    });

    const csvContent = [header, ...rows]
      .map((row) =>
        row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(",")
      )
      .join("\n");

    const blob = new Blob(["\uFEFF" + csvContent], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `MinuteFlow-Report-${start.toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }, [filteredLogs, start, orgTimezone]);

  /* ── Export XLSX (HTML table for Excel) ──────────────────── */

  const exportXLSX = useCallback(() => {
    let html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>`;
    html += `<table border="1"><thead><tr>`;
    const headers = [
      "Date",
      "Start",
      "End",
      "Duration (min)",
      "User",
      "Full Name",
      "Task",
      "Category",
      "Project",
      "Account",
      "Client",
      "Billable",
      "Client Memo",
      "Internal Memo",
    ];
    headers.forEach((h) => {
      html += `<th style="background:#3d3229;color:#fff;font-weight:bold;">${h}</th>`;
    });
    html += `</tr></thead><tbody>`;

    filteredLogs.forEach((l) => {
      const cat = l.category || "Task";
      const bg =
        isBreakLike(cat)
          ? "#fff3cd"
          : cat === "Personal"
            ? "#fce4ec"
            : l.billable
              ? "#e8f4f8"
              : "#f5f5f5";
      html += `<tr style="background:${bg}">`;
      html += `<td>${l.start_time ? new Date(l.start_time).toLocaleDateString("en-US", { timeZone: orgTimezone }) : ""}</td>`;
      html += `<td>${l.start_time ? new Date(l.start_time).toLocaleTimeString("en-US", { timeZone: orgTimezone }) : ""}</td>`;
      html += `<td>${l.end_time ? new Date(l.end_time).toLocaleTimeString("en-US", { timeZone: orgTimezone }) : ""}</td>`;
      html += `<td>${l.duration_ms ? Math.round(l.duration_ms / 60000) : 0}</td>`;
      html += `<td>${l.username || ""}</td>`;
      html += `<td>${l.full_name || ""}</td>`;
      html += `<td>${l.task_name || ""}</td>`;
      html += `<td>${cat}</td>`;
      html += `<td>${l.project || ""}</td>`;
      html += `<td>${l.account || ""}</td>`;
      html += `<td>${l.client_name || ""}</td>`;
      html += `<td>${l.billable ? "Yes" : "No"}</td>`;
      html += `<td>${l.client_memo || ""}</td>`;
      html += `<td>${l.internal_memo || ""}</td>`;
      html += `</tr>`;
    });

    html += `</tbody></table></body></html>`;

    const blob = new Blob([html], { type: "application/vnd.ms-excel" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `MinuteFlow-Report-${start.toISOString().slice(0, 10)}.xls`;
    link.click();
    URL.revokeObjectURL(url);
  }, [filteredLogs, start, orgTimezone]);

  /* ── Render ──────────────────────────────────────────────── */

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">
            Reports
          </h1>
          <p className="mt-0.5 text-[13px] text-bark">{periodLabel}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Overview vs Progress is now switched via the Monitoring sub-nav
              (Report / Progress tabs) — see MonitoringSubNav.tsx. */}
          {/* VA Filter (admin/manager only) */}
          {hasBroadAdminAccess({ role }) && (
            <select
              value={selectedVA}
              onChange={(e) => setSelectedVA(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] font-semibold text-espresso shadow-sm outline-none focus:border-terracotta"
            >
              <option value="all">All Team</option>
              {profiles
                .filter((p) => p.is_active !== false && shownInFilters(p))
                .sort((a, b) => (a.full_name || "").localeCompare(b.full_name || ""))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.full_name || p.username || "Unknown"}
                  </option>
                ))}
            </select>
          )}
          {/* Account Filter */}
          {accountOptions.length > 0 && (
            <select
              value={selectedAccount}
              onChange={(e) => setSelectedAccount(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] font-semibold text-espresso shadow-sm outline-none focus:border-terracotta"
            >
              <option value="all">All Accounts</option>
              {accountOptions.map((a) => (
                <option key={a} value={a}>{a}</option>
              ))}
            </select>
          )}
          {/* Client Filter */}
          {clientOptions.length > 0 && (
            <select
              value={selectedClient}
              onChange={(e) => setSelectedClient(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] font-semibold text-espresso shadow-sm outline-none focus:border-terracotta"
            >
              <option value="all">All Clients</option>
              {clientOptions.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          )}
          <button
            onClick={() => setDateRange("today")}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all ${
              dateRange === "today"
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            Today
          </button>
          <button
            onClick={() => setDateRange("week")}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all ${
              dateRange === "week"
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            This Week
          </button>
          <button
            onClick={() => setDateRange("month")}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all ${
              dateRange === "month"
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            This Month
          </button>
          <button
            onClick={() => setDateRange("year")}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all ${
              dateRange === "year"
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            This Year
          </button>
          <button
            onClick={() => setDateRange("custom")}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all ${
              dateRange === "custom"
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            Custom
          </button>
          <button
            onClick={exportCSV}
            className="rounded-lg bg-parchment px-4 py-2 text-[13px] font-semibold text-walnut border border-sand transition-all hover:bg-sand"
          >
            Export CSV
          </button>
          <button
            onClick={exportXLSX}
            className="rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840]"
          >
            Export XLSX
          </button>
        </div>
      </div>

      {/* Custom Date Range Picker — two-step flow */}
      {dateRange === "custom" && (
        <div className="mb-6 rounded-xl border border-sand bg-white px-5 py-4">
          {customMode === null && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[13px] font-semibold text-espresso">Choose mode:</span>
              <button
                onClick={() => setCustomMode("range")}
                className="rounded-lg border border-sand bg-parchment px-4 py-2 text-[13px] font-semibold text-walnut hover:bg-sand transition-colors"
              >
                Range
              </button>
              <button
                onClick={() => setCustomMode("compare")}
                className="rounded-lg border border-sand bg-parchment px-4 py-2 text-[13px] font-semibold text-walnut hover:bg-sand transition-colors"
              >
                Compare
              </button>
              <span className="text-[11px] text-bark">Range: single period, one bar. Compare: two periods side by side with color-coded improvement.</span>
            </div>
          )}

          {customMode === "range" && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={() => { setCustomMode(null); setAppliedStart(""); setAppliedEnd(""); }}
                className="text-[11px] text-bark hover:text-espresso transition-colors"
              >
                ← back
              </button>
              <div className="w-px h-5 bg-sand shrink-0" />
              <label className="text-[13px] font-semibold text-espresso">From</label>
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              <label className="text-[13px] font-semibold text-espresso">To</label>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              {customStart && customEnd ? (
                <button
                  onClick={() => { setAppliedStart(customStart); setAppliedEnd(customEnd); setAppliedCompStart(""); setAppliedCompEnd(""); }}
                  className="rounded-lg bg-terracotta px-5 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840]"
                >
                  Apply
                </button>
              ) : (
                <span className="text-[12px] text-bark">Pick both dates to load data</span>
              )}
            </div>
          )}

          {customMode === "compare" && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={() => { setCustomMode(null); setAppliedStart(""); setAppliedEnd(""); setAppliedCompStart(""); setAppliedCompEnd(""); }}
                className="text-[11px] text-bark hover:text-espresso transition-colors"
              >
                ← back
              </button>
              <div className="w-px h-5 bg-sand shrink-0" />
              <span className="text-[11px] font-semibold text-walnut uppercase tracking-wide">Period A (Analyzing)</span>
              <label className="text-[13px] font-semibold text-espresso">From</label>
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              <label className="text-[13px] font-semibold text-espresso">To</label>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              <div className="w-px h-5 bg-sand shrink-0" />
              <span className="text-[11px] font-semibold text-walnut uppercase tracking-wide">Period B (Comparing to)</span>
              <label className="text-[13px] font-semibold text-espresso">From</label>
              <input
                type="date"
                value={customCompStart}
                onChange={(e) => setCustomCompStart(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              <label className="text-[13px] font-semibold text-espresso">To</label>
              <input
                type="date"
                value={customCompEnd}
                onChange={(e) => setCustomCompEnd(e.target.value)}
                className="rounded-lg border border-sand bg-parchment px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              {customStart && customEnd && customCompStart && customCompEnd ? (
                <button
                  onClick={() => {
                    // Always put the more recent period on top (primary = top bar)
                    const startA = new Date(customStart);
                    const startB = new Date(customCompStart);
                    if (startB > startA) {
                      // Period B is more recent — swap so it becomes primary (top bar)
                      setAppliedStart(customCompStart);
                      setAppliedEnd(customCompEnd);
                      setAppliedCompStart(customStart);
                      setAppliedCompEnd(customEnd);
                    } else {
                      setAppliedStart(customStart);
                      setAppliedEnd(customEnd);
                      setAppliedCompStart(customCompStart);
                      setAppliedCompEnd(customCompEnd);
                    }
                  }}
                  className="rounded-lg bg-terracotta px-5 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840]"
                >
                  Apply
                </button>
              ) : (
                <span className="text-[12px] text-bark">Fill all 4 dates to load comparison</span>
              )}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex flex-wrap gap-4">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div
              key={i}
              className="h-28 w-40 animate-pulse rounded-xl border border-sand bg-white"
            />
          ))}
        </div>
      ) : reportTab === "progress" ? (
        /* ── Progress Report Tab ────────────────────────────────── */
        <div className="space-y-4">
          {progressReports.length === 0 ? (
            <div className="rounded-xl border border-sand bg-white px-5 py-10 text-center">
              <p className="text-[13px] text-bark">No data for this period.</p>
            </div>
          ) : (
            progressReports.map((va) => {
              const name = va.profile?.full_name || va.profile?.username || "Unknown";
              const initials = getInitials(name);
              const avatarColor = getAvatarColor(name);
              const scoreChange = va.productivityScore - va.prevProductivityScore;
              const hoursChange =
                va.prevTotalMs > 0
                  ? ((va.currentTotalMs - va.prevTotalMs) / va.prevTotalMs) * 100
                  : null;

              // Auto-generate insights
              const insights: string[] = [];
              if (va.currentTotalMs > 0 && va.prevTotalMs > 0 && hoursChange !== null && Math.abs(hoursChange) >= 5) {
                insights.push(
                  hoursChange > 0
                    ? `Total hours up ${hoursChange.toFixed(0)}% vs ${compLabel}`
                    : `Total hours down ${Math.abs(hoursChange).toFixed(0)}% vs ${compLabel}`
                );
              }
              const actionableCats = va.categories.filter(
                (c) => !isBreakLike(c.name) && c.name !== "Wizard Time" && c.name.toLowerCase() !== "personal"
              );
              const topUp = actionableCats
                .filter((c) => c.deltaPct > 3)
                .sort((a, b) => b.deltaPct - a.deltaPct)[0];
              const topDown = actionableCats
                .filter((c) => c.deltaPct < -3)
                .sort((a, b) => a.deltaPct - b.deltaPct)[0];
              if (topUp)
                insights.push(`${topUp.name} up ${topUp.deltaPct.toFixed(1)}pp vs ${compLabel}`);
              if (topDown)
                insights.push(
                  `${topDown.name} down ${Math.abs(topDown.deltaPct).toFixed(1)}pp vs ${compLabel}`
                );

              return (
                <div key={va.userId} className="rounded-xl border border-sand bg-white">
                  {/* Card Header */}
                  <div className="flex flex-wrap items-center gap-4 border-b border-parchment px-5 py-4">
                    <div
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[12px] font-bold text-white"
                      style={{ backgroundColor: avatarColor }}
                    >
                      {initials}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[14px] font-bold text-espresso">{name}</div>
                      {va.profile?.position && (
                        <div className="text-[11px] text-bark">{va.profile.position}</div>
                      )}
                    </div>
                    {/* Productivity Score */}
                    <div className="text-right">
                      <div
                        className={`font-serif text-2xl font-bold ${
                          va.productivityScore >= 80
                            ? "text-sage"
                            : va.productivityScore >= 60
                            ? "text-amber"
                            : "text-terracotta"
                        }`}
                      >
                        {va.productivityScore.toFixed(0)}%
                      </div>
                      <div className="flex items-center justify-end gap-1 text-[10px] text-bark">
                        <span>Productivity</span>
                        {Math.abs(scoreChange) >= 1 && (
                          <span
                            className={`font-semibold ${
                              scoreChange > 0 ? "text-sage" : "text-terracotta"
                            }`}
                          >
                            {scoreChange > 0 ? "↑" : "↓"}
                            {Math.abs(scoreChange).toFixed(0)}pp
                          </span>
                        )}
                      </div>
                    </div>
                    {/* Total Hours */}
                    <div className="text-right border-l border-parchment pl-4">
                      <div className="font-serif text-base font-bold text-espresso">
                        {formatDuration(va.currentTotalMs)}
                      </div>
                      <div className="text-[10px] text-bark">
                        vs {formatDuration(va.prevTotalMs)}
                        {hoursChange !== null && Math.abs(hoursChange) >= 1 && (
                          <span
                            className={`ml-1 font-semibold ${
                              hoursChange > 0 ? "text-sage" : "text-terracotta"
                            }`}
                          >
                            {hoursChange > 0 ? "+" : ""}
                            {hoursChange.toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Productivity Meters */}
                  <div className="px-5 py-4">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">
                      Productivity Meters{isComparisonActive && compLabel ? ` — vs ${compLabel}` : ""}
                    </div>
                    <div className="space-y-3">
                      <ProductivityMeterWidget
                        label="Task"
                        currentMs={va.taskMs}
                        denominatorMs={va.billableMs}
                        prevMs={va.prevTaskMs}
                        prevDenominatorMs={va.prevBillableMs}
                        improvementDirection="higher_better"
                      />
                      <ProductivityMeterWidget
                        label="Planning"
                        currentMs={va.planningMs}
                        denominatorMs={va.billableMs}
                        prevMs={va.prevPlanningMs}
                        prevDenominatorMs={va.prevBillableMs}
                        improvementDirection="lower_better"
                      />
                      <ProductivityMeterWidget
                        label="Communication"
                        currentMs={va.communicationMs}
                        denominatorMs={va.billableMs}
                        prevMs={va.prevCommunicationMs}
                        prevDenominatorMs={va.prevBillableMs}
                        improvementDirection="neutral"
                      />
                      <ProductivityMeterWidget
                        label="Collaboration"
                        currentMs={va.collaborationMs}
                        denominatorMs={va.billableMs}
                        prevMs={va.prevCollaborationMs}
                        prevDenominatorMs={va.prevBillableMs}
                        improvementDirection="neutral"
                      />
                      <ProductivityMeterWidget
                        label="Wizard Time"
                        currentMs={va.wizardMs}
                        denominatorMs={va.billableMs}
                        prevMs={va.prevWizardMs}
                        prevDenominatorMs={va.prevBillableMs}
                        improvementDirection="lower_better"
                      />
                      <ProductivityMeterWidget
                        label="Break"
                        currentMs={va.breakMs}
                        denominatorMs={va.breakThresholdMs}
                        prevMs={va.prevBreakMs}
                        prevDenominatorMs={va.prevBreakThresholdMs}
                        redWhenExceeded
                        noAllowanceWhenZero
                        improvementDirection="lower_better"
                      />
                    </div>

                    {/* Progress */}
                    {startISO && endISO && (
                      <div className="mt-4">
                        <VAProgressBar vaId={va.userId} startISO={startISO} endISO={endISO} orgTimezone={orgTimezone} />
                      </div>
                    )}

                    {/* Insights */}
                    {insights.length > 0 && (
                      <div className="mt-4 flex flex-wrap gap-2">
                        {insights.map((insight, i) => (
                          <div
                            key={i}
                            className="rounded-full bg-parchment px-3 py-1 text-[11px] font-semibold text-espresso border border-sand"
                          >
                            {insight.toLowerCase().includes("up") ? "📈 " : "📉 "}
                            {insight}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Screenshots */}
                    {va.screenshotCount > 0 && (
                      <div className="mt-3 text-[11px] text-bark">
                        📷 {va.screenshotCount} screenshot{va.screenshotCount !== 1 ? "s" : ""} captured
                        this period
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <>
          {/* Summary — Overview now carries entries + status, so this is two
              columns rather than three, weighted toward Overview. */}
          <div className="mb-6 grid gap-4 md:grid-cols-[3fr_2fr]">
            {/* Overview — times, entry counts, and status in one card */}
            <div className="rounded-xl border border-sand bg-white px-5 py-4">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">Overview</div>
              <div className="flex flex-wrap gap-x-6 gap-y-4">
                <div>
                  <div className="font-serif text-xl font-bold text-espresso">{formatDuration(reportSummary.totalMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Total Logged</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-sage">{formatDuration(reportSummary.billableMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Billable</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-walnut">{formatDuration(reportSummary.wizardMs)}</div>
                  <div className="text-[10px] text-bark mt-0.5">Wizard Time</div>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap gap-x-6 gap-y-4 border-t border-parchment pt-4">
                <div>
                  <div className="font-serif text-xl font-bold text-espresso">{reportSummary.entries}</div>
                  <div className="text-[10px] text-bark mt-0.5">Total Entries</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-sage">{reportSummary.hourlyCount}</div>
                  <div className="text-[10px] text-bark mt-0.5">Time-based</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-slate-blue">{reportSummary.fixedCount}</div>
                  <div className="text-[10px] text-bark mt-0.5">Output Based</div>
                </div>
                <div>
                  <div className="font-serif text-xl font-bold text-clay-rose">{filteredSubmissions.length}</div>
                  <div className="text-[10px] text-bark mt-0.5">Submissions</div>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap gap-3 border-t border-parchment pt-3">
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-terracotta"></span>
                  <span className="text-[11px] font-semibold">{reportSummary.inProgressCount}</span>
                  <span className="text-[10px] text-bark">In Progress</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-sage"></span>
                  <span className="text-[11px] font-semibold">{reportSummary.completedCount}</span>
                  <span className="text-[10px] text-bark">Completed</span>
                </div>
                {reportSummary.onHoldCount > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber"></span>
                    <span className="text-[11px] font-semibold">{reportSummary.onHoldCount}</span>
                    <span className="text-[10px] text-bark">On Hold</span>
                  </div>
                )}
              </div>
            </div>

            {/* Category Breakdown */}
            <div className="rounded-xl border border-sand bg-white px-5 py-4">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">Categories</div>
              <div className="space-y-1.5">
                {reportSummary.categories.map((cat) => {
                  const colorClass: Record<string, string> = {
                    task: "bg-terracotta",
                    break: "bg-amber",
                    communication: "bg-slate-blue",
                    message: "bg-slate-blue",
                    meeting: "bg-clay-rose",
                    personal: "bg-clay-rose",
                    planning: "bg-amber",
                    "sorting tasks": "bg-amber",
                    sorting: "bg-amber",
                    collaboration: "bg-terracotta",
                    "wizard time": "bg-walnut",
                  };
                  const barColor = colorClass[cat.name.toLowerCase()] || "bg-bark";
                  const pct = reportSummary.totalMs > 0 ? (cat.ms / reportSummary.totalMs) * 100 : 0;
                  return (
                    <div key={cat.name} className="flex items-center gap-2">
                      <span className="text-[11px] text-espresso w-[128px] truncate">{cat.name}</span>
                      <div className="flex-1 h-1.5 rounded bg-parchment overflow-hidden">
                        <div className={`h-full rounded ${barColor}`} style={{ width: `${Math.max(pct, 2)}%` }} />
                      </div>
                      <span className="text-[11px] font-semibold text-espresso w-[60px] text-right">{formatDuration(cat.ms)}</span>
                    </div>
                  );
                })}
                {reportSummary.categories.length === 0 && (
                  <span className="text-[11px] text-bark">No data</span>
                )}
              </div>
            </div>

          </div>

          {/* Daily Hours Chart */}
          <div className="mb-6 rounded-xl border border-sand bg-white">
            <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
              <h3 className="text-sm font-bold text-espresso">Daily Hours</h3>
              <span className="text-[11px] text-bark">
                {dateRange === "today" ? "Today" : dateRange === "week" ? "This week" : dateRange === "month" ? "This month" : dateRange === "year" ? "This year" : "Custom range"}
              </span>
            </div>
            <div
              className="flex items-end gap-2.5 px-5 py-5"
              style={{ height: 220 }}
            >
              {dailyData.map((day) => {
                const billablePercent =
                  maxDayMs > 0 ? (day.billableMs / maxDayMs) * 100 : 0;
                const hasData = day.totalMs > 0;

                return (
                  <div
                    key={day.date}
                    className="flex flex-1 flex-col items-center gap-1.5"
                  >
                    <span className="text-[10px] font-bold text-espresso">
                      {hasData ? formatDuration(day.totalMs) : "\u2014"}
                    </span>
                    <div className="flex w-full flex-col items-stretch gap-0">
                      <div
                        className="w-full rounded-t-md bg-sage"
                        style={{
                          height: `${Math.max(hasData ? billablePercent * 1.4 : 2, hasData ? 4 : 2)}px`,
                          opacity: hasData ? 1 : 0.2,
                        }}
                      />
                    </div>
                    <span className="text-[10px] font-semibold text-bark">
                      {day.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Breakdown — one tabbed box instead of Hours by Account, Project &
              Task Summary, and Team Breakdown as three separate cards. */}
          <div className="mb-6 rounded-xl border border-sand bg-white">
            <div className="flex justify-center border-b border-parchment px-5 py-3">
              <div className="flex gap-1">
                {([
                  ["account", "Accounts"],
                  ["project", "Projects"],
                  ["task", "Tasks"],
                  ["team", "Team"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setSummaryTab(key)}
                    className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
                      summaryTab === key
                        ? "bg-sage text-white"
                        : "bg-stone/10 text-stone hover:bg-stone/20"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* ── By Account ── rows expand to the submissions logged against them */}
            {summaryTab === "account" && (
              <div className="px-5 py-4">
                {accountBreakdown.length === 0 ? (
                  <p className="text-[13px] text-bark">No data yet</p>
                ) : (
                  accountBreakdown.map((item, i) => {
                    const barColors = [
                      "var(--color-terracotta)",
                      "var(--color-sage)",
                      "var(--color-amber)",
                      "var(--color-clay-rose)",
                      "var(--color-slate-blue)",
                      "var(--color-walnut)",
                    ];
                    const barColor = barColors[i % barColors.length];
                    const pct = (item.totalMs / maxAccountMs) * 100;
                    const isOpen = expandedAccounts.has(item.account);
                    const overdueCount = item.submissions.filter((s) => s.overdue).length;

                    return (
                      <div key={item.account} className="border-b border-parchment last:border-b-0">
                        <button
                          onClick={() =>
                            setExpandedAccounts((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.account)) next.delete(item.account);
                              else next.add(item.account);
                              return next;
                            })
                          }
                          className="flex w-full items-center gap-3.5 py-3 text-left group"
                        >
                          <span className="w-5 shrink-0 text-xl leading-none text-bark group-hover:text-espresso transition-colors">
                            {item.submissions.length > 0 ? (isOpen ? "▾" : "▸") : ""}
                          </span>
                          <div className="flex-1 text-[13px] font-semibold text-espresso">
                            {item.account}
                            {item.submissions.length > 0 && (
                              <span className="ml-2 text-[11px] font-normal text-bark">
                                {item.submissions.length} submitted
                              </span>
                            )}
                            {overdueCount > 0 && (
                              <span className="ml-2 text-[10px] font-semibold px-2 py-[2px] rounded-full bg-terracotta-soft text-terracotta border border-terracotta/20">
                                {overdueCount} overdue
                              </span>
                            )}
                          </div>
                          <div className="flex-[2] h-2 overflow-hidden rounded bg-parchment">
                            <div
                              className="h-full rounded"
                              style={{ width: `${pct}%`, backgroundColor: barColor }}
                            />
                          </div>
                          <div className="w-[70px] text-right font-serif text-sm font-bold text-sage">
                            {formatDuration(item.totalMs)}
                          </div>
                        </button>

                        {isOpen && item.submissions.length > 0 && (() => {
                          const SUBMISSIONS_PER_PAGE = 10;
                          const pageCount = Math.ceil(item.submissions.length / SUBMISSIONS_PER_PAGE);
                          const currentPage = Math.min(submissionPage[item.account] ?? 0, pageCount - 1);
                          const pageItems = item.submissions.slice(
                            currentPage * SUBMISSIONS_PER_PAGE,
                            currentPage * SUBMISSIONS_PER_PAGE + SUBMISSIONS_PER_PAGE
                          );
                          const setPage = (updater: (n: number) => number) =>
                            setSubmissionPage((prev) => ({
                              ...prev,
                              [item.account]: Math.max(0, Math.min(pageCount - 1, updater(currentPage))),
                            }));

                          return (
                            <div className="pb-3 pl-6">
                              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1.5">
                                Submitted Work
                              </p>
                              {pageItems.map((sub) => (
                                <div
                                  key={sub.assignedTaskId}
                                  className="flex items-center gap-3 border-b border-parchment py-2 last:border-b-0"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[13px] font-semibold text-espresso truncate">
                                      {sub.taskName}
                                    </div>
                                    <div className="text-[11px] text-stone/80">
                                      {sub.vaName}
                                      {" · "}
                                      {new Date(sub.lastSubmittedAt).toLocaleDateString("en-US", {
                                        month: "short",
                                        day: "numeric",
                                        timeZone: orgTimezone,
                                      })}
                                      {sub.submissionCount > 1 && ` · ${sub.submissionCount} submissions`}
                                      {!sub.matched && " · no time matched"}
                                    </div>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {sub.overdue && (
                                      <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-terracotta-soft text-terracotta border border-terracotta/20">
                                        Overdue
                                      </span>
                                    )}
                                    {sub.revisionCount > 0 && (
                                      <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-amber-50 text-amber-600 border border-amber-200">
                                        {sub.revisionCount} revision{sub.revisionCount !== 1 ? "s" : ""}
                                      </span>
                                    )}
                                    <span className="w-[70px] text-right font-serif text-sm font-bold text-sage">
                                      {sub.matched ? formatDuration(sub.totalMs) : "—"}
                                    </span>
                                  </div>
                                </div>
                              ))}

                              {pageCount > 1 && (
                                <div className="mt-2 flex items-center justify-between">
                                  <span className="text-[11px] text-stone">
                                    Page {currentPage + 1} of {pageCount} · {item.submissions.length} submissions
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      onClick={() => setPage((n) => n - 1)}
                                      disabled={currentPage === 0}
                                      className="rounded-lg bg-stone/10 px-3 py-1 text-[10px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-40"
                                    >
                                      ← Prev
                                    </button>
                                    <button
                                      onClick={() => setPage((n) => n + 1)}
                                      disabled={currentPage >= pageCount - 1}
                                      className="rounded-lg bg-stone/10 px-3 py-1 text-[10px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-40"
                                    >
                                      Next →
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* ── By Project / By Task ── */}
            {(summaryTab === "project" || summaryTab === "task") && (
              <div className="px-5 py-4">
                {projectSummary.length === 0 && taskSummary.length === 0 ? (
                  <p className="text-[13px] text-bark">No completed tasks yet</p>
                ) : (
                  <>
                    {/* Projects section */}
                    {summaryTab === "project" && projectSummary.length > 0 && (
                      <>
                        {projectSummary.map((p) => (
                          <div
                            key={p.name}
                            className="flex items-center gap-3 border-b border-parchment py-2.5 last:border-b-0"
                          >
                            <div className="flex-1 text-[13px] font-semibold text-espresso">
                              {p.name}
                            </div>
                            <div className="text-[11px] text-bark mr-2">
                              {p.count} {p.count === 1 ? "entry" : "entries"}
                            </div>
                            <div className="w-[70px] text-right font-serif text-sm font-bold text-sage">
                              {formatDuration(p.totalMs)}
                            </div>
                          </div>
                        ))}
                      </>
                    )}

                    {/* Tasks section */}
                    {summaryTab === "task" && taskSummary.length > 0 && (
                      <>
                        {taskSummary.map((t) => (
                          <div
                            key={t.name}
                            className="flex items-center gap-3 border-b border-parchment py-2.5 last:border-b-0"
                          >
                            <div className="flex-1 text-[13px] font-semibold text-espresso truncate">
                              {t.name}
                            </div>
                            <div className="text-[11px] text-bark mr-2 shrink-0">
                              {t.count}x
                            </div>
                            <div className="w-[70px] text-right font-serif text-sm font-bold text-terracotta shrink-0">
                              {formatDuration(t.totalMs)}
                            </div>
                          </div>
                        ))}
                      </>
                    )}

                    {/* Grand Total — totals the tab you're actually looking at */}
                    <div className="flex items-center gap-3 border-t-2 border-espresso pt-3 mt-3">
                      <div className="flex-1 text-[13px] font-bold text-espresso">
                        Grand Total
                      </div>
                      <div className="text-[11px] font-semibold text-bark mr-2">
                        {summaryTab === "project"
                          ? `${projectSummary.reduce((sum, p) => sum + p.count, 0)} entries`
                          : `${taskSummary.reduce((sum, t) => sum + t.count, 0)} tasks`}
                      </div>
                      <div className="w-[70px] text-right font-serif text-base font-bold text-espresso">
                        {formatDuration(
                          summaryTab === "project"
                            ? projectSummary.reduce((sum, p) => sum + p.totalMs, 0)
                            : taskSummary.reduce((sum, t) => sum + t.totalMs, 0)
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* ── Team Breakdown ── */}
            {summaryTab === "team" && (
              vaBreakdown.length === 0 ? (
                <p className="px-5 py-4 text-[13px] text-bark">No team activity in this period</p>
              ) : (
                <div className="divide-y divide-parchment">
                {vaBreakdown.map((va, i) => {
                  const name = va.profile?.full_name || va.profile?.username || "Unknown";
                  const initials = getInitials(name);
                  const avatarColor = getAvatarColor(name);
                  const topProjects = Object.entries(va.projects)
                    .sort(([, a], [, b]) => b - a)
                    .slice(0, 3);
                  const topTasks = Object.entries(va.tasks)
                    .sort(([, a], [, b]) => b - a)
                    .slice(0, 3);
                  return (
                    <div key={va.profile?.id || i} className="px-5 py-4">
                      <div className="flex items-center gap-3 mb-3">
                        <div
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
                          style={{ backgroundColor: avatarColor }}
                        >
                          {initials}
                        </div>
                        <div className="flex-1">
                          <div className="text-[13px] font-bold text-espresso">{name}</div>
                          {va.profile?.position && (
                            <div className="text-[11px] text-bark">{normalizePosition(va.profile.position)}</div>
                          )}
                        </div>
                        <div className="text-right">
                          <div className="font-serif text-base font-bold text-sage">{formatDuration(va.totalMs)}</div>
                          <div className="text-[10px] text-bark">{Object.values(va.tasks).length} task{Object.values(va.tasks).length !== 1 ? "s" : ""}</div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-4 pl-11">
                        {/* Top Projects */}
                        <div>
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-bark mb-1.5">Top Projects</div>
                          {topProjects.map(([proj, ms]) => (
                            <div key={proj} className="flex items-center gap-2 py-0.5">
                              <span className="flex-1 text-[12px] text-espresso truncate">{proj}</span>
                              <span className="text-[11px] font-semibold text-walnut shrink-0">{formatDuration(ms)}</span>
                            </div>
                          ))}
                        </div>
                        {/* Top Tasks */}
                        <div>
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-bark mb-1.5">Top Tasks</div>
                          {topTasks.map(([task, ms]) => (
                            <div key={task} className="flex items-center gap-2 py-0.5">
                              <span className="flex-1 text-[12px] text-espresso truncate">{task}</span>
                              <span className="text-[11px] font-semibold text-terracotta shrink-0">{formatDuration(ms)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
                </div>
              )
            )}
          </div>

          {/* Screenshot Count */}
          <div className="mb-6 rounded-xl border border-sand bg-white px-5 py-4">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-bark mb-3">Screenshots</div>
            {filteredScreenshotTotal === 0 ? (
              <span className="text-[13px] text-bark">No screenshots in this period</span>
            ) : (
              <div className="flex flex-wrap gap-6">
                <div>
                  <div className="font-serif text-xl font-bold text-espresso">{filteredScreenshotTotal}</div>
                  <div className="text-[10px] text-bark mt-0.5">Total Captured</div>
                </div>
                {/* Per-VA breakdown if multiple VAs */}
                {selectedVA === "all" && (() => {
                  const entries = profiles
                    .map((p) => ({ name: p.full_name || p.username || "Unknown", count: screenshotCounts.byUser[p.id] || 0 }))
                    .filter((e) => e.count > 0)
                    .sort((a, b) => b.count - a.count);
                  if (entries.length <= 1) return null;
                  return entries.map((e) => (
                    <div key={e.name}>
                      <div className="font-serif text-xl font-bold text-walnut">{e.count}</div>
                      <div className="text-[10px] text-bark mt-0.5">{e.name}</div>
                    </div>
                  ));
                })()}
              </div>
            )}
          </div>

          {/* On-Time / Planning Time — folded into Report rather than a
              separate top-level tab; Toni's call (2026-09-30), it read as
              out of place sitting alongside Report/Progress/Time Log/Team. */}
          <div>
            <div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-bark">On-Time</div>
            <div className="space-y-4">
              <div className="flex flex-wrap gap-4">
                <BigStat
                  value={
                    onTimeByVa.totals.judged > 0
                      ? `${((onTimeByVa.totals.onTime / onTimeByVa.totals.judged) * 100).toFixed(0)}%`
                      : "—"
                  }
                  label="On time, overall"
                  color={
                    onTimeByVa.totals.judged === 0
                      ? "default"
                      : onTimeByVa.totals.onTime / onTimeByVa.totals.judged >= 0.9
                        ? "green"
                        : onTimeByVa.totals.onTime / onTimeByVa.totals.judged >= 0.7
                          ? "gold"
                          : "terra"
                  }
                />
                <BigStat value={onTimeByVa.totals.onTime} label="Submitted on time" color="green" />
                <BigStat value={onTimeByVa.totals.late} label="Submitted late" color="terra" />
                <BigStat
                  value={onTimeByVa.totals.noDeadline}
                  label="No due date to judge"
                  color="walnut"
                />
              </div>

              <div className="rounded-xl border border-sand bg-white">
                <div className="border-b border-parchment px-5 py-3">
                  <h3 className="text-[13px] font-bold text-espresso">On-Time, by VA</h3>
                  <p className="mt-0.5 text-[11px] text-bark">
                    Submitted vs. the internal due date — or the most recent revision deadline, when one
                    was issued. A task with no due date isn&apos;t counted either way.
                  </p>
                </div>
                {onTimeByVa.rows.length === 0 ? (
                  <div className="px-5 py-10 text-center">
                    <p className="text-[13px] text-bark">No submissions with a due date in this period.</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-[13px]">
                      <thead>
                        <tr className="border-b border-parchment text-left text-[10px] font-semibold uppercase tracking-wider text-bark">
                          <th className="px-5 py-2">VA</th>
                          <th className="px-3 py-2 text-right">On time</th>
                          <th className="px-3 py-2 text-right">Late</th>
                          <th className="px-3 py-2 text-right">Judged</th>
                          <th className="px-3 py-2 text-right">On-time %</th>
                          <th className="px-3 py-2 text-right">No due date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {onTimeByVa.rows.map((r) => (
                          <tr key={r.userId} className="border-b border-parchment last:border-0">
                            <td className="px-5 py-2.5 font-semibold text-espresso">{r.name}</td>
                            <td className="px-3 py-2.5 text-right text-sage">{r.onTime}</td>
                            <td className="px-3 py-2.5 text-right text-terracotta">{r.late}</td>
                            <td className="px-3 py-2.5 text-right text-bark">{r.judged}</td>
                            <td className="px-3 py-2.5 text-right font-semibold">
                              {r.onTimePct !== null ? (
                                <span
                                  className={
                                    r.onTimePct >= 90
                                      ? "text-sage"
                                      : r.onTimePct >= 70
                                        ? "text-amber"
                                        : "text-terracotta"
                                  }
                                >
                                  {r.onTimePct.toFixed(0)}%
                                </span>
                              ) : (
                                <span className="text-stone">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right text-stone">{r.noDeadline}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-sand bg-white">
                <div className="border-b border-parchment px-5 py-3">
                  <h3 className="text-[13px] font-bold text-espresso">Planning Time, by VA</h3>
                  <p className="mt-0.5 text-[11px] text-bark">
                    Time logged as Planning, against a 5% ceiling of the weekly shift — a VA with no
                    schedule set, and no Planning time logged, isn&apos;t shown. Doesn&apos;t yet include
                    whether the plan itself was submitted on time.
                  </p>
                </div>
                {planningTimeByVa.length === 0 ? (
                  <div className="px-5 py-10 text-center">
                    <p className="text-[13px] text-bark">No planning time or schedule data for this period.</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-[13px]">
                      <thead>
                        <tr className="border-b border-parchment text-left text-[10px] font-semibold uppercase tracking-wider text-bark">
                          <th className="px-5 py-2">VA</th>
                          <th className="px-3 py-2 text-right">Planning time</th>
                          <th className="px-3 py-2 text-right">Scheduled hours</th>
                          <th className="px-3 py-2 text-right">% of schedule</th>
                        </tr>
                      </thead>
                      <tbody>
                        {planningTimeByVa.map((r) => (
                          <tr key={r.userId} className="border-b border-parchment last:border-0">
                            <td className="px-5 py-2.5 font-semibold text-espresso">{r.name}</td>
                            <td className="px-3 py-2.5 text-right text-bark">{formatDuration(r.planningMs)}</td>
                            <td className="px-3 py-2.5 text-right text-bark">
                              {r.scheduledMs != null ? formatDuration(r.scheduledMs) : (
                                <span className="text-stone">No schedule</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right font-semibold">
                              {r.pct !== null ? (
                                <span
                                  className={
                                    r.pct > 10 ? "text-terracotta" : r.pct > 5 ? "text-amber" : "text-sage"
                                  }
                                >
                                  {r.pct.toFixed(1)}%
                                </span>
                              ) : (
                                <span className="text-stone">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Handling Time — estimate vs actual on the tasks submitted in this
              period (Toni's scoring draft: more than 10% over with no variance
              reason recorded spends −2; a reason means no spend). Data only:
              no points, the draft runs a no-consequence period first. */}
          <div className="mt-6">
            <div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-bark">Handling Time</div>
            <div className="space-y-4">
              <div className="flex flex-wrap gap-4">
                <BigStat value={handlingByVa.totals.within} label="Within estimate" color="green" />
                <BigStat value={handlingByVa.totals.overReason} label="Over 10%, with a reason" color="gold" />
                <BigStat value={handlingByVa.totals.overNoReason} label="Over 10%, no reason" color="terra" />
                <BigStat value={handlingByVa.totals.noEstimate} label="No estimate to judge" color="walnut" />
              </div>

              <div className="rounded-xl border border-sand bg-white">
                <div className="border-b border-parchment px-5 py-3">
                  <h3 className="text-[13px] font-bold text-espresso">Handling Time, by VA</h3>
                  <p className="mt-0.5 text-[11px] text-bark">
                    Tracked time vs. the task&apos;s estimate, for tasks submitted in this period — each task
                    counted once, all its time included. Over means more than 10% over. Output-based tasks
                    aren&apos;t timed, so they&apos;re left out.
                  </p>
                </div>
                {handlingByVa.rows.length === 0 ? (
                  <div className="px-5 py-10 text-center">
                    <p className="text-[13px] text-bark">No submitted tasks to judge in this period.</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-[13px]">
                      <thead>
                        <tr className="border-b border-parchment text-left text-[10px] font-semibold uppercase tracking-wider text-bark">
                          <th className="px-5 py-2">VA</th>
                          <th className="px-3 py-2 text-right">Within</th>
                          <th className="px-3 py-2 text-right">Over, with reason</th>
                          <th className="px-3 py-2 text-right">Over, no reason</th>
                          <th className="px-3 py-2 text-right">No estimate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {handlingByVa.rows.map((r) => (
                          <tr key={r.userId} className="border-b border-parchment last:border-0">
                            <td className="px-5 py-2.5 font-semibold text-espresso">{r.name}</td>
                            <td className="px-3 py-2.5 text-right text-sage">{r.within}</td>
                            <td className="px-3 py-2.5 text-right text-amber">{r.overReason}</td>
                            <td className="px-3 py-2.5 text-right text-terracotta">{r.overNoReason}</td>
                            <td className="px-3 py-2.5 text-right text-stone">{r.noEstimate}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {handlingByVa.overTasks.length > 0 && (
                <div className="rounded-xl border border-sand bg-white">
                  <div className="border-b border-parchment px-5 py-3">
                    <h3 className="text-[13px] font-bold text-espresso">Tasks that ran over</h3>
                    <p className="mt-0.5 text-[11px] text-bark">More than 10% over the estimate, with the VA&apos;s reason.</p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-[13px]">
                      <thead>
                        <tr className="border-b border-parchment text-left text-[10px] font-semibold uppercase tracking-wider text-bark">
                          <th className="px-5 py-2">Task</th>
                          <th className="px-3 py-2">VA</th>
                          <th className="px-3 py-2 text-right">Estimated</th>
                          <th className="px-3 py-2 text-right">Tracked</th>
                          <th className="px-3 py-2 text-right">Over</th>
                          <th className="px-3 py-2">Reason</th>
                        </tr>
                      </thead>
                      <tbody>
                        {handlingByVa.overTasks.map((t) => (
                          <tr key={`${t.userId}:${t.taskId}`} className="border-b border-parchment last:border-0 align-top">
                            <td className="px-5 py-2.5 font-semibold text-espresso">{t.taskName}</td>
                            <td className="px-3 py-2.5 text-bark whitespace-nowrap">{t.vaName}</td>
                            <td className="px-3 py-2.5 text-right text-bark whitespace-nowrap">{formatDurationMs(t.estimateMs)}</td>
                            <td className="px-3 py-2.5 text-right text-bark whitespace-nowrap">{formatDurationMs(t.actualMs)}</td>
                            <td className="px-3 py-2.5 text-right font-semibold text-amber whitespace-nowrap">{formatShare(t.share)}</td>
                            <td className="px-3 py-2.5 text-[12px]">
                              {t.reason ? (
                                <span className="text-espresso whitespace-pre-wrap break-words">{t.reason}</span>
                              ) : (
                                <span className="text-terracotta">No reason given</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/* ── Big Stat Card ────────────────────────────────────────── */

function BigStat({
  value,
  label,
  color,
}: {
  value: string | number;
  label: string;
  color: "green" | "terra" | "gold" | "blue" | "rose" | "walnut" | "default";
}) {
  const colorClass = {
    green: "text-sage",
    terra: "text-terracotta",
    gold: "text-amber",
    blue: "text-slate-blue",
    rose: "text-clay-rose",
    walnut: "text-walnut",
    default: "text-espresso",
  }[color];

  return (
    <div className="rounded-xl border border-sand bg-white px-5 py-[22px]">
      <div className={`font-serif text-[32px] font-bold ${colorClass}`}>
        {value}
      </div>
      <div className="mt-1 text-xs font-semibold text-bark">{label}</div>
    </div>
  );
}

/* ── VA Progress Bar (Progress Report tab) ───────────────────
 * Fetches planned_tasks + assigned_task_assignees completion for the
 * selected report period and renders the shared Ahead/On Track/Behind bar. */

function VAProgressBar({
  vaId,
  startISO,
  endISO,
  orgTimezone,
}: {
  vaId: string;
  startISO: string;
  endISO: string;
  orgTimezone: string;
}) {
  const supabase = createClient();
  const [pct, setPct] = useState<number | null>(null);
  const [label, setLabel] = useState<"Ahead" | "On Track" | "Behind" | null>(null);
  const [loading, setLoading] = useState(true);
  const workPlace = useWorkPlace();

  useEffect(() => {
    if (!workPlace.ready) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      const startDate = new Date(startISO).toLocaleDateString("en-CA", { timeZone: orgTimezone });
      const endDate = new Date(endISO).toLocaleDateString("en-CA", { timeZone: orgTimezone });

      const [plannedRes, assigneesRes] = await Promise.all([
        // Only the current place's plans and tasks ("Working for").
        filterToPlace(supabase.from("planned_tasks").select("completed,plan_date"), workPlace.place)
          .eq("user_id", vaId)
          .gte("plan_date", startDate)
          .lte("plan_date", endDate),
        filterToPlace(
          supabase.from("assigned_task_assignees").select("status,assigned_at,assigned_tasks!inner(organization_id)"),
          workPlace.place,
          "assigned_tasks.organization_id"
        )
          .eq("va_id", vaId)
          .gte("assigned_at", startISO)
          .lte("assigned_at", endISO),
      ]);

      if (cancelled) return;

      const planned = plannedRes.data ?? [];
      const assignees = assigneesRes.data ?? [];
      const completedPlanned = planned.filter((p) => p.completed).length;
      const completedAssigned = assignees.filter((a) => a.status === "completed" || a.status === "approved").length;
      const totalDue = planned.length + assignees.length;
      const progressPct = totalDue > 0 ? ((completedPlanned + completedAssigned) / totalDue) * 100 : null;

      setPct(progressPct);
      setLabel(progressPct !== null ? (progressPct >= 90 ? "Ahead" : progressPct >= 70 ? "On Track" : "Behind") : null);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [vaId, startISO, endISO, orgTimezone, supabase, workPlace]);

  if (loading) return <div className="h-5 animate-pulse rounded-full bg-parchment" />;

  const color = label === "Ahead" ? "sage" : label === "On Track" ? "amber" : "terracotta";
  return <ProgressBar pct={pct} label={label} color={color} />;
}
