"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { isOnBreak, isOnPersonal } from "@/lib/breakState";
import type { Profile, Session, TimeLog, TaskScreenshot, UserRole } from "@/types/database";
import { isPayrollEligible, sumPayrollMs } from "@/lib/payrollHours";
import { formatPayMoney, formatPayTotalUsd, formatPayWithUsd, normalizePayCurrency, parsePhpPerUsd, rateTypeLabel } from "@/lib/payroll";
import { computeTransitionMs } from "@/lib/transitionTime";
import { isBreakLike } from "@/lib/awayCategories";
import AddRateModal from "@/components/AddRateModal";
import {
  formatDuration,
  getInitials,
  getAvatarColor,
  getTodayBoundsInTimezone,
  getWeekBoundsInTimezone,
  getMonthBoundsInTimezone,
  formatDateLocalTZ,
} from "@/lib/utils";
import { hasFinancialAccess } from "@/lib/financialAccess";
import RevisionBadge from "@/components/RevisionBadge";
import { useRevisionByLogId } from "@/hooks/useRevisionByLogId";
import { shownInFilters } from "@/lib/filterVisibility";
import { withPayRates } from "@/lib/profilePayRate";
import { fetchClientOnlyVas } from "@/lib/clientOnlyVas";
import { useWorkPlace } from "@/hooks/useWorkPlace";
import { filterToPlace, peopleInPlace, sessionForPlace } from "@/lib/workPlace";
import { useToast } from "@/contexts/ToastProvider";

/* ── Types ────────────────────────────────────────────────── */

type DateRangePreset = "today" | "day" | "week" | "month" | "custom";

/**
 * One submission, dated by the day its work started rather than the day it
 * was handed in — see /api/team-submissions for why those differ.
 */
type SubmissionStat = {
  id: number;
  taskId: number;
  taskName: string | null;
  taskDetail: string | null;
  account: string | null;
  autoApproved: boolean;
  round: number;
  submittedAt: string;
  workStartDate: string;
  durationMs: number;
  timeSource: "logged" | "scheduled" | "none" | "counted";
};

/** Counts and hours for a set of submissions, split by who reviews them. */
type SubmissionSummary = {
  count: number;
  ms: number;
  autoCount: number;
  autoMs: number;
  reviewCount: number;
  reviewMs: number;
};

/**
 * Zero here almost always means output-based work, which is paid per
 * deliverable and never clocked — "0m" would read as "worked no time on it"
 * rather than "this kind of work carries no time".
 */
function formatSubmissionTime(ms: number): string {
  return ms > 0 ? formatDuration(ms) : "—";
}

function summarizeSubmissions(list: SubmissionStat[]): SubmissionSummary {
  return list.reduce<SubmissionSummary>(
    (acc, s) => {
      acc.count += 1;
      acc.ms += s.durationMs;
      if (s.autoApproved) {
        acc.autoCount += 1;
        acc.autoMs += s.durationMs;
      } else {
        acc.reviewCount += 1;
        acc.reviewMs += s.durationMs;
      }
      return acc;
    },
    { count: 0, ms: 0, autoCount: 0, autoMs: 0, reviewCount: 0, reviewMs: 0 }
  );
}

type TeamMember = {
  profile: Profile;
  session: Session | null;
  todayHoursMs: number;
  todayBillableMs: number;
  todayTaskCount: number;
  todayScreenshots: number;
  currentTaskName: string | null;
  currentTaskMeta: string | null;
  status: "working" | "personal" | "on-break" | "away";
  activeCategory: string | null;
  // Time allocation breakdown (ms)
  personalMs: number;
  sortingMs: number;
  taskMs: number;
  breakMs: number;
  wizardMs: number;
  collaborationMs: number;
  meetingMs: number;
  messageMs: number;
  // Period's logs for expandable task list
  todayLogs: TimeLog[];
  // Approved absences (day off / time off / schedule change) overlapping the selected range.
  // start_time/end_time set = a partial "short day"; null = full day.
  absences: { type: string; start_date: string | null; end_date: string | null; start_time: string | null; end_time: string | null; subject: string }[];
  // Every unpaid output-based (per-task) item for this VA, any age — invisible
  // to todayLogs entirely, since it's tracked in assigned_task_assignees/
  // fixed_pay_tasks, not time_logs. Not date-filtered at fetch time: a still-
  // unpaid item from three weeks ago is exactly what this exists to surface,
  // not something to hide behind the period picker. The panel below splits it
  // into "this period" vs. "carried over from before" using updated_at.
  outputItems: OutputItem[];
};

type OutputItem = {
  id: number;
  taskName: string;
  account: string | null;
  rate: number | null;
  status: string;
  updatedAt: string;
};

/* ── Helpers ──────────────────────────────────────────────── */

function formatOffTime(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const p = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m > 0 ? `${h12}:${String(m).padStart(2, "0")}${p}` : `${h12}${p}`;
}

function computePayable(hoursMs: number, rate: number, rateType: string): number {
  const hours = hoursMs / 3600000;
  if (rateType === "hourly") return hours * rate;
  if (rateType === "daily") return (hours / 8) * rate; // assume 8h workday
  return 0; // monthly doesn't compute from daily hours
}

// Matches AssignedTasksWidget's status badge palette exactly, so a status
// reads the same color everywhere it appears in the app.
const OUTPUT_STATUS_BADGE: Record<string, string> = {
  pending: "bg-stone/10 text-stone border-stone/20",
  on_queue: "bg-stone/10 text-stone border-stone/20",
  in_progress: "bg-amber-50 text-amber-500 border-amber-200",
  submitted: "bg-sky-50 text-sky-600 border-sky-200",
  reviewing: "bg-violet-50 text-violet-600 border-violet-200",
  revision_needed: "bg-amber-50 text-amber-600 border-amber-200",
  approved: "bg-emerald-50 text-emerald-600 border-emerald-200",
  completed: "bg-sage-soft text-sage border-sage/20",
  paid: "bg-purple-50 text-purple-600 border-purple-200",
};
const OUTPUT_STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  on_queue: "On Queue",
  in_progress: "In Progress",
  submitted: "Submitted",
  reviewing: "Reviewing",
  revision_needed: "Revision Needed",
  approved: "Approved",
  completed: "Completed",
  paid: "Paid",
};

function formatCurrency(amount: number, currency?: string | null): string {
  return formatPayMoney(amount, currency);
}

/** One row in the Output-Based Items list — shared between the current-period
 *  and carried-over groups so the two never drift in how a row looks. */
function OutputItemRow({ item, isAdmin, timezone, currency }: { item: OutputItem; isAdmin: boolean; timezone?: string; currency?: string | null }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg bg-parchment/40 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-semibold text-espresso truncate">{item.taskName}</div>
        {item.account && <div className="text-[10px] text-stone/80 truncate">{item.account}</div>}
      </div>
      <span className="shrink-0 text-[10px] text-stone/80 w-16 text-right">
        {formatDateShort(new Date(item.updatedAt), timezone)}
      </span>
      <span
        className={`shrink-0 text-[10px] font-semibold px-2 py-[2px] rounded-full border ${
          OUTPUT_STATUS_BADGE[item.status] ?? "bg-stone/10 text-stone border-stone/20"
        }`}
      >
        {OUTPUT_STATUS_LABEL[item.status] ?? item.status}
      </span>
      {isAdmin && item.rate != null && (
        <span className="shrink-0 text-[12px] font-bold text-espresso w-14 text-right">{formatCurrency(item.rate, currency)}</span>
      )}
    </div>
  );
}

function formatDateShort(d: Date, timezone?: string): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timezone ? { timeZone: timezone } : {}) });
}

function formatAbsenceRange(startDate: string | null, endDate: string | null): string {
  if (!startDate) return "";
  const fmt = (s: string) => new Date(s + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (!endDate || endDate === startDate) return fmt(startDate);
  return `${fmt(startDate)} – ${fmt(endDate)}`;
}

function formatDateInput(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/* ── Page Component ───────────────────────────────────────── */

export default function TeamPage() {
  const { showToast } = useToast();
  const router = useRouter();
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [role, setRole] = useState<UserRole | null>(null);
  const [department, setDepartment] = useState<string | null>(null);
  const [orgTimezone, setOrgTimezone] = useState<string>("UTC");
  // Peso rate set on the Financial tab — shows peso pay with its dollar value.
  const [phpPerUsd, setPhpPerUsd] = useState<number | null>(null);

  // Date range state
  const [datePreset, setDatePreset] = useState<DateRangePreset>("today");
  const [customStart, setCustomStart] = useState<string>(formatDateInput(new Date()));
  const [customEnd, setCustomEnd] = useState<string>(formatDateInput(new Date()));
  // Single day for the "Pick a Day" preset (YYYY-MM-DD)
  const [singleDay, setSingleDay] = useState<string>(formatDateInput(new Date()));
  const [showPayPeriodDropdown, setShowPayPeriodDropdown] = useState(false);
  const payPeriodRef = useRef<HTMLDivElement>(null);

  // Member selection state
  const [selectedMembers, setSelectedMembers] = useState<Set<string>>(new Set());

  // Status filter
  const [statusFilter, setStatusFilter] = useState<"all" | "working" | "on-break" | "away">("all");

  // Member name filter
  const [memberFilter, setMemberFilter] = useState<string>("all");

  // Show only VAs with an approved absence (time off / short day) in the period
  const [absentOnly, setAbsentOnly] = useState(false);

  // Mood data: { [userId]: { [session_date_YYYY-MM-DD]: mood } }
  const [moodData, setMoodData] = useState<Record<string, Record<string, string>>>({});

  // Submissions for the period, dated by the day their work started rather
  // than the day they were handed in — see /api/team-submissions.
  const [submissionsByUser, setSubmissionsByUser] = useState<Record<string, SubmissionStat[]>>({});

  // Check role on mount and redirect VAs
  useEffect(() => {
    async function checkRole() {
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      const { data: profile } = await supabase
        .from("profiles")
        .select("role, department")
        .eq("id", user.id)
        .single();
      const userRole = (profile?.role as UserRole) || "va";
      setRole(userRole);
      setDepartment(profile?.department ?? null);
      const isITStaff = profile?.department?.trim().toUpperCase() === "IT";
      if (userRole === "va" && !isITStaff) {
        router.replace("/dashboard");
      }
    }
    checkRole();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!showPayPeriodDropdown) return;
    const handler = (e: MouseEvent) => {
      if (payPeriodRef.current && !payPeriodRef.current.contains(e.target as Node)) {
        setShowPayPeriodDropdown(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showPayPeriodDropdown]);

  // Compute date range boundaries
  const { rangeStart, rangeEnd, periodLabel } = useMemo(() => {
    const tz = orgTimezone || "UTC";
    if (datePreset === "today") {
      const { start, end } = getTodayBoundsInTimezone(tz);
      return { rangeStart: new Date(start), rangeEnd: new Date(end), periodLabel: "Today" };
    }
    if (datePreset === "week") {
      const { start, end } = getWeekBoundsInTimezone(tz);
      const s = new Date(start);
      const e = new Date(end);
      const label = `${formatDateShort(s, tz)} \u2013 ${formatDateShort(e, tz)}`;
      return { rangeStart: s, rangeEnd: e, periodLabel: label };
    }
    if (datePreset === "month") {
      const { start, end } = getMonthBoundsInTimezone(tz);
      const s = new Date(start);
      const label = s.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });
      return { rangeStart: s, rangeEnd: new Date(end), periodLabel: label };
    }
    if (datePreset === "day") {
      // Same day-boundary handling as the custom range, for a single date.
      const s = new Date(singleDay + "T00:00:00");
      const e = new Date(singleDay + "T23:59:59.999");
      const label = new Date(singleDay + "T12:00:00").toLocaleDateString("en-US", {
        weekday: "short", month: "short", day: "numeric", year: "numeric",
      });
      return { rangeStart: s, rangeEnd: e, periodLabel: label };
    }
    // custom
    const s = new Date(customStart + "T00:00:00");
    const e = new Date(customEnd + "T23:59:59.999");
    const label = `${formatDateShort(s, tz)} \u2013 ${formatDateShort(e, tz)}`;
    return { rangeStart: s, rangeEnd: e, periodLabel: label };
  }, [datePreset, customStart, customEnd, singleDay, orgTimezone]);

  const isToday = datePreset === "today";
  // Only the place they're working in now ("Working for"): the agency's team,
  // or just that client team's members and work.
  const workPlace = useWorkPlace();

  const fetchTeamData = useCallback(async () => {
    if (!workPlace.ready) return;
    const { place, peopleIds } = workPlace;
    const onClientTeam = Boolean(place && !place.agency);
    const supabase = createClient();

    const startISO = rangeStart.toISOString();
    const endISO = rangeEnd.toISOString();

    const tz = orgTimezone || "UTC";
    const moodStart = formatDateLocalTZ(rangeStart, tz);
    const moodEnd = formatDateLocalTZ(rangeEnd, tz);

    const [profilesRes, sessionsRes, logsRes, screenshotsRes, moodRes, orgRes, requestsRes, fixedPayTasksRes, assignedTaskStatusRes] =
      await Promise.all([
        supabase.from("profiles").select("*"),
        supabase.from("sessions").select("*"),
        filterToPlace(supabase.from("time_logs").select("*"), place)
          .gte("session_date", moodStart)
          .lte("session_date", moodEnd)
          .is("deleted_at", null),
        supabase
          .from("task_screenshots")
          .select("*")
          .gte("created_at", startISO)
          .lte("created_at", endISO),
        supabase
          .from("mood_logs")
          .select("user_id, session_date, mood")
          .gte("session_date", moodStart)
          .lte("session_date", moodEnd),
        supabase.from("organization_settings").select("timezone, php_per_usd").limit(1).single(),
        supabase
          .from("va_requests")
          .select("user_id, type, subject, start_date, end_date, start_time, end_time, status")
          .eq("status", "approved")
          .in("type", ["time_off", "schedule_change"]),
        // Output-based work — entirely separate from time_logs, so a Per Task
        // VA's submitted/approved/completed items were invisible here before.
        // Not scoped to the selected range: an unpaid item from before this
        // period is exactly what the carry-over toggle below needs to find.
        // Flat query on fixed_pay_tasks directly, the same shape the Paystub
        // send route already uses successfully — an earlier version went
        // through a two-level nested embed (assigned_task_assignees ->
        // assigned_tasks -> fixed_pay_tasks) and silently dropped most
        // Submitted/Approved rows for reasons that didn't trace back to RLS,
        // column typing, or the date-range grouping below; this sidesteps
        // the embed entirely rather than leave that unexplained.
        supabase
          .from("fixed_pay_tasks")
          .select("id, task_name, account, rate, status, updated_at, claimed_by, paid_manually, paid_period_label")
          .not("status", "in", '("cancelled","paid")')
          .not("claimed_by", "is", null),
        // fixed_pay_tasks.status lags behind for some transitions (see
        // fixedPayTaskSync.ts — "reviewing"/"approved" are deliberately never
        // written back). assigned_tasks.status is the live value once a
        // mirror row exists; GET /api/fixed-pay-tasks overlays it the same
        // way for the exact same reason.
        supabase.from("assigned_tasks").select("fixed_pay_task_id, status").not("fixed_pay_task_id", "is", null),
      ]);

    if (orgRes.data?.timezone) {
      setOrgTimezone(orgRes.data.timezone);
    }
    setPhpPerUsd(parsePhpPerUsd(orgRes.data?.php_per_usd));

    // Pay amounts come from the private pay table (finance sees everyone's,
    // anyone else only their own), never from profiles.
    const allProfiles = await withPayRates(supabase, (profilesRes.data ?? []) as Profile[]);
    // A client isn't a team member — without this, every client who signs up
    // would show up mixed into the internal staff roster.
    // Nor is a client-only VA (joined through a client's invite; works for that team).
    // On a client team it's that team's members instead (client-only VAs included).
    const { ids: clientOnlyIds } = onClientTeam ? { ids: new Set<string>() } : await fetchClientOnlyVas();
    const profiles = peopleInPlace(allProfiles, place, peopleIds).filter(
      (p) => p.is_active !== false && p.role !== "client" && !clientOnlyIds.has(p.id)
    );
    // Someone working for another place right now isn't working here.
    const sessions = ((sessionsRes.data ?? []) as Session[]).map((s) => sessionForPlace(s, place));
    const logs = (logsRes.data ?? []) as TimeLog[];
    // On a client team, only screenshots taken on that team's logs.
    const placeLogIds = new Set(logs.map((l) => l.id));
    const screenshots = ((screenshotsRes.data ?? []) as TaskScreenshot[]).filter(
      (s) => !onClientTeam || (s.log_id != null && placeLogIds.has(s.log_id))
    );

    // Build mood lookup: { userId: { "YYYY-MM-DD": mood } }
    const moodLookup: Record<string, Record<string, string>> = {};
    if (moodRes.data) {
      (moodRes.data as { user_id: string; session_date: string; mood: string }[]).forEach((row) => {
        if (!moodLookup[row.user_id]) moodLookup[row.user_id] = {};
        moodLookup[row.user_id][row.session_date] = row.mood;
      });
    }
    setMoodData(moodLookup);

    // Submissions come from the Submissions hub's own data, through an API
    // route: task_submissions is service-role territory, and the round /
    // work-start maths belongs in one place rather than in every reader.
    try {
      const subRes = await fetch(
        `/api/team-submissions?from=${moodStart}&to=${moodEnd}`,
        { cache: "no-store" }
      );
      if (subRes.ok) {
        const subJson = await subRes.json();
        setSubmissionsByUser(subJson.byUser ?? {});
      }
    } catch {
      // A failed submissions fetch must not blank the whole team report.
      setSubmissionsByUser({});
    }

    // Build approved-absence lookup: only requests overlapping the selected date range
    type ApprovedRequest = { user_id: string; type: string; subject: string; start_date: string | null; end_date: string | null; start_time: string | null; end_time: string | null };
    const approvedRequests = (requestsRes.data ?? []) as ApprovedRequest[];
    const absenceLookup: Record<string, TeamMember["absences"]> = {};
    approvedRequests.forEach((r) => {
      if (!r.start_date) return;
      const reqStart = r.start_date;
      const reqEnd = r.end_date || r.start_date;
      // overlap check against the selected range (YYYY-MM-DD strings compare lexically)
      if (reqStart > moodEnd || reqEnd < moodStart) return;
      if (!absenceLookup[r.user_id]) absenceLookup[r.user_id] = [];
      absenceLookup[r.user_id].push({ type: r.type, start_date: r.start_date, end_date: r.end_date, start_time: r.start_time ?? null, end_time: r.end_time ?? null, subject: r.subject });
    });

    // Output-based items, keyed by VA (claimed_by is the VA id directly on
    // fixed_pay_tasks — no assignee join needed at all).
    type FixedPayTaskRow = {
      id: number;
      task_name: string;
      account: string | null;
      rate: number;
      status: string;
      updated_at: string;
      claimed_by: string;
      paid_manually: boolean | null;
    };
    // Output Based work is the agency's.
    const fixedPayTaskRows = (onClientTeam ? [] : fixedPayTasksRes.data ?? []) as FixedPayTaskRow[];

    // Live-status overlay: fixed_pay_tasks.status is never rewritten for the
    // "reviewing"/"approved" transitions (see fixedPayTaskSync.ts), so a task
    // sitting at either of those on the real submission flow would otherwise
    // still read as whatever it was before, e.g. "submitted".
    const liveStatusByFixedPayTaskId = new Map<number, string>(
      ((assignedTaskStatusRes.data ?? []) as { fixed_pay_task_id: number; status: string }[]).map((r) => [
        r.fixed_pay_task_id,
        r.status,
      ])
    );

    const outputItemLookup: Record<string, OutputItem[]> = {};
    fixedPayTaskRows.forEach((row) => {
      // Already settled — this overview is "what's still owed," not a payment
      // history. The main gate is status != paid (in the query above); this
      // catches the other way an item stops being owed, someone paying it by
      // hand outside payroll entirely.
      if (row.paid_manually) return;
      const effectiveStatus = liveStatusByFixedPayTaskId.get(row.id) ?? row.status;
      // The live status can reveal a settle that the stale column above
      // didn't — re-check now that the real status is known.
      if (effectiveStatus === "cancelled" || effectiveStatus === "paid") return;
      if (!outputItemLookup[row.claimed_by]) outputItemLookup[row.claimed_by] = [];
      outputItemLookup[row.claimed_by].push({
        id: row.id,
        taskName: row.task_name,
        account: row.account,
        rate: row.rate,
        status: effectiveStatus,
        updatedAt: row.updated_at,
      });
    });

    const teamMembers: TeamMember[] = profiles.map((profile) => {
      const session =
        sessions.find((s) => s.user_id === profile.id) ?? null;

      const userLogs = logs.filter((l) => l.user_id === profile.id);
      const nonBreakLogs = userLogs.filter((l) => !isBreakLike(l.category) && l.category !== "Clock Out");
      // Total = every logged minute, no exclusions — matches the Time Log page's definition.
      const todayHoursMs = userLogs.reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      // What the VA actually gets paid for — mirrors lib/paystub.ts, not the
      // `billable` column (that's a client-invoicing flag, a different axis).
      const todayBillableMs = sumPayrollMs(userLogs, profile.position);
      const todayTaskCount = nonBreakLogs.length;
      const todayScreenshots = screenshots.filter(
        (s) => s.user_id === profile.id
      ).length;

      // Time allocation breakdown
      const personalMs = userLogs
        .filter((l) => l.category === "Personal")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const sortingMs = userLogs
        .filter((l) => l.category === "Planning" || l.category === "Sorting" || l.category === "Sorting Tasks")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const breakMs = userLogs
        .filter((l) => l.category === "Break")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const taskMs = userLogs
        .filter((l) => !["Personal", "Planning", "Sorting", "Sorting Tasks", "Break", "Pause", "Collaboration", "Meeting", "Communication", "Message", "Clock Out"].includes(l.category))
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const wizardMs = userLogs.reduce((sum, l) => sum + (l.form_fill_ms || 0), 0);
      const collaborationMs = userLogs
        .filter((l) => l.category === "Collaboration")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const meetingMs = userLogs
        .filter((l) => l.category === "Meeting")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);
      const messageMs = userLogs
        .filter((l) => l.category === "Communication" || l.category === "Message")
        .reduce((sum, l) => sum + (l.duration_ms || 0), 0);

      let status: TeamMember["status"] = "away";
      let currentTaskName: string | null = null;
      let currentTaskMeta: string | null = null;

      // Mark sessions as stale if no update in 5 minutes
      const STALE_THRESHOLD_MS = 5 * 60 * 1000;
      const isSessionStale =
        session?.updated_at &&
        Date.now() - new Date(session.updated_at).getTime() > STALE_THRESHOLD_MS;

      let activeCategory: string | null = null;
      if (isSessionStale) {
        status = "away";
        currentTaskName = null;
        currentTaskMeta = null;
      } else if (session?.clocked_in && session.active_task) {
        const task = session.active_task;
        if (isOnBreak(task)) {
          status = "on-break";
          currentTaskName = "On Break";
          currentTaskMeta = "";
        } else {
          status = isOnPersonal(task) ? "personal" : "working";
          activeCategory = task.category || null;
          currentTaskName = task.task_name || null;
          const parts = [task.account, task.client_name].filter(Boolean);
          currentTaskMeta = parts.join(" \u00b7 ") || null;
        }
      } else if (nonBreakLogs.length > 0) {
        const lastLog = nonBreakLogs[nonBreakLogs.length - 1];
        currentTaskName = lastLog.task_name || null;
        const parts = [lastLog.account, lastLog.client_name].filter(Boolean);
        currentTaskMeta = parts.join(" \u00b7 ") || null;
      }

      return {
        profile,
        session,
        todayHoursMs,
        todayBillableMs,
        todayTaskCount,
        todayScreenshots,
        currentTaskName,
        currentTaskMeta,
        status,
        activeCategory,
        personalMs,
        sortingMs,
        taskMs,
        breakMs,
        wizardMs,
        collaborationMs,
        meetingMs,
        messageMs,
        todayLogs: userLogs,
        absences: absenceLookup[profile.id] || [],
        outputItems: outputItemLookup[profile.id] || [],
      };
    });

    const order = { working: 0, personal: 1, "on-break": 2, away: 3 };
    teamMembers.sort((a, b) => order[a.status] - order[b.status]);

    setMembers(teamMembers);
    setLoading(false);
  }, [rangeStart, rangeEnd, workPlace]);

  useEffect(() => {
    setLoading(true);
    fetchTeamData();

    // Only auto-refresh when viewing today
    if (isToday) {
      const interval = setInterval(fetchTeamData, 30000);

      // Every clocked-in VA writes a sessions heartbeat each minute, so a
      // reload per realtime event meant a full team refetch every few seconds.
      // Fold bursts of events into one reload.
      let pending: ReturnType<typeof setTimeout> | null = null;
      const scheduleFetch = () => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          fetchTeamData();
        }, 5000);
      };

      const supabase = createClient();
      const channel = supabase
        .channel("team-sessions")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "sessions" },
          scheduleFetch
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "profiles" },
          scheduleFetch
        )
        .subscribe();

      return () => {
        clearInterval(interval);
        if (pending) clearTimeout(pending);
        supabase.removeChannel(channel);
      };
    }
  }, [fetchTeamData, isToday]);

  // ─── Force Logout Handler ──────────────────────────────
  const handleForceLogout = useCallback(async (targetUserId: string, fullName: string) => {
    if (!confirm(`Force logout ${fullName}? This will close their active task and clock them out.`)) return;

    const supabase = createClient();
    const now = new Date().toISOString();
    const nowMs = Date.now();

    // Find open time logs for this user so we can calculate real durations
    const { data: openLogs } = await supabase
      .from("time_logs")
      .select("id, start_time")
      .eq("user_id", targetUserId)
      .is("end_time", null);

    // Close each open log with its actual elapsed duration
    if (openLogs && openLogs.length > 0) {
      for (const log of openLogs) {
        const elapsed = log.start_time
          ? nowMs - new Date(log.start_time).getTime()
          : 0;
        await supabase
          .from("time_logs")
          .update({ end_time: now, duration_ms: Math.max(0, elapsed) })
          .eq("id", log.id);
      }
    }

    // Clock them out (use update, not upsert — RLS INSERT policy blocks admins)
    const { error: clockOutError } = await supabase
      .from("sessions")
      .update({
        clocked_in: false,
        clock_in_time: null,
        clock_out_time: now,
        active_task: null,
        updated_at: now,
      })
      .eq("user_id", targetUserId);
    if (clockOutError) showToast("error", `Couldn't clock out ${fullName}. Please try again.`);
    else showToast("success", `${fullName} was logged out`);

    // Refresh team data
    fetchTeamData();
  }, [fetchTeamData, showToast]);

  // ─── Member Selection Handlers ─────────────────────────
  const toggleMember = useCallback((memberId: string) => {
    setSelectedMembers((prev) => {
      const next = new Set(prev);
      if (next.has(memberId)) {
        next.delete(memberId);
      } else {
        next.add(memberId);
      }
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedMembers(new Set(members.map((m) => m.profile.id)));
  }, [members]);

  const clearSelection = useCallback(() => {
    setSelectedMembers(new Set());
  }, []);

  const activeCount = members.filter((m) => m.status === "working" || m.status === "personal").length;
  const totalTasks = members.reduce((sum, m) => sum + m.todayTaskCount, 0);
  const totalHoursMs = members.reduce((sum, m) => sum + m.todayHoursMs, 0);
  const onBreakCount = members.filter(
    (m) => m.status === "on-break"
  ).length;

  // Financial summary (admin only)
  const financialSummary = useMemo(() => {
    const payables: { amount: number; currency: string | null }[] = [];
    let totalBillableHoursMs = 0;

    members.forEach((m) => {
      const payable = computePayable(
        m.todayBillableMs,
        m.profile.pay_rate || 0,
        m.profile.pay_rate_type || "hourly"
      );
      payables.push({ amount: payable, currency: m.profile.pay_currency });
      totalBillableHoursMs += m.taskMs;
    });

    // In dollars, pesos converted at the Financial tab's rate — or per
    // currency if no rate is set, rather than blending pesos in as dollars.
    const totalPayable = formatPayTotalUsd(payables, phpPerUsd);
    return {
      totalPayable,
      totalBillableHoursMs,
      totalInternalCost: totalPayable,
    };
  }, [members, phpPerUsd]);

  const hasSelection = selectedMembers.size > 0;

  // Apply status filter (personal counts as working for filter purposes)
  const statusFiltered = statusFilter === "all"
    ? members
    : statusFilter === "working"
    ? members.filter((m) => m.status === "working" || m.status === "personal")
    : members.filter((m) => m.status === statusFilter);

  // Apply member name filter
  const nameFiltered = memberFilter === "all"
    ? statusFiltered
    : statusFiltered.filter((m) => m.profile.id === memberFilter);

  // Apply the "off / short day" filter
  const filteredMembers = absentOnly ? nameFiltered.filter((m) => m.absences.length > 0) : nameFiltered;
  const absentCount = members.filter((m) => m.absences.length > 0).length;

  // Split members into selected (expanded) and unselected (compact)
  const expandedMembers = hasSelection
    ? filteredMembers.filter((m) => selectedMembers.has(m.profile.id))
    : [];
  const compactMembers = hasSelection
    ? filteredMembers.filter((m) => !selectedMembers.has(m.profile.id))
    : filteredMembers;

  // Status counts for filter badges
  const statusCounts = {
    all: members.length,
    working: members.filter((m) => m.status === "working" || m.status === "personal").length,
    "on-break": members.filter((m) => m.status === "on-break").length,
    away: members.filter((m) => m.status === "away").length,
  };

  const isITStaff = department?.trim().toUpperCase() === "IT";

  // Don't render anything for VAs (redirect in progress) — IT staff are let through
  if (role === "va" && !isITStaff) {
    return null;
  }

  // Only Founder/CEO (or a Specialist in Accounting) see pay rates / payable
  // figures — everyone else never does. See financialAccess.ts.
  const isAdmin = hasFinancialAccess({ role, department });

  // Dynamic labels based on date range
  const periodSuffix = isToday ? "Today" : periodLabel;

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Team</h1>
          <p className="mt-0.5 text-[13px] text-bark">
            {members.length} members &middot; {activeCount} currently active
            {!isToday && (
              <span className="ml-1.5 text-terracotta font-semibold">&middot; Viewing: {periodLabel}</span>
            )}
          </p>
        </div>
      </div>

      {/* Date Range Controls */}
      <div className="mb-6 flex flex-wrap items-center gap-2">
        {(["today", "day", "week", "month", "custom"] as DateRangePreset[]).map((preset) => {
          const labels: Record<DateRangePreset, string> = {
            today: "Today",
            day: "Pick a Day",
            week: "This Week",
            month: "This Month",
            custom: "Custom",
          };
          return (
            <button
              key={preset}
              onClick={() => {
                setDatePreset(preset);
                setShowPayPeriodDropdown(false);
              }}
              className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all cursor-pointer ${
                datePreset === preset
                  ? "bg-white text-espresso border border-sand shadow-sm"
                  : "bg-parchment text-walnut border border-sand hover:bg-sand"
              }`}
            >
              {labels[preset]}
            </button>
          );
        })}

        {/* Pay Period quick-pick */}
        <div ref={payPeriodRef} className="relative">
          <button
            onClick={() => setShowPayPeriodDropdown((v) => !v)}
            className={`rounded-lg px-4 py-2 text-[13px] font-semibold transition-all cursor-pointer ${
              showPayPeriodDropdown
                ? "bg-white text-espresso border border-sand shadow-sm"
                : "bg-parchment text-walnut border border-sand hover:bg-sand"
            }`}
          >
            Pay Period ▾
          </button>
          {showPayPeriodDropdown && (() => {
            const now = new Date();
            const y = now.getFullYear();
            const m = now.getMonth();
            const pad = (n: number) => String(n).padStart(2, "0");
            const lastDayThis = new Date(y, m + 1, 0).getDate();
            const lastMonthDate = new Date(y, m - 1, 1);
            const ly = lastMonthDate.getFullYear();
            const lm = lastMonthDate.getMonth();
            const lastDayLast = new Date(ly, lm + 1, 0).getDate();
            const thisM = `${y}-${pad(m + 1)}`;
            const lastM = `${ly}-${pad(lm + 1)}`;
            const options = [
              { label: `This month 1–15`, start: `${thisM}-01`, end: `${thisM}-15` },
              { label: `This month 16–${lastDayThis}`, start: `${thisM}-16`, end: `${thisM}-${pad(lastDayThis)}` },
              { label: `Last month 1–15`, start: `${lastM}-01`, end: `${lastM}-15` },
              { label: `Last month 16–${lastDayLast}`, start: `${lastM}-16`, end: `${lastM}-${pad(lastDayLast)}` },
            ];
            return (
              <div className="absolute left-0 top-full mt-1 z-20 min-w-[180px] rounded-xl border border-sand bg-white shadow-md py-1">
                {options.map((opt) => (
                  <button
                    key={opt.start}
                    onClick={() => {
                      setCustomStart(opt.start);
                      setCustomEnd(opt.end);
                      setDatePreset("custom");
                      setShowPayPeriodDropdown(false);
                    }}
                    className="w-full text-left px-4 py-2 text-[13px] text-espresso hover:bg-parchment transition-colors"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            );
          })()}
        </div>

        {datePreset === "day" && (
          <div className="flex items-center gap-1 ml-2">
            <button
              onClick={() => {
                const d = new Date(singleDay + "T12:00:00");
                d.setDate(d.getDate() - 1);
                setSingleDay(formatDateInput(d));
              }}
              aria-label="Previous day"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
            >
              &larr;
            </button>
            <input
              type="date"
              value={singleDay}
              onChange={(e) => {
                if (e.target.value) setSingleDay(e.target.value);
              }}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso"
            />
            <button
              onClick={() => {
                const d = new Date(singleDay + "T12:00:00");
                d.setDate(d.getDate() + 1);
                setSingleDay(formatDateInput(d));
              }}
              aria-label="Next day"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
            >
              &rarr;
            </button>
          </div>
        )}

        {datePreset === "custom" && (
          <div className="flex items-center gap-2 ml-2">
            <input
              type="date"
              value={customStart}
              onChange={(e) => setCustomStart(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso"
            />
            <span className="text-[13px] text-bark">to</span>
            <input
              type="date"
              value={customEnd}
              onChange={(e) => setCustomEnd(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso"
            />
          </div>
        )}
      </div>

      {/* Status Filter + Member Filter */}
      {!loading && members.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          {(["all", "working", "on-break", "away"] as const).map((f) => {
            const labels = { all: "All", working: "Working", "on-break": "On Break", away: "Offline" };
            const colors = {
              all: "text-espresso border-sand",
              working: "text-sage border-sage/40",
              "on-break": "text-amber border-amber/40",
              away: "text-stone border-sand",
            };
            const activeColors = {
              all: "bg-parchment text-espresso border-sand",
              working: "bg-sage-soft text-sage border-sage/40",
              "on-break": "bg-amber-soft text-amber border-amber/40",
              away: "bg-parchment text-stone border-sand",
            };
            const isActive = statusFilter === f;
            return (
              <button
                key={f}
                onClick={() => setStatusFilter(f)}
                className={`rounded-full px-4 py-1.5 text-[12px] font-semibold border transition-all cursor-pointer ${
                  isActive ? activeColors[f] : `bg-white ${colors[f]} hover:bg-parchment`
                }`}
              >
                {labels[f]}
                <span className="ml-1.5 opacity-60">({statusCounts[f]})</span>
              </button>
            );
          })}
          {/* Off / Short Day filter — jump straight to who's out */}
          <button
            onClick={() => setAbsentOnly((v) => !v)}
            className={`rounded-full px-4 py-1.5 text-[12px] font-semibold border transition-all cursor-pointer ${
              absentOnly ? "bg-terracotta-soft text-terracotta border-terracotta/40" : `bg-white text-stone border-sand hover:bg-parchment`
            }`}
          >
            Off / Short Day
            <span className="ml-1.5 opacity-60">({absentCount})</span>
          </button>
          {/* Member name filter */}
          <select
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
            className="ml-2 rounded-full border border-sand px-3 py-1.5 text-[12px] font-semibold text-espresso bg-white outline-none cursor-pointer hover:bg-parchment transition-colors"
          >
            <option value="all">All Members</option>
            {members.filter((m) => shownInFilters(m.profile)).map((m) => (
              <option key={m.profile.id} value={m.profile.id}>
                {m.profile.full_name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Stats Row */}
      <div className={`mb-6 grid grid-cols-2 gap-4 ${isAdmin ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
        <StatCard value={activeCount} label="Active Now" color="green" />
        <StatCard value={totalTasks} label={`Tasks ${isToday ? "Today" : ""}`} color="terra" />
        <StatCard
          value={formatDuration(totalHoursMs)}
          label={`Team Total ${isToday ? "Today" : ""}`}
          color="default"
        />
        <StatCard value={onBreakCount} label="On Break" color="gold" />
        {isAdmin && (
          <StatCard
            value={financialSummary.totalPayable}
            label={`Est. Payable ${isToday ? "Today" : ""}`}
            color="terra"
          />
        )}
      </div>

      {/* Financial Summary (admin only) */}
      {isAdmin && (
        <div className="mb-6 rounded-xl border border-sand bg-white">
          <div className="border-b border-parchment px-5 py-4">
            <h2 className="text-sm font-bold text-espresso">Financial Summary</h2>
          </div>
          <div className="grid grid-cols-3 divide-x divide-parchment">
            <div className="p-5 text-center">
              <div className="font-serif text-xl font-bold text-sage">
                {financialSummary.totalPayable}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-bark">
                Total Payable
              </div>
            </div>
            <div className="p-5 text-center">
              <div className="font-serif text-xl font-bold text-terracotta">
                {formatDuration(financialSummary.totalBillableHoursMs)}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-bark">
                Billable Hours
              </div>
            </div>
            <div className="p-5 text-center">
              <div className="font-serif text-xl font-bold text-espresso">
                {financialSummary.totalInternalCost}
              </div>
              <div className="mt-1 text-[11px] font-semibold text-bark">
                Internal Cost
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Member Selection Controls */}
      {!loading && filteredMembers.length > 0 && (
        <div className="mb-4 flex items-center gap-3">
          <span className="text-[12px] font-semibold text-bark">
            {hasSelection
              ? `${selectedMembers.size} of ${filteredMembers.length} selected`
              : "Click a member to expand"}
          </span>
          <div className="flex gap-2">
            {hasSelection ? (
              <button
                onClick={clearSelection}
                className="rounded-lg px-3 py-1.5 text-[11px] font-semibold bg-parchment text-walnut border border-sand hover:bg-sand transition-all cursor-pointer"
              >
                Clear Selection
              </button>
            ) : (
              <button
                onClick={selectAll}
                className="rounded-lg px-3 py-1.5 text-[11px] font-semibold bg-parchment text-walnut border border-sand hover:bg-sand transition-all cursor-pointer"
              >
                Select All
              </button>
            )}
          </div>
        </div>
      )}

      {/* Team Grid */}
      {loading ? (
        <div className="grid grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-52 animate-pulse rounded-xl border border-sand bg-white"
            />
          ))}
        </div>
      ) : filteredMembers.length === 0 ? (
        <div className="rounded-xl border border-sand bg-white p-8 text-center">
          <p className="text-sm text-bark">
            {members.length === 0
              ? "No team members found. Invite your team to get started."
              : `No members with "${statusFilter === "on-break" ? "On Break" : statusFilter === "away" ? "Offline" : statusFilter}" status right now.`}
          </p>
        </div>
      ) : (
        <>
          {/* Expanded (selected) members — full width */}
          {expandedMembers.length > 0 && (
            <div className="mb-6 space-y-4">
              {expandedMembers.map((member) => (
                <ExpandedMemberCard
                  key={member.profile.id}
                  member={member}
                  isAdmin={isAdmin}
                  isToday={isToday}
                  rangeStart={rangeStart}
                  rangeEnd={rangeEnd}
                  onForceLogout={isAdmin ? handleForceLogout : undefined}
                  onDeselect={() => toggleMember(member.profile.id)}
                  userMoods={moodData[member.profile.id] || {}}
                  submissions={submissionsByUser[member.profile.id] || []}
                  timezone={orgTimezone}
                  phpPerUsd={phpPerUsd}
                />
              ))}
            </div>
          )}

          {/* Compact (unselected) members — grid */}
          {compactMembers.length > 0 && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {compactMembers.map((member) => (
                <MemberCard
                  key={member.profile.id}
                  member={member}
                  isAdmin={isAdmin}
                  isToday={isToday}
                  isSelected={false}
                  onSelect={() => toggleMember(member.profile.id)}
                  onForceLogout={isAdmin ? handleForceLogout : undefined}
                  onRateSaved={isAdmin ? fetchTeamData : undefined}
                  timezone={orgTimezone}
                  phpPerUsd={phpPerUsd}
                />
              ))}
            </div>
          )}
        </>
      )}

    </>
  );
}

/* ── Stat Card ────────────────────────────────────────────── */

function StatCard({
  value,
  label,
  color,
}: {
  value: string | number;
  label: string;
  color: "green" | "terra" | "gold" | "default";
}) {
  const colorClass = {
    green: "text-sage",
    terra: "text-terracotta",
    gold: "text-amber",
    default: "text-espresso",
  }[color];

  return (
    <div className="rounded-xl border border-sand bg-white px-5 py-[18px]">
      <div className={`font-serif text-[28px] font-bold ${colorClass}`}>
        {value}
      </div>
      <div className="mt-1 text-[11px] font-semibold text-bark">{label}</div>
    </div>
  );
}

/* ── Member Card (Compact) ───────────────────────────────── */

function MemberCard({ member, isAdmin, isToday, isSelected, onSelect, onForceLogout, onRateSaved, timezone = "UTC", phpPerUsd = null }: {
  member: TeamMember;
  isAdmin: boolean;
  isToday: boolean;
  isSelected: boolean;
  onSelect: () => void;
  onForceLogout?: (userId: string, fullName: string) => void;
  onRateSaved?: () => void;
  timezone?: string;
  phpPerUsd?: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showRateModal, setShowRateModal] = useState(false);
  const { profile, status, activeCategory, currentTaskName, currentTaskMeta } = member;
  const avatarColor = getAvatarColor(profile.id);

  const statusConfig = {
    working: {
      label: activeCategory || "Working",
      bgClass: "bg-sage-soft",
      textClass: "text-sage",
    },
    personal: {
      label: "Personal",
      bgClass: "bg-clay-rose-soft",
      textClass: "text-clay-rose",
    },
    "on-break": {
      label: "On Break",
      bgClass: "bg-amber-soft",
      textClass: "text-amber",
    },
    away: {
      label: "Offline",
      bgClass: "bg-parchment",
      textClass: "text-stone",
    },
  }[status];

  const payable = computePayable(
    member.todayBillableMs,
    profile.pay_rate || 0,
    profile.pay_rate_type || "hourly"
  );

  // Sort logs: chronological (oldest first) so the day reads top-to-bottom
  const sortedLogs = [...member.todayLogs].sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
  );

  // Progress status counts
  const nonBreakLogs = sortedLogs.filter(l => !isBreakLike(l.category) && l.category !== "Clock In" && l.category !== "Clock Out");
  const inProgressCount = nonBreakLogs.filter(l => l.progress === "in_progress" || (!l.end_time && !l.progress)).length;
  const completedCount = nonBreakLogs.filter(l => l.progress === "completed").length;
  const onHoldCount = nonBreakLogs.filter(l => l.progress === "on_hold").length;

  return (
    <div
      className={`overflow-hidden rounded-xl border bg-white transition-all hover:shadow-[0_4px_16px_rgba(0,0,0,.06)] ${
        isSelected ? "border-terracotta ring-2 ring-terracotta/20" : "border-sand"
      }`}
    >
      {/* Top: Avatar + Name + Status — clickable to select/expand */}
      <div
        className="flex items-center gap-3.5 px-5 pt-5 pb-4 cursor-pointer hover:bg-parchment/30 transition-colors"
        onClick={onSelect}
      >
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-base font-bold text-white"
          style={{ backgroundColor: avatarColor }}
        >
          {getInitials(profile.full_name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-bold text-espresso">
            {profile.full_name}
          </div>
          <div className="text-[11px] text-bark">
            {profile.position || profile.department || "Team Member"}
            {(profile as Profile & { employee_number?: string }).employee_number && (
              <span className="ml-1.5 text-stone">&middot; {(profile as Profile & { employee_number?: string }).employee_number}</span>
            )}
          </div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-[3px] text-[10px] font-semibold ${statusConfig.bgClass} ${statusConfig.textClass}`}
        >
          {statusConfig.label}
        </span>
      </div>

      {/* Task Info */}
      <div className="px-5 pb-4">
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.5px] text-bark">
          {status === "away" ? "Last Task" : "Current Task"}
        </div>
        <div className="text-[13px] font-semibold text-espresso">
          {currentTaskName || "\u2014"}
        </div>
        <div className="mt-0.5 text-[11px] text-stone">
          {currentTaskMeta || "No recent activity"}
        </div>
      </div>

      {/* Approved Absences */}
      {member.absences.length > 0 && (
        <div className="px-5 pb-3 flex flex-wrap gap-1.5">
          {member.absences.map((a, i) => (
            <span key={i} className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2.5 py-[3px] text-[10px] font-semibold text-amber">
              <span className="w-1.5 h-1.5 rounded-full bg-amber" />
              {a.type === "schedule_change"
                ? "Schedule Change"
                : a.start_time && a.end_time
                ? `Short Day (${formatOffTime(a.start_time)}–${formatOffTime(a.end_time)})`
                : "Time Off"} &middot; {formatAbsenceRange(a.start_date, a.end_date)}
            </span>
          ))}
        </div>
      )}

      {/* Progress Status Badges */}
      {(inProgressCount > 0 || completedCount > 0 || onHoldCount > 0) && (
        <div className="px-5 pb-3 flex flex-wrap gap-1.5">
          {inProgressCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-[3px] text-[10px] font-semibold text-blue-600">
              <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
              {inProgressCount} In Progress
            </span>
          )}
          {completedCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-sage-soft px-2.5 py-[3px] text-[10px] font-semibold text-sage">
              <span className="w-1.5 h-1.5 rounded-full bg-sage" />
              {completedCount} Completed
            </span>
          )}
          {onHoldCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2.5 py-[3px] text-[10px] font-semibold text-amber">
              <span className="w-1.5 h-1.5 rounded-full bg-amber" />
              {onHoldCount} On Hold
            </span>
          )}
        </div>
      )}

      {/* Expandable Task List Toggle */}
      {sortedLogs.length > 0 && (
        <div className="px-5 pb-3">
          <button
            onClick={() => setExpanded(!expanded)}
            className="w-full flex items-center justify-between py-1.5 px-3 rounded-lg bg-parchment/50 hover:bg-parchment text-[11px] font-semibold text-bark cursor-pointer transition-colors"
          >
            <span>{expanded ? "Hide" : "Show"} Tasks ({sortedLogs.length})</span>
            <span className="text-[9px]">{expanded ? "\u25B2" : "\u25BC"}</span>
          </button>

          {expanded && (
            <TaskLogList logs={sortedLogs} timezone={timezone} />
          )}
        </div>
      )}

      {/* Pay Rate + Payable (admin only) */}
      {isAdmin && (
        <div className="px-5 pb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-bark">
              {profile.pay_rate > 0
                ? `${formatCurrency(profile.pay_rate, profile.pay_currency)}/${rateTypeLabel(profile.pay_rate_type)}`
                : "No rate set"}
            </span>
            <button
              onClick={() => setShowRateModal(true)}
              className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-parchment text-walnut border border-sand hover:bg-sand transition-colors cursor-pointer"
            >
              Add New Rate
            </button>
          </div>
          {profile.pay_rate > 0 && (
            <span className="text-[11px] font-semibold text-sage">
              {formatPayWithUsd(payable, profile.pay_currency, phpPerUsd)} {isToday ? "today" : ""}
            </span>
          )}
        </div>
      )}

      {showRateModal && (
        <AddRateModal
          userId={profile.id}
          userName={profile.full_name}
          currentRate={profile.pay_rate || 0}
          currentRateType={profile.pay_rate_type || "hourly"}
          currentCurrency={profile.pay_currency}
          onClose={() => setShowRateModal(false)}
          onSaved={() => onRateSaved?.()}
        />
      )}

      {/* Force Logout (admin only, when VA is active, today only) */}
      {isAdmin && isToday && status !== "away" && onForceLogout && (
        <div className="px-5 pb-3">
          <button
            onClick={() => onForceLogout(profile.id, profile.full_name)}
            className="w-full py-1.5 rounded-lg bg-parchment text-bark border border-sand text-[11px] font-semibold cursor-pointer transition-all hover:bg-terracotta-soft hover:text-terracotta hover:border-terracotta"
          >
            Force Logout
          </button>
        </div>
      )}

      {/* Log In As (admin only) */}
      {isAdmin && (
        <div className="px-5 pb-3">
          <a
            href={`/login-as/${profile.id}`}
            target="_blank"
            rel="noopener noreferrer"
            className="block w-full py-1.5 text-center rounded-lg bg-parchment text-walnut border border-sand text-[11px] font-semibold transition-all hover:bg-espresso hover:text-white hover:border-espresso"
          >
            Log In As ↗
          </a>
        </div>
      )}

      {/* Time Allocation (admin only) */}
      {isAdmin && member.todayHoursMs > 0 && (
        <TimeAllocationBar member={member} />
      )}

      {/* Stats Footer */}
      <div className="grid grid-cols-3 border-t border-parchment bg-parchment/30">
        <div className="border-r border-parchment p-3 text-center">
          <div
            className={`text-sm font-bold ${status !== "away" ? "text-sage" : "text-espresso"}`}
          >
            {formatDuration(member.todayHoursMs)}
          </div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">
            {isToday ? "Today" : "Total"}
          </div>
        </div>
        <div className="border-r border-parchment p-3 text-center">
          <div className="text-sm font-bold text-espresso">
            {member.todayTaskCount}
          </div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">
            Tasks
          </div>
        </div>
        <div className="p-3 text-center">
          <div className="text-sm font-bold text-espresso">
            {member.todayScreenshots}
          </div>
          <div className="mt-0.5 text-[9px] uppercase tracking-[0.5px] text-bark">
            Screenshots
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Star Rating Component ───────────────────────────────── */

function StarRating({ value, onChange, readonly = false }: { value: number; onChange?: (v: number) => void; readonly?: boolean }) {
  const [hovered, setHovered] = useState(0);
  return (
    <div className="flex gap-1">
      {[1, 2, 3, 4, 5].map((star) => (
        <button
          key={star}
          type="button"
          disabled={readonly}
          onClick={() => onChange?.(star)}
          onMouseEnter={() => !readonly && setHovered(star)}
          onMouseLeave={() => !readonly && setHovered(0)}
          className={`text-2xl transition-colors ${readonly ? "cursor-default" : "cursor-pointer"} ${
            star <= (hovered || value) ? "text-amber" : "text-sand"
          }`}
        >
          ★
        </button>
      ))}
    </div>
  );
}

/* ── Daily Ratings Panel ─────────────────────────────────── */

type DailyRating = {
  id: number;
  va_id: string;
  rated_by: string;
  rating_date: string;
  score: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

function DailyRatingsPanel({ vaId, isAdmin, timezone = "UTC" }: { vaId: string; isAdmin: boolean; timezone?: string }) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [ratings, setRatings] = useState<DailyRating[]>([]);
  const [loading, setLoading] = useState(true);
  const [score, setScore] = useState(5);
  const [notes, setNotes] = useState("");
  const [date, setDate] = useState(formatDateInput(new Date()));
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);

  const fetchRatings = useCallback(async () => {
    setLoading(true);
    const { data } = await supabase
      .from("va_daily_ratings")
      .select("*")
      .eq("va_id", vaId)
      .order("rating_date", { ascending: false });
    setRatings((data as DailyRating[]) || []);
    setLoading(false);
  }, [vaId, supabase]);

  useEffect(() => { fetchRatings(); }, [fetchRatings]);

  const averageScore = ratings.length > 0
    ? ratings.reduce((sum, r) => sum + r.score, 0) / ratings.length
    : null;

  const handleSave = async () => {
    if (!score) return;
    setSaving(true);
    let ratingError: { message: string } | null = null;
    if (editingId) {
      ({ error: ratingError } = await supabase
        .from("va_daily_ratings")
        .update({ score, notes: notes || null, updated_at: new Date().toISOString() })
        .eq("id", editingId));
    } else {
      const { data: { user } } = await supabase.auth.getUser();
      ({ error: ratingError } = await supabase.from("va_daily_ratings").upsert({
        va_id: vaId,
        rated_by: user!.id,
        rating_date: date,
        score,
        notes: notes || null,
      }, { onConflict: "va_id,rating_date" }));
    }
    if (ratingError) showToast("error", "Couldn't save the rating: " + ratingError.message);
    else showToast("success", editingId ? "Rating updated" : "Rating saved");
    setScore(5);
    setNotes("");
    setDate(formatDateInput(new Date()));
    setEditingId(null);
    setSaving(false);
    fetchRatings();
  };

  const handleEdit = (r: DailyRating) => {
    setEditingId(r.id);
    setScore(r.score);
    setNotes(r.notes || "");
    setDate(r.rating_date);
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setScore(5);
    setNotes("");
    setDate(formatDateInput(new Date()));
  };

  return (
    <div className="px-6 py-5">
      {/* Average */}
      <div className="mb-5 flex items-center gap-4">
        <div className="rounded-xl bg-parchment/60 px-5 py-3 text-center min-w-[100px]">
          <div className="font-serif text-2xl font-bold text-terracotta">
            {averageScore !== null ? averageScore.toFixed(1) : "—"}
          </div>
          <div className="text-[9px] font-semibold uppercase tracking-[0.5px] text-bark mt-0.5">Avg Rating</div>
        </div>
        <div>
          {averageScore !== null && <StarRating value={Math.round(averageScore)} readonly />}
          <div className="text-[11px] text-bark mt-1">{ratings.length} rating{ratings.length !== 1 ? "s" : ""} total</div>
        </div>
      </div>

      {/* Add / Edit form (admin only) */}
      {isAdmin && (
        <div className="mb-5 rounded-xl border border-sand bg-parchment/30 p-4">
          <div className="text-[11px] font-bold uppercase tracking-[0.5px] text-bark mb-3">
            {editingId ? "Edit Rating" : "Add Rating"}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <div className="text-[10px] text-bark mb-1">Date</div>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                disabled={!!editingId}
                className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso disabled:opacity-50"
              />
            </div>
            <div>
              <div className="text-[10px] text-bark mb-1">Score</div>
              <StarRating value={score} onChange={setScore} />
            </div>
            <div className="flex-1 min-w-[160px]">
              <div className="text-[10px] text-bark mb-1">Notes (optional)</div>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. Great initiative today"
                className="w-full rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso placeholder:text-stone"
              />
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleSave}
                disabled={saving || !score}
                className="rounded-lg px-4 py-2 text-[12px] font-semibold bg-terracotta text-white hover:bg-terracotta/80 disabled:opacity-50 transition-all cursor-pointer"
              >
                {saving ? "Saving…" : editingId ? "Update" : "Save"}
              </button>
              {editingId && (
                <button
                  onClick={handleCancelEdit}
                  className="rounded-lg px-4 py-2 text-[12px] font-semibold bg-parchment text-bark border border-sand hover:bg-sand cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Ratings list */}
      {loading ? (
        <div className="text-[13px] text-stone">Loading…</div>
      ) : ratings.length === 0 ? (
        <div className="text-[13px] text-stone py-4">No ratings yet.</div>
      ) : (
        <div className="space-y-2">
          {ratings.map((r) => (
            <div key={r.id} className="flex items-center gap-3 rounded-xl border border-sand bg-white px-4 py-3">
              <div className="text-[12px] font-bold text-terracotta min-w-[90px]">
                {new Date(r.rating_date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: timezone })}
              </div>
              <div className="flex items-center gap-0.5">
                {[1,2,3,4,5].map(s => (
                  <span key={s} className={`text-base ${s <= r.score ? "text-amber" : "text-sand"}`}>★</span>
                ))}
              </div>
              <div className="flex-1 text-[12px] text-bark truncate">{r.notes || ""}</div>
              {isAdmin && (
                <button
                  onClick={() => handleEdit(r)}
                  className="text-[11px] text-walnut hover:text-terracotta cursor-pointer font-semibold"
                >
                  Edit
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Expanded Member Card (Full Width) ───────────────────── */

function ExpandedMemberCard({ member, isAdmin, isToday, rangeStart, rangeEnd, onForceLogout, onDeselect, userMoods, submissions, timezone, phpPerUsd = null }: {
  member: TeamMember;
  isAdmin: boolean;
  isToday: boolean;
  rangeStart: Date;
  rangeEnd: Date;
  onForceLogout?: (userId: string, fullName: string) => void;
  onDeselect: () => void;
  userMoods: Record<string, string>; // { "YYYY-MM-DD": mood }
  submissions: SubmissionStat[];
  timezone: string;
  phpPerUsd?: number | null;
}) {
  const { profile, status, activeCategory, currentTaskName, currentTaskMeta } = member;
  const avatarColor = getAvatarColor(profile.id);
  const [expandedDates, setExpandedDates] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<"activity" | "ratings">("activity");
  const [showCarriedOverOutput, setShowCarriedOverOutput] = useState(false);
  const [submissionsOpen, setSubmissionsOpen] = useState(false);
  /** Which pile the itemised list is showing — the two pills act as tabs. */
  const [submissionTab, setSubmissionTab] = useState<"all" | "review" | "auto">("all");

  const submissionSummary = useMemo(() => summarizeSubmissions(submissions), [submissions]);

  // Time between finishing one entry and starting the next, wizard time
  // already subtracted. member.todayLogs still carries its Clock Out rows, so
  // the function reads the markers straight out of it.
  const transitionMs = useMemo(() => computeTransitionMs(member.todayLogs), [member.todayLogs]);

  /** account -> its submissions, so the per-account rows can carry them too. */
  const submissionsByAccount = useMemo(() => {
    const map = new Map<string, SubmissionStat[]>();
    for (const s of submissions) {
      const key = s.account || "Personal";
      map.set(key, (map.get(key) ?? []).concat(s));
    }
    return map;
  }, [submissions]);

  /** "YYYY-MM-DD" -> that day's submissions, for the daily breakdown rows. */
  const submissionsByDate = useMemo(() => {
    const map = new Map<string, SubmissionStat[]>();
    for (const s of submissions) {
      map.set(s.workStartDate, (map.get(s.workStartDate) ?? []).concat(s));
    }
    return map;
  }, [submissions]);

  const toggleDate = useCallback((dateLabel: string) => {
    setExpandedDates(prev => {
      const next = new Set(prev);
      if (next.has(dateLabel)) next.delete(dateLabel);
      else next.add(dateLabel);
      return next;
    });
  }, []);

  const statusConfig = {
    working: { label: activeCategory || "Working", bgClass: "bg-sage-soft", textClass: "text-sage" },
    personal: { label: "Personal", bgClass: "bg-clay-rose-soft", textClass: "text-clay-rose" },
    "on-break": { label: "On Break", bgClass: "bg-amber-soft", textClass: "text-amber" },
    away: { label: "Offline", bgClass: "bg-parchment", textClass: "text-stone" },
  }[status];

  const payable = computePayable(
    member.todayBillableMs,
    profile.pay_rate || 0,
    profile.pay_rate_type || "hourly"
  );

  // Sort logs: chronological (oldest first) so the day reads top-to-bottom
  const sortedLogs = [...member.todayLogs].sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
  );

  // Progress status counts (exclude breaks and clock-in entries)
  const progressLogs = sortedLogs.filter(l => !isBreakLike(l.category) && l.category !== "Clock In" && l.category !== "Clock Out");
  const inProgressCount = progressLogs.filter(l => l.progress === "in_progress" || (!l.end_time && !l.progress)).length;
  const completedCount = progressLogs.filter(l => l.progress === "completed").length;
  const onHoldCount = progressLogs.filter(l => l.progress === "on_hold").length;

  // Hours per account breakdown
  const accountBreakdown = useMemo(() => {
    const byAccount: Record<string, number> = {};
    member.todayLogs.forEach((log) => {
      if (!isPayrollEligible(log, profile.position)) return;
      const acct = log.account || "Personal";
      byAccount[acct] = (byAccount[acct] || 0) + (log.duration_ms || 0);
    });
    // An account can carry submitted work with no payroll-eligible time
    // against it, and dropping that row would hide the submission entirely.
    for (const account of submissionsByAccount.keys()) {
      if (byAccount[account] == null) byAccount[account] = 0;
    }
    // Sort by most time first
    return Object.entries(byAccount).sort((a, b) => b[1] - a[1]);
  }, [member.todayLogs, profile.position, submissionsByAccount]);

  // Daily breakdown for multi-day ranges
  const moodEmoji: Record<string, string> = { bad: "\uD83D\uDE1E", neutral: "\uD83D\uDE10", good: "\uD83D\uDE0A" };

  const dailyBreakdown = useMemo(() => {
    if (isToday) return [];
    const byDate: Record<string, { logs: TimeLog[]; outputItems: OutputItem[]; dateSort: number; isoDate: string }> = {};
    member.todayLogs.forEach((log) => {
      const isoDate = log.session_date || formatDateLocalTZ(new Date(log.start_time), timezone); // "YYYY-MM-DD"
      const d = new Date(isoDate + "T12:00:00"); // noon to avoid DST edge cases
      const key = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
      const dateSort = new Date(isoDate).getTime();
      if (!byDate[key]) byDate[key] = { logs: [], outputItems: [], dateSort, isoDate };
      byDate[key].logs.push(log);
    });

    // Output-based items belong inside the day they were touched, sorted by
    // submission time alongside that day's tasks — not off in a separate
    // list elsewhere on the page. Only items within the selected period; an
    // item from before it has no day here to attach to and stays behind the
    // carry-over toggle instead.
    member.outputItems.forEach((item) => {
      const updatedMs = new Date(item.updatedAt).getTime();
      if (updatedMs < rangeStart.getTime() || updatedMs > rangeEnd.getTime()) return;
      const isoDate = formatDateLocalTZ(new Date(item.updatedAt), timezone);
      const d = new Date(isoDate + "T12:00:00");
      const key = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
      const dateSort = new Date(isoDate).getTime();
      if (!byDate[key]) byDate[key] = { logs: [], outputItems: [], dateSort, isoDate };
      byDate[key].outputItems.push(item);
    });

    return Object.entries(byDate)
      .sort((a, b) => b[1].dateSort - a[1].dateSort) // newest first
      .map(([dateLabel, { logs: dayLogs, outputItems: dayOutputItemsRaw, isoDate }]) => {
        const dayOutputItems = [...dayOutputItemsRaw].sort(
          (a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()
        );
        // Every item shown that day, not just completed ones — this is the
        // same "projected, not a promise of pay" figure as the summary line
        // above Daily Breakdown, just broken out per day instead of totaled
        // across the whole period.
        const dayOutputTotal = dayOutputItems.reduce((sum, item) => sum + (item.rate ?? 0), 0);
        const nonBreakLogs = dayLogs.filter(l => !isBreakLike(l.category) && l.category !== "Clock Out");
        // Total = every logged minute that day, no exclusions — matches the Time Log page.
        const totalMs = dayLogs.reduce((sum, l) => sum + (l.duration_ms || 0), 0);
        // What the VA actually gets paid for that day — mirrors lib/payrollHours.ts.
        const billedMs = sumPayrollMs(dayLogs, profile.position);
        const dayPayable = computePayable(billedMs, profile.pay_rate || 0, profile.pay_rate_type || "hourly");

        // Clock in: earliest start_time of non-break logs
        const clockIn = nonBreakLogs.length > 0
          ? new Date(Math.min(...nonBreakLogs.map(l => new Date(l.start_time).getTime())))
          : null;

        // Clock out: the Clock Out marker's own start_time when one exists —
        // that's the moment they actually clicked Clock Out. Its end_time is
        // not trustworthy for this: it's a zero-duration marker whose
        // end_time can drift far from start_time (e.g. touched by a later
        // cron/close pass) without duration_ms ever reflecting it, which is
        // exactly what made this look like it "bled" into the next day.
        // Falls back to the latest end_time among real (non-marker) logs for
        // a day that has no Clock Out row at all — e.g. still in progress.
        const clockOutMarker = dayLogs.find(l => l.category === "Clock Out");
        const logsWithEnd = dayLogs.filter(l => l.end_time && l.category !== "Clock Out");
        const hasActiveLog = dayLogs.some(l => !l.end_time);
        const clockOut = hasActiveLog
          ? null // still active
          : clockOutMarker
            ? new Date(clockOutMarker.start_time)
            : logsWithEnd.length > 0
              ? new Date(Math.max(...logsWithEnd.map(l => new Date(l.end_time!).getTime())))
              : null;

        // Look up mood for this date
        const mood = userMoods[isoDate] || null;

        // Progress counts for this day
        const dayInProgress = nonBreakLogs.filter(l => l.progress === "in_progress" || (!l.end_time && !l.progress)).length;
        const dayCompleted = nonBreakLogs.filter(l => l.progress === "completed").length;
        const dayOnHold = nonBreakLogs.filter(l => l.progress === "on_hold").length;

        // Personal (unbilled) time breakdown
        const personalMs = dayLogs.filter(l => l.category === "Personal").reduce((sum, l) => sum + (l.duration_ms || 0), 0);

        const sortedDayLogs = [...dayLogs].sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());
        return { dateLabel, isoDate, totalMs, billedMs, personalMs, dayPayable, clockIn, clockOut, hasActiveLog, taskCount: nonBreakLogs.length, logs: sortedDayLogs, outputItems: dayOutputItems, dayOutputTotal, mood, dayInProgress, dayCompleted, dayOnHold };
      });
  }, [member.todayLogs, member.outputItems, isToday, profile.pay_rate, profile.pay_rate_type, profile.position, userMoods, rangeStart, rangeEnd, timezone]);

  // Category totals - only show non-zero
  const categoryTotals = useMemo(() => {
    const cats: { label: string; ms: number; color: string }[] = [];
    if (member.taskMs > 0) cats.push({ label: "Task", ms: member.taskMs, color: "bg-sage" });
    if (member.sortingMs > 0) cats.push({ label: "Planning", ms: member.sortingMs, color: "bg-amber" });
    if (member.breakMs > 0) cats.push({ label: "Break", ms: member.breakMs, color: "bg-stone" });
    if (member.wizardMs > 0) cats.push({ label: "Wizard", ms: member.wizardMs, color: "bg-indigo-400" });
    const totalCollabMs = member.collaborationMs + member.meetingMs;
    if (totalCollabMs > 0) cats.push({ label: "Collaboration", ms: totalCollabMs, color: "bg-sky-400" });
    if (member.messageMs > 0) cats.push({ label: "Communication", ms: member.messageMs, color: "bg-blue-400" });
    if (member.personalMs > 0) cats.push({ label: "Personal", ms: member.personalMs, color: "bg-clay-rose" });
    // The dead stretch between handing one piece in and starting the next.
    // Same definition as Reports — both call computeTransitionMs, so the two
    // pages can never quote different numbers for it.
    if (transitionMs > 0) cats.push({ label: "Transition", ms: transitionMs, color: "bg-bark" });
    return cats;
  }, [member, transitionMs]);

  // Output-based (per-task) items, unpaid, split by whether they were
  // touched during the selected period or carried over from before it.
  // "Projected" is submitted-only, deliberately not added to the Payable
  // figure above: this codebase's rule everywhere else (FinancialSummaryTab,
  // invoices) is "earned means approved," and a submitted item hasn't cleared
  // review yet. This is a preview of what's coming, not a promise of pay.
  const sortByRecent = (items: OutputItem[]) =>
    [...items].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const currentPeriodOutputItems = useMemo(
    () => sortByRecent(member.outputItems.filter((item) => new Date(item.updatedAt).getTime() >= rangeStart.getTime())),
    [member.outputItems, rangeStart]
  );
  const carriedOverOutputItems = useMemo(
    () => sortByRecent(member.outputItems.filter((item) => new Date(item.updatedAt).getTime() < rangeStart.getTime())),
    [member.outputItems, rangeStart]
  );
  const submittedTotal = (items: OutputItem[]) =>
    items.filter((item) => item.status === "submitted").reduce((sum, item) => sum + (item.rate ?? 0), 0);
  const submittedCountOf = (items: OutputItem[]) => items.filter((item) => item.status === "submitted").length;

  return (
    <div className="overflow-hidden rounded-xl border border-terracotta bg-white shadow-[0_4px_20px_rgba(0,0,0,.08)] ring-2 ring-terracotta/20">
      {/* Header Row */}
      <div className="flex items-center gap-4 px-6 pt-5 pb-4 bg-parchment/20">
        <div
          className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full text-lg font-bold text-white"
          style={{ backgroundColor: avatarColor }}
        >
          {getInitials(profile.full_name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[18px] font-bold text-espresso">{profile.full_name}</div>
          <div className="text-[12px] text-bark">
            {profile.position || profile.department || "Team Member"}
            {(profile as Profile & { employee_number?: string }).employee_number && (
              <span className="ml-2 text-stone">&middot; {(profile as Profile & { employee_number?: string }).employee_number}</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold ${statusConfig.bgClass} ${statusConfig.textClass}`}>
            {statusConfig.label}
          </span>
          {isAdmin && isToday && status !== "away" && onForceLogout && (
            <button
              onClick={() => onForceLogout(profile.id, profile.full_name)}
              className="rounded-lg px-3 py-1.5 text-[11px] font-semibold bg-parchment text-walnut border border-sand hover:bg-terracotta-soft hover:text-terracotta hover:border-terracotta transition-all cursor-pointer"
            >
              Force Logout
            </button>
          )}
          {isAdmin && (
            <a
              href={`/login-as/${profile.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg px-3 py-1.5 text-[11px] font-semibold bg-espresso text-white hover:bg-espresso/80 transition-all"
            >
              Log In As ↗
            </a>
          )}
          <button
            onClick={onDeselect}
            className="rounded-lg px-3 py-1.5 text-[11px] font-semibold bg-parchment text-walnut border border-sand hover:bg-sand transition-all cursor-pointer"
          >
            Collapse
          </button>
        </div>
      </div>

      {/* Tab Strip */}
      <div className="flex border-b border-parchment px-6">
        {(["activity", "ratings"] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`py-3 px-4 text-[12px] font-semibold transition-colors cursor-pointer border-b-2 -mb-px ${
              activeTab === tab
                ? "border-terracotta text-terracotta"
                : "border-transparent text-bark hover:text-espresso"
            }`}
          >
            {tab === "activity" ? "Activity" : "Daily Ratings"}
          </button>
        ))}
      </div>

      {/* Daily Ratings Tab */}
      {activeTab === "ratings" && (
        <DailyRatingsPanel vaId={profile.id} isAdmin={isAdmin} timezone={timezone} />
      )}

      {/* Summary + Category Totals */}
      {activeTab === "activity" && <><div className="px-6 py-5 border-b border-parchment">
        {/* Row 1: Key Stats */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          <div className="rounded-lg bg-parchment/50 p-3 text-center">
            <div className={`text-lg font-bold ${status !== "away" ? "text-sage" : "text-espresso"}`}>
              {formatDuration(member.todayBillableMs)}
            </div>
            <div className="text-[9px] uppercase tracking-[0.5px] text-bark mt-0.5">Payroll Hours</div>
          </div>
          <div className="rounded-lg bg-parchment/50 p-3 text-center">
            <div className="text-lg font-bold text-espresso">{member.todayTaskCount}</div>
            <div className="text-[9px] uppercase tracking-[0.5px] text-bark mt-0.5">Total Tasks</div>
          </div>
          <div className="rounded-lg bg-parchment/50 p-3 text-center">
            <div className="text-lg font-bold text-espresso">{member.todayScreenshots}</div>
            <div className="text-[9px] uppercase tracking-[0.5px] text-bark mt-0.5">Screenshots</div>
          </div>
          {isAdmin && profile.pay_rate > 0 && (
            <div className="rounded-lg bg-parchment/50 p-3 text-center">
              <div className="text-lg font-bold text-sage">{formatCurrency(payable, profile.pay_currency)}</div>
              {normalizePayCurrency(profile.pay_currency) === "PHP" && phpPerUsd != null && (
                <div className="text-[10px] text-bark/70">≈ {formatPayMoney(payable / phpPerUsd, "USD")}</div>
              )}
              <div className="text-[9px] uppercase tracking-[0.5px] text-bark mt-0.5">Payable</div>
            </div>
          )}
        </div>

        {/* Row 2: Progress Status */}
        {(inProgressCount > 0 || completedCount > 0 || onHoldCount > 0) && (
          <div className="flex flex-wrap gap-2 mb-4">
            {inProgressCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1.5 text-[11px] font-semibold text-blue-600">
                <span className="w-2 h-2 rounded-full bg-blue-500" />
                {inProgressCount} In Progress
              </span>
            )}
            {completedCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-sage-soft px-3 py-1.5 text-[11px] font-semibold text-sage">
                <span className="w-2 h-2 rounded-full bg-sage" />
                {completedCount} Completed
              </span>
            )}
            {onHoldCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-soft px-3 py-1.5 text-[11px] font-semibold text-amber">
                <span className="w-2 h-2 rounded-full bg-amber" />
                {onHoldCount} On Hold
              </span>
            )}
          </div>
        )}

        {/* Row 3: Category Breakdown */}
        {(categoryTotals.length > 0 || submissionSummary.count > 0) && (
          <div className="mb-4">
            <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark mb-2">Category Breakdown</div>
            <div className="flex flex-wrap gap-2">
              {categoryTotals.map((cat) => (
                <div key={cat.label} className="flex items-center gap-1.5 rounded-lg bg-parchment/40 px-3 py-1.5">
                  <span className={`w-2 h-2 rounded-full ${cat.color}`} />
                  <span className="text-[11px] font-semibold text-espresso">{cat.label}</span>
                  <span className="text-[11px] text-bark">{formatDuration(cat.ms)}</span>
                </div>
              ))}

              {/* Submissions sit with the categories because that is the
                  question being asked of this row — where did the time go —
                  but they are a count first and hours second, and they split
                  by who reviews them, so the detail lives behind a toggle. */}
              {submissionSummary.count > 0 && (
                <button
                  onClick={() => setSubmissionsOpen((v) => !v)}
                  className="flex items-center gap-1.5 rounded-lg bg-parchment/40 px-3 py-1.5 hover:bg-parchment/70 transition-colors cursor-pointer"
                >
                  <span className="w-2 h-2 rounded-full bg-sky-500" />
                  <span className="text-[11px] font-semibold text-espresso">Submissions</span>
                  <span className="text-[11px] font-bold text-espresso">{submissionSummary.count}</span>
                  <span className="text-[11px] text-bark">{formatSubmissionTime(submissionSummary.ms)}</span>
                  <svg
                    width="8"
                    height="8"
                    viewBox="0 0 12 12"
                    className={`text-bark transition-transform ${submissionsOpen ? "rotate-90" : ""}`}
                  >
                    <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
            </div>

            {submissionsOpen && submissionSummary.count > 0 && (
              <div className="mt-2 rounded-lg border border-sand bg-parchment/20 p-3">
                {/* The two pills are the filter. Reviewing means working one
                    pile at a time, and a mixed list makes you sort it by eye
                    on every pass. Clicking the active one clears it. */}
                <div className="flex flex-wrap gap-2 mb-2">
                  {([
                    { key: "review" as const, label: "Review required", count: submissionSummary.reviewCount, ms: submissionSummary.reviewMs },
                    { key: "auto" as const, label: "Auto approved", count: submissionSummary.autoCount, ms: submissionSummary.autoMs },
                  ]).map((tab) => {
                    const active = submissionTab === tab.key;
                    return (
                      <button
                        key={tab.key}
                        onClick={() => setSubmissionTab(active ? "all" : tab.key)}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 border transition-colors cursor-pointer ${
                          active
                            ? "bg-terracotta-soft border-terracotta"
                            : "bg-white border-sand hover:bg-parchment/60"
                        }`}
                      >
                        <span className={`text-[11px] font-semibold ${active ? "text-terracotta" : "text-espresso"}`}>
                          {tab.label}
                        </span>
                        <span className={`text-[11px] font-bold ${active ? "text-terracotta" : "text-espresso"}`}>
                          {tab.count}
                        </span>
                        <span className={`text-[11px] ${active ? "text-terracotta/70" : "text-bark"}`}>
                          {formatSubmissionTime(tab.ms)}
                        </span>
                      </button>
                    );
                  })}
                  {submissionTab !== "all" && (
                    <button
                      onClick={() => setSubmissionTab("all")}
                      className="text-[10px] font-semibold text-bark hover:text-espresso transition-colors cursor-pointer"
                    >
                      Show all {submissionSummary.count}
                    </button>
                  )}
                </div>
                <div className="divide-y divide-sand/70 border-t border-sand/70">
                  {submissions
                    .filter((s) =>
                      submissionTab === "all"
                        ? true
                        : submissionTab === "auto"
                          ? s.autoApproved
                          : !s.autoApproved
                    )
                    .sort((a, b) => b.workStartDate.localeCompare(a.workStartDate))
                    .map((s) => (
                      <div key={s.id} className="flex items-center justify-between gap-2 py-1.5">
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.autoApproved ? "bg-sage" : "bg-sky-500"}`}
                            title={s.autoApproved ? "Auto approved" : "Review required"}
                          />
                          <span className="text-[11px] text-espresso truncate">
                            {s.taskDetail?.trim() || s.taskName || "Task"}
                          </span>
                          <RevisionBadge count={s.round} />
                        </div>
                        <div className="shrink-0 flex items-center gap-2 text-[10px] text-bark">
                          <span>{s.account || "—"}</span>
                          <span className="text-bark/40">&middot;</span>
                          <span>started {s.workStartDate.slice(5)}</span>
                          <span className="text-[11px] font-semibold text-espresso min-w-[42px] text-right">
                            {s.timeSource === "none" ? "—" : formatDuration(s.durationMs)}
                          </span>
                        </div>
                      </div>
                    ))}

                  {submissionTab === "review" && submissionSummary.reviewCount === 0 && (
                    <p className="py-2 text-[11px] italic text-stone">
                      Nothing waiting on a reviewer.
                    </p>
                  )}
                  {submissionTab === "auto" && submissionSummary.autoCount === 0 && (
                    <p className="py-2 text-[11px] italic text-stone">
                      Nothing was auto approved.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Row 3: Hours per Account */}
        {accountBreakdown.length > 0 && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark mb-2">Hours per Account</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {accountBreakdown.map(([account, ms]) => {
                const acctSubs = summarizeSubmissions(submissionsByAccount.get(account) ?? []);
                return (
                  <div key={account} className="rounded-lg bg-parchment/40 px-3 py-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] font-semibold text-espresso truncate mr-2">{account}</span>
                      <div className="text-right shrink-0">
                        <span className="text-[12px] font-bold text-espresso">{formatDuration(ms)}</span>
                        {isAdmin && profile.pay_rate > 0 && (
                          <span className="text-[10px] text-sage ml-2">
                            {formatCurrency(computePayable(ms, profile.pay_rate || 0, profile.pay_rate_type || "hourly"), profile.pay_currency)}
                          </span>
                        )}
                      </div>
                    </div>
                    {acctSubs.count > 0 && (
                      <div className="mt-1 flex items-center justify-between border-t border-sand/60 pt-1 text-[10px]">
                        <span className="text-bark">
                          <span className="text-sky-600 font-semibold">{acctSubs.reviewCount} review</span>
                          <span className="text-bark/40"> &middot; </span>
                          <span className="text-sage font-semibold">{acctSubs.autoCount} auto</span>
                        </span>
                        <span className="text-bark">
                          <span className="font-bold text-espresso">{acctSubs.count} submitted</span>
                          <span className="text-bark/40"> &middot; </span>
                          {formatSubmissionTime(acctSubs.ms)}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* The per-account rows split the submissions; this is the line
                that has to add up to the Category Breakdown chip. */}
            {submissionSummary.count > 0 && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sand bg-white px-3 py-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-walnut">
                  All accounts &middot; submissions
                </span>
                <span className="text-[11px] text-bark">
                  <span className="text-sky-600 font-semibold">
                    {submissionSummary.reviewCount} review {formatSubmissionTime(submissionSummary.reviewMs)}
                  </span>
                  <span className="text-bark/40"> &middot; </span>
                  <span className="text-sage font-semibold">
                    {submissionSummary.autoCount} auto {formatSubmissionTime(submissionSummary.autoMs)}
                  </span>
                  <span className="text-bark/40"> &middot; </span>
                  <span className="font-bold text-espresso">
                    {submissionSummary.count} total {formatSubmissionTime(submissionSummary.ms)}
                  </span>
                </span>
              </div>
            )}
          </div>
        )}

        {/* Row 4: Output-based summary + carry-over. The itemized list for
            this period now lives inside each day in Daily Breakdown below,
            sorted by submission time alongside that day's tasks — this is
            just the aggregate, plus anything from before the period that has
            no day here to attach to. Payable above stays time-log-only; this
            is visibility, not a second pay total. Unpaid only — a settled
            item belongs to paystub history, not this "what's still owed"
            overview. */}
        {(isAdmin && submittedCountOf(currentPeriodOutputItems) > 0) || carriedOverOutputItems.length > 0 ? (
          <div className="mt-4 space-y-2">
            {isAdmin && submittedCountOf(currentPeriodOutputItems) > 0 && (
              <div className="text-[11px] font-semibold text-amber">
                Projected (pending review): {formatCurrency(submittedTotal(currentPeriodOutputItems), profile.pay_currency)} across{" "}
                {submittedCountOf(currentPeriodOutputItems)} — see Daily Breakdown below
              </div>
            )}

            {carriedOverOutputItems.length > 0 && (
              <div>
                {!showCarriedOverOutput ? (
                  <button
                    onClick={() => setShowCarriedOverOutput(true)}
                    className="text-[11px] font-semibold text-terracotta hover:underline"
                  >
                    Include {carriedOverOutputItems.length} unpaid item{carriedOverOutputItems.length === 1 ? "" : "s"} from before this period
                  </button>
                ) : (
                  <>
                    <div className="flex items-center justify-between mb-2">
                      <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark">
                        Carried Over — Unpaid From Before This Period
                      </div>
                      <button
                        onClick={() => setShowCarriedOverOutput(false)}
                        className="text-[10px] font-semibold text-stone hover:text-espresso"
                      >
                        Hide
                      </button>
                    </div>
                    <div className="space-y-1.5">
                      {carriedOverOutputItems.map((item) => (
                        <OutputItemRow key={item.id} item={item} isAdmin={isAdmin} timezone={timezone} currency={profile.pay_currency} />
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* Expandable Daily Breakdown / Task Log */}
      <div className="px-6 py-5">
        <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark mb-3">
          {dailyBreakdown.length > 0 ? "Daily Breakdown" : `Task Log (${sortedLogs.length} entries)`}
        </div>

        {sortedLogs.length === 0 && dailyBreakdown.length === 0 ? (
          <div className="text-[13px] text-stone py-4">No tasks recorded in this period.</div>
        ) : dailyBreakdown.length > 0 ? (
          /* Multi-day: expandable date rows */
          <div className="space-y-2">
            {dailyBreakdown.map((day) => {
              const isExpanded = expandedDates.has(day.dateLabel);
              return (
                <div key={day.dateLabel} className="rounded-xl border border-sand overflow-hidden">
                  {/* Date header — clickable */}
                  <button
                    onClick={() => toggleDate(day.dateLabel)}
                    className="w-full flex items-center justify-between px-4 py-3 bg-parchment/30 hover:bg-parchment/60 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <span className="text-[9px] text-bark">{isExpanded ? "\u25BC" : "\u25B6"}</span>
                      <span className="text-[12px] font-bold text-terracotta min-w-[100px]">
                        {day.dateLabel}
                        {day.mood && <span className="ml-1.5" title={day.mood}>{moodEmoji[day.mood] || ""}</span>}
                      </span>
                      <span className="text-[11px] text-bark flex items-center gap-1">
                        {day.clockIn
                          ? day.clockIn.toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true })
                          : "\u2014"}
                        {" \u2192 "}
                        {day.hasActiveLog
                          ? "Still active"
                          : day.clockOut
                            ? <>
                                {day.clockOut.toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true })}
                                {day.clockOut.toLocaleDateString("en-CA", { timeZone: timezone }) !== day.isoDate && (
                                  <span className="text-[9px] font-semibold bg-amber-soft text-amber px-1 py-[1px] rounded">
                                    {day.clockOut.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: timezone })}
                                  </span>
                                )}
                              </>
                            : "\u2014"}
                      </span>
                    </div>
                    {/* Submissions for this day, in the empty middle of the
                        row. Dated by when the work started, so a piece begun
                        yesterday and handed in today counts yesterday — see
                        /api/team-submissions. */}
                    {(() => {
                      const daySubs = summarizeSubmissions(submissionsByDate.get(day.isoDate) ?? []);
                      if (daySubs.count === 0) {
                        // A day with nothing submitted says so. A blank space
                        // reads as missing data rather than as a zero.
                        return (
                          <div className="flex-1 flex items-center justify-center px-3">
                            <span className="text-[10px] text-stone">0 submitted</span>
                          </div>
                        );
                      }
                      return (
                        <div className="flex-1 flex items-center justify-center gap-2 px-3">
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-50 px-2.5 py-[3px] text-[10px] font-semibold text-sky-600 border border-sky-200">
                            <span className="w-1.5 h-1.5 rounded-full bg-sky-500" />
                            {daySubs.count} submitted
                            <span className="text-sky-600/60">&middot;</span>
                            {formatSubmissionTime(daySubs.ms)}
                          </span>
                          <span className="text-[10px] text-bark">
                            {daySubs.reviewCount > 0 && (
                              <span className="text-sky-600 font-semibold">{daySubs.reviewCount} review</span>
                            )}
                            {daySubs.reviewCount > 0 && daySubs.autoCount > 0 && (
                              <span className="text-bark/40"> &middot; </span>
                            )}
                            {daySubs.autoCount > 0 && (
                              <span className="text-sage font-semibold">{daySubs.autoCount} auto</span>
                            )}
                          </span>
                        </div>
                      );
                    })()}

                    <div className="flex items-center gap-2">
                      {/* Mini status badges */}
                      {day.dayInProgress > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-[2px] text-[9px] font-semibold text-blue-600">
                          <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />{day.dayInProgress}
                        </span>
                      )}
                      {day.dayCompleted > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sage-soft px-2 py-[2px] text-[9px] font-semibold text-sage">
                          <span className="w-1.5 h-1.5 rounded-full bg-sage" />{day.dayCompleted}
                        </span>
                      )}
                      {day.dayOnHold > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-[2px] text-[9px] font-semibold text-amber">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber" />{day.dayOnHold}
                        </span>
                      )}
                      {day.outputItems.length > 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-terracotta-soft px-2 py-[2px] text-[9px] font-semibold text-terracotta"
                          title="Output-based items touched this day"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-terracotta" />
                          {day.outputItems.length} output
                          {isAdmin && ` · ${formatCurrency(day.dayOutputTotal, profile.pay_currency)}`}
                        </span>
                      )}
                      <span className="text-[11px] text-bark">{day.taskCount} tasks</span>
                      <span className="text-[12px] font-bold text-espresso">{formatDuration(day.totalMs)}</span>
                      <span className="text-[10px] text-bark/70 flex items-center gap-1">
                        <span className="text-sage font-semibold">Billed: {formatDuration(day.billedMs)}</span>
                        <span className="text-bark/40">·</span>
                        <span className="text-clay-rose font-semibold">Personal: {formatDuration(day.personalMs)}</span>
                      </span>
                      {isAdmin && profile.pay_rate > 0 && (
                        <span className="text-[12px] font-semibold text-sage">{formatCurrency(day.dayPayable, profile.pay_currency)}</span>
                      )}
                    </div>
                  </button>

                  {/* Expanded: task list for this date, output-based items
                      alongside it — sorted by submission time among
                      themselves, same as the time-log entries above them. */}
                  {isExpanded && (
                    <div className="px-4 py-3 border-t border-sand bg-white space-y-3">
                      <DaySubmissionList
                        submissions={submissionsByDate.get(day.isoDate) ?? []}
                        timezone={timezone}
                      />
                      <TaskLogList logs={day.logs} showProgress timezone={timezone} />
                      {day.outputItems.length > 0 && (
                        <div>
                          <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark mb-1.5">
                            Output-Based Items
                          </div>
                          <div className="space-y-1.5">
                            {day.outputItems.map((item) => (
                              <OutputItemRow key={item.id} item={item} isAdmin={isAdmin} timezone={timezone} currency={profile.pay_currency} />
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          /* Today / single day: expandable single section */
          <div className="rounded-xl border border-sand overflow-hidden">
            <button
              onClick={() => toggleDate("today")}
              className="w-full flex items-center justify-between px-4 py-3 bg-parchment/30 hover:bg-parchment/60 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <span className="text-[9px] text-bark">{expandedDates.has("today") ? "\u25BC" : "\u25B6"}</span>
                <span className="text-[12px] font-bold text-terracotta">Today&apos;s Tasks</span>
              </div>
              <div className="flex items-center gap-2">
                {inProgressCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-[2px] text-[9px] font-semibold text-blue-600">
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />{inProgressCount}
                  </span>
                )}
                {completedCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-sage-soft px-2 py-[2px] text-[9px] font-semibold text-sage">
                    <span className="w-1.5 h-1.5 rounded-full bg-sage" />{completedCount}
                  </span>
                )}
                {onHoldCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-[2px] text-[9px] font-semibold text-amber">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber" />{onHoldCount}
                  </span>
                )}
                <span className="text-[11px] text-bark">{sortedLogs.length} entries</span>
                <span className="text-[12px] font-bold text-espresso">{formatDuration(member.todayHoursMs)}</span>
              </div>
            </button>
            {expandedDates.has("today") && (
              <div className="px-4 py-3 border-t border-sand bg-white max-h-[400px] overflow-y-auto space-y-3">
                <TaskLogList logs={sortedLogs} showProgress timezone={timezone} />
                {currentPeriodOutputItems.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-[0.5px] text-bark mb-1.5">
                      Output-Based Items
                    </div>
                    <div className="space-y-1.5">
                      {[...currentPeriodOutputItems]
                        .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime())
                        .map((item) => (
                          <OutputItemRow key={item.id} item={item} isAdmin={isAdmin} timezone={timezone} currency={profile.pay_currency} />
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </>}
    </div>
  );
}

/* ── Task Log List (shared between compact & expanded) ───── */

/**
 * A day's submissions, above that day's task log.
 *
 * Collapsed by default and written as plain lines rather than cards: this sits
 * inside an already-expanded day, and a stack of bordered boxes inside another
 * bordered box is three frames deep before any content shows up.
 */
function DaySubmissionList({ submissions, timezone }: { submissions: SubmissionStat[]; timezone: string }) {
  const [open, setOpen] = useState(false);
  if (submissions.length === 0) return null;

  const summary = summarizeSubmissions(submissions);

  return (
    <div className="mb-3">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.5px] text-bark hover:text-espresso transition-colors cursor-pointer"
      >
        <svg
          width="8"
          height="8"
          viewBox="0 0 12 12"
          className={`transition-transform ${open ? "rotate-90" : ""}`}
        >
          <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {summary.count} submitted &middot; {formatSubmissionTime(summary.ms)}
        <span className="font-normal normal-case text-stone">
          ({summary.reviewCount} review, {summary.autoCount} auto)
        </span>
      </button>

      {open && (
        <div className="mt-1.5 divide-y divide-sand/70 border-t border-sand/70">
          {submissions.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-2 py-1.5">
              <div className="min-w-0 flex items-center gap-1.5">
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.autoApproved ? "bg-sage" : "bg-sky-500"}`}
                  title={s.autoApproved ? "Auto approved" : "Review required"}
                />
                <span className="text-[11px] text-espresso truncate">
                  {s.taskDetail?.trim() || s.taskName || "Task"}
                </span>
                <RevisionBadge count={s.round} />
              </div>
              <div className="shrink-0 flex items-center gap-2 text-[10px] text-bark">
                <span>{s.account || "—"}</span>
                <span className="text-bark/40">&middot;</span>
                <span>
                  submitted{" "}
                  {new Date(s.submittedAt).toLocaleDateString("en-US", {
                    timeZone: timezone,
                    month: "short",
                    day: "numeric",
                  })}
                </span>
                <span className="text-[11px] font-semibold text-espresso min-w-[42px] text-right">
                  {s.timeSource === "none" ? "—" : formatDuration(s.durationMs)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TaskLogList({ logs, showProgress, timezone = "UTC" }: { logs: TimeLog[]; showProgress?: boolean; timezone?: string }) {
  const revisionByLogId = useRevisionByLogId(logs);
  const progressConfig: Record<string, { label: string; bg: string; text: string; dot: string }> = {
    in_progress: { label: "In Progress", bg: "bg-blue-50", text: "text-blue-600", dot: "bg-blue-500" },
    completed: { label: "Completed", bg: "bg-sage-soft", text: "text-sage", dot: "bg-sage" },
    on_hold: { label: "On Hold", bg: "bg-amber-soft", text: "text-amber", dot: "bg-amber" },
  };

  return (
    <div className="mt-2 space-y-1.5">
      {logs.map((log) => {
        const startTime = new Date(log.start_time).toLocaleTimeString("en-US", {
          timeZone: timezone,
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        });
        const logDateStr = new Date(log.start_time).toLocaleDateString("en-CA", { timeZone: timezone });
        const isNextDay = log.session_date && logDateStr !== log.session_date;
        // A "Clock Out" row is a zero-duration marker by design — its
        // end_time is a stamp of when the session closed, not a real
        // work interval, and can legitimately sit far from start_time (e.g.
        // set by a later cron/close pass touching an old marker). Falling
        // back to end_time - start_time for it turned a handful of these
        // into fake multi-hour entries that "bled" into the next day, even
        // though duration_ms was correctly 0 the whole time.
        const duration = log.duration_ms > 0
          ? formatDuration(log.duration_ms)
          : log.category === "Clock Out"
            ? formatDuration(0)
            : log.end_time
              ? formatDuration(new Date(log.end_time).getTime() - new Date(log.start_time).getTime())
              : "active";
        const isActive = !log.end_time;
        const progress = log.progress || (isActive ? "in_progress" : null);
        const pConfig = progress ? progressConfig[progress] : null;

        return (
          <div
            key={log.id}
            className={`flex items-start gap-2 py-2 px-2.5 rounded-lg ${
              isActive ? "bg-sage-soft/50 border border-sage/20" : "bg-parchment/30"
            }`}
          >
            <div className={`mt-1 w-1.5 h-1.5 rounded-full shrink-0 ${
              isBreakLike(log.category) ? "bg-stone" :
              log.category === "Personal" ? "bg-clay-rose" :
              log.category === "Planning" || log.category === "Sorting" || log.category === "Sorting Tasks" ? "bg-amber" :
              "bg-sage"
            }`} />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[12px] font-semibold text-espresso truncate">
                  {log.task_name}
                </span>
                <RevisionBadge count={revisionByLogId.get(log.id) ?? 0} />
                {showProgress && pConfig && !isBreakLike(log.category) && log.category !== "Clock In" && (
                  <span className={`inline-flex items-center gap-1 shrink-0 rounded-full px-2 py-[1px] text-[9px] font-semibold ${pConfig.bg} ${pConfig.text}`}>
                    <span className={`w-1 h-1 rounded-full ${pConfig.dot}`} />
                    {pConfig.label}
                  </span>
                )}
              </div>
              <div className="text-[10px] text-bark truncate">
                {[log.account, log.category].filter(Boolean).join(" \u00B7 ")}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className={`text-[11px] font-semibold ${isActive ? "text-sage" : "text-espresso"}`}>
                {duration}
              </div>
              <div className="text-[9px] text-stone flex items-center gap-1 justify-end">
                {startTime}
                {isNextDay && (
                  <span className="text-[8px] font-semibold bg-amber-soft text-amber px-1 py-[1px] rounded">
                    {new Date(log.start_time).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: timezone })}
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ── Time Allocation Bar ─────────────────────────────────── */

function TimeAllocationBar({ member }: { member: TeamMember }) {
  const totalMs = member.todayHoursMs + member.breakMs + member.personalMs || 1;

  return (
    <div className="px-5 pb-3">
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-parchment">
        {member.taskMs > 0 && (
          <div
            className="bg-sage"
            style={{ width: `${(member.taskMs / totalMs) * 100}%` }}
          />
        )}
        {member.sortingMs > 0 && (
          <div
            className="bg-amber"
            style={{ width: `${(member.sortingMs / totalMs) * 100}%` }}
          />
        )}
        {member.personalMs > 0 && (
          <div
            className="bg-clay-rose"
            style={{ width: `${(member.personalMs / totalMs) * 100}%` }}
          />
        )}
        {member.breakMs > 0 && (
          <div
            className="bg-stone"
            style={{ width: `${(member.breakMs / totalMs) * 100}%` }}
          />
        )}
      </div>
      <div className="mt-1.5 flex gap-3 text-[9px] text-bark">
        {member.taskMs > 0 && (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-sage" />
            Task {formatDuration(member.taskMs)}
          </span>
        )}
        {member.sortingMs > 0 && (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-amber" />
            Planning {formatDuration(member.sortingMs)}
          </span>
        )}
        {member.personalMs > 0 && (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-clay-rose" />
            Personal {formatDuration(member.personalMs)}
          </span>
        )}
        {member.breakMs > 0 && (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-stone" />
            Break {formatDuration(member.breakMs)}
          </span>
        )}
      </div>
    </div>
  );
}
