"use client";

import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { sumPayrollMs } from "@/lib/payrollHours";
import { useFilterPrefs } from "@/components/table/useFilterPrefs";
import type { TimeLog, Profile, TaskScreenshot } from "@/types/database";
import EditTimeLogModal from "@/components/EditTimeLogModal";
import CorrectionRequestModal from "@/components/CorrectionRequestModal";
import ScreenshotLightbox from "@/components/ScreenshotLightbox";
import ScreenshotMarkerModal from "@/components/ScreenshotMarkerModal";
import { ScreenshotTile } from "@/components/ScreenshotTile";
import { screenshotTileTitle, fetchScreenshotsForLogs, groupScreenshotsByLog } from "@/lib/screenshots";
import CSVUploadModal from "@/components/CSVUploadModal";
import TimeLogColumnFilter from "@/components/TimeLogColumnFilter";
import RevisionBadge from "@/components/RevisionBadge";
import { useRevisionByLogId } from "@/hooks/useRevisionByLogId";
import { shownInFilters } from "@/lib/filterVisibility";
import {
  formatDuration,
  formatDurationShort,
  formatTimeTZ,
  getTimezoneAbbr,
  getDayBoundsInTimezone,
  getMonthBoundsForDate,
  screenshotCaptureTime,
} from "@/lib/utils";
import ClientBadge from "@/components/ClientBadge";
import { useToast } from "@/contexts/ToastProvider";
import { useWorkPlace } from "@/hooks/useWorkPlace";
import { AGENCY_PLACE, filterToPlace, inPlace, peopleInPlace } from "@/lib/workPlace";
import { timeLogPlaceScope } from "@/lib/timeLogPlace";

/* ── Types ────────────────────────────────────────────────── */

type ViewMode = "day" | "week" | "month" | "custom";

type WeekDay = {
  dayName: string;
  date: number;
  fullDate: Date;
  billableMs: number;
  taskCount: number;
  isToday: boolean;
};

/* ── Helpers ──────────────────────────────────────────────── */


function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Convert a UTC timestamp to a YYYY-MM-DD date string in the given timezone */
function toDateInTz(utcTimestamp: string, tz: string): string {
  return new Date(utcTimestamp).toLocaleDateString("en-CA", { timeZone: tz });
}

/** Check if a UTC timestamp falls on a given date (YYYY-MM-DD) in the given timezone */
/**
 * The work day a log counts under: its shift date (session_date), the same day
 * the paystub, Team and Insights put it on — so a shift that runs past midnight
 * stays on the day it started everywhere. Falls back to the org-time start date.
 */
function logDay(l: { session_date?: string | null; start_time: string | null }, tz: string): string {
  return l.session_date || (l.start_time ? toDateInTz(l.start_time, tz) : "");
}

/** Get YYYY-MM-DD for a Date object in a given timezone */
function dateToDateStr(d: Date, tz: string): string {
  return d.toLocaleDateString("en-CA", { timeZone: tz });
}

/**
 * Create a Date that represents noon on a given YYYY-MM-DD in the given timezone.
 * Using noon avoids DST edge cases where midnight might not exist or shifts a day.
 */
function dateFromDateStr(dateStr: string, tz: string): Date {
  // Start with noon UTC on the given date
  const d = new Date(dateStr + "T12:00:00Z");
  // Adjust so that when converted to `tz`, it reads as the target date.
  // We check what date `d` appears as in `tz` and nudge by 24h if needed.
  const apparent = dateToDateStr(d, tz);
  if (apparent < dateStr) {
    d.setTime(d.getTime() + 24 * 60 * 60 * 1000);
  } else if (apparent > dateStr) {
    d.setTime(d.getTime() - 24 * 60 * 60 * 1000);
  }
  return d;
}

/**
 * Get the Monday of the week containing anchorDate, in the org timezone.
 * Returns an array of 7 YYYY-MM-DD strings (Mon–Sun) in the org timezone.
 */
function weekDaysInTz(anchorDate: Date, tz: string): string[] {
  // Get the anchor's date in the org timezone
  const anchorStr = dateToDateStr(anchorDate, tz);
  // Parse into year/month/day
  const [y, m, day] = anchorStr.split("-").map(Number);
  // Create a simple Date to determine day-of-week (use UTC to avoid local TZ issues)
  const temp = new Date(Date.UTC(y, m - 1, day));
  const dow = temp.getUTCDay(); // 0=Sun … 6=Sat
  // Calculate Monday offset
  const mondayOffset = dow === 0 ? -6 : 1 - dow;
  const mondayDate = day + mondayOffset;
  // Build 7 date strings
  const result: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.UTC(y, m - 1, mondayDate + i));
    const ds = d.toISOString().slice(0, 10); // YYYY-MM-DD
    result.push(ds);
  }
  return result;
}

function formatDateDisplay(d: Date, tz: string = "UTC"): string {
  return d.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: tz,
  });
}

function formatWeekDisplay(d: Date, tz: string = "UTC"): string {
  const dayStrs = weekDaysInTz(d, tz);
  const wsDate = dateFromDateStr(dayStrs[0], tz);
  const weDate = dateFromDateStr(dayStrs[6], tz);
  return `${wsDate.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })} \u2013 ${weDate.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: tz })}`;
}

function formatMonthDisplay(d: Date, tz = "UTC"): string {
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });
}

const DAY_NAMES_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const catColors: Record<string, string> = {
  Task: "bg-terracotta-soft text-terracotta",
  Communication: "bg-slate-blue-soft text-slate-blue",
  Message: "bg-slate-blue-soft text-slate-blue", // legacy
  Meeting: "bg-terracotta-soft text-terracotta", // legacy → maps to Collaboration color
  Planning: "bg-amber-soft text-amber",
  Sorting: "bg-amber-soft text-amber", // legacy
  "Sorting Tasks": "bg-amber-soft text-amber", // legacy
  Collaboration: "bg-terracotta-soft text-terracotta",
  Personal: "bg-parchment text-walnut",
  Break: "bg-amber-soft text-amber",
  "Clock Out": "bg-stone/10 text-stone",
};

/* ── Icons ────────────────────────────────────────────────── */

function PencilIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

/* ── Page Component ───────────────────────────────────────── */

// Full day off (times null) → "Time Off"; partial window → "Short Day (h–h)".
function formatTimeOffLabel(entry: { start_time: string | null; end_time: string | null } | undefined): string | null {
  if (!entry) return null;
  if (!entry.start_time || !entry.end_time) return "Time Off";
  const fmt = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    const p = h >= 12 ? "pm" : "am";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return m > 0 ? `${h12}:${String(m).padStart(2, "0")}${p}` : `${h12}${p}`;
  };
  return `Short Day (${fmt(entry.start_time)}–${fmt(entry.end_time)})`;
}

export default function TimeLogPage() {
  const [logs, setLogs] = useState<TimeLog[]>([]);
  const revisionByLogId = useRevisionByLogId(logs);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<ViewMode>("day");
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [expandedEntry, setExpandedEntry] = useState<number | null>(null);

  /* ── Custom date range state ──────────────────────────── */
  const [customStart, setCustomStart] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [customEnd, setCustomEnd] = useState<string>(() => new Date().toISOString().slice(0, 10));

  /* ── Role & user state ─────────────────────────────────── */
  const [currentUserId, setCurrentUserId] = useState("");
  const [role, setRole] = useState<string>("va");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedVA, setSelectedVA] = useState<string>(""); // "" = all
  // Approved time off (va_requests type=time_off): full day (times null) or a
  // partial "short day" window. Used to flag days when a single VA is in view.
  const [timeOff, setTimeOff] = useState<Array<{ user_id: string; start_date: string; end_date: string; start_time: string | null; end_time: string | null }>>([]);
  const [offOnly, setOffOnly] = useState(false); // show only Time Off / Short Day days

  // Persist the VA filter, off-only toggle, and view across visits (per user).
  // Column-value filters are intentionally left out — they reset on date-range
  // change by design (see below).
  type StoredTimelogFilters = { selectedVA?: string; offOnly?: boolean; viewMode?: ViewMode };
  const { ready: prefsReady, stored: storedFilters, persist: persistFilters } = useFilterPrefs<StoredTimelogFilters>("timelog", currentUserId || null);
  const prefsAppliedRef = useRef(false);

  useEffect(() => {
    if (!prefsReady || prefsAppliedRef.current) return;
    prefsAppliedRef.current = true;
    if (storedFilters) {
      if (storedFilters.selectedVA !== undefined) setSelectedVA(storedFilters.selectedVA);
      if (storedFilters.offOnly !== undefined) setOffOnly(storedFilters.offOnly);
      if (storedFilters.viewMode !== undefined) setViewMode(storedFilters.viewMode);
    }
  }, [prefsReady, storedFilters]);

  useEffect(() => {
    if (!prefsReady || !prefsAppliedRef.current) return;
    persistFilters({ selectedVA, offOnly, viewMode });
  }, [prefsReady, selectedVA, offOnly, viewMode, persistFilters]);

  /* ── Modal state ────────────────────────────────────────── */
  const [editingLog, setEditingLog] = useState<TimeLog | null>(null);
  const { showToast } = useToast();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [correctionLog, setCorrectionLog] = useState<TimeLog | null>(null);
  const [showCSVUpload, setShowCSVUpload] = useState(false);

  /* ── Edited log IDs (for "edited" indicator) ───────────── */
  const [editedLogIds, setEditedLogIds] = useState<Set<number>>(new Set());

  /* ── Org timezone ────────────────────────────────────────── */
  const [orgTimezone, setOrgTimezone] = useState<string>("UTC");

  /* ── Screenshots state (for admin/manager) ───────────────── */
  const [screenshots, setScreenshots] = useState<Record<number, TaskScreenshot[]>>({});
  const [signedUrls, setSignedUrls] = useState<Record<number, string>>({});
  const [lightboxUrls, setLightboxUrls] = useState<string[] | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [markerDetail, setMarkerDetail] = useState<TaskScreenshot | null>(null);

  /* ── Mood data ────────────────────────────────────────────── */
  const [moodData, setMoodData] = useState<Record<string, Record<string, string>>>({});
  // moodData: { [userId]: { [session_date]: mood } }

  /* ── Bulk select / delete state ──────────────────────────── */
  const [selectedLogIds, setSelectedLogIds] = useState<Set<number>>(new Set());
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);

  /* ── Column filters (Excel-style) ──────────────────────────── */
  type FilterColumn = "user" | "project" | "category" | "account";
  const [columnFilters, setColumnFilters] = useState<Record<FilterColumn, Set<string>>>({
    user: new Set(),
    project: new Set(),
    category: new Set(),
    account: new Set(),
  });

  /* ── Trash bin state ──────────────────────────────────────── */
  const [showTrash, setShowTrash] = useState(false);
  const [trashedLogs, setTrashedLogs] = useState<TimeLog[]>([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [selectedTrashIds, setSelectedTrashIds] = useState<Set<number>>(new Set());
  const [showPermDeleteConfirm, setShowPermDeleteConfirm] = useState(false);

  const [department, setDepartment] = useState<string | null>(null);
  const isITStaff = department?.trim().toUpperCase() === "IT";
  const isAdminOrManager = hasBroadAdminAccess({ role }) || isITStaff;
  // Only the place they're working in now ("Working for"): agency logs at
  // the agency, only that client team's logs and people on a client team.
  const workPlace = useWorkPlace();
  const placeProfiles = useMemo(
    () => peopleInPlace(profiles, workPlace.place, workPlace.peopleIds),
    [profiles, workPlace]
  );
  // Your OWN logs are the exception: they all show here together — agency and
  // every client team — so a VA's time stays in one place (Toni, 2026-12-21).
  // Same for an admin at the agency looking at ONE person: their whole day,
  // client teams included (2026-12-30 — Toni saw a 6h 25m day as 4h 09m).
  // Client work carries a ClientBadge. A team view still follows the place.
  const { logsPlace, pickerAllowed, personView } = timeLogPlaceScope({
    isAdminOrManager,
    selectedVA,
    currentUserId,
    place: workPlace.place,
  });

  // Those views can be narrowed to one place ("all" = every place, "agency",
  // or a client team's id) — easier to check one client's time. A team view
  // already follows "Working for", so it's ignored there.
  const [placeFilter, setPlaceFilter] = useState<string>("all");
  const activePlaceFilter = pickerAllowed ? placeFilter : "all";
  // A different person can have different places: start each one on "all".
  useEffect(() => {
    setPlaceFilter("all");
  }, [selectedVA]);
  // Coordinator sees every VA's time entries (rides on isAdminOrManager above)
  // but is view-only here — no editing, creating, or CSV-uploading entries.
  const canEditTimeLogs = isAdminOrManager && role !== "coordinator";

  /* ── Fetch current user & profiles ─────────────────────── */

  useEffect(() => {
    async function init() {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;
      setCurrentUserId(user.id);

      // Fetch own profile for role
      const { data: myProfile } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .single();

      if (myProfile) {
        setRole(myProfile.role || "va");
        setDepartment(myProfile.department ?? null);
      }

      // Fetch all profiles (for VA dropdown and edit modal)
      const { data: allProfiles } = await supabase
        .from("profiles")
        .select("*")
        .order("full_name");

      if (allProfiles) {
        setProfiles(allProfiles as Profile[]);
      }

      // Fetch org timezone
      const { data: orgSettings } = await supabase
        .from("organization_settings")
        .select("timezone")
        .limit(1)
        .single();

      if (orgSettings?.timezone) {
        setOrgTimezone(orgSettings.timezone);
      }
    }
    init();
  }, []);

  /* ── Date range ────────────────────────────────────────── */

  const { rangeStart, rangeEnd, displayLabel } = useMemo(() => {
    if (viewMode === "day") {
      const { start: dayStart, end: dayEnd } = getDayBoundsInTimezone(anchorDate, orgTimezone);
      return {
        rangeStart: new Date(dayStart),
        rangeEnd: new Date(dayEnd),
        displayLabel: formatDateDisplay(anchorDate, orgTimezone),
      };
    } else if (viewMode === "week") {
      // Use timezone-aware week boundaries
      const dayStrs = weekDaysInTz(anchorDate, orgTimezone);
      return {
        rangeStart: dateFromDateStr(dayStrs[0], orgTimezone),
        rangeEnd: dateFromDateStr(dayStrs[6], orgTimezone),
        displayLabel: formatWeekDisplay(anchorDate, orgTimezone),
      };
    } else if (viewMode === "custom") {
      const cs = new Date(customStart + "T00:00:00");
      const ce = new Date(customEnd + "T23:59:59.999");
      const startLabel = cs.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: orgTimezone });
      const endLabel = ce.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: orgTimezone });
      return {
        rangeStart: cs,
        rangeEnd: ce,
        displayLabel: `${startLabel} \u2013 ${endLabel}`,
      };
    } else {
      const { start: monthStart, end: monthEnd } = getMonthBoundsForDate(anchorDate, orgTimezone);
      return {
        rangeStart: new Date(monthStart),
        rangeEnd: new Date(monthEnd),
        displayLabel: formatMonthDisplay(anchorDate, orgTimezone),
      };
    }
  }, [viewMode, anchorDate, customStart, customEnd, orgTimezone]);

  // The same range as work days (YYYY-MM-DD), which is how logs are fetched and
  // filtered — by shift date, not by when each entry happened to start.
  const { fromDay, toDay } = useMemo(() => {
    if (viewMode === "day") {
      const d = dateToDateStr(anchorDate, orgTimezone);
      return { fromDay: d, toDay: d };
    }
    if (viewMode === "week") {
      const dayStrs = weekDaysInTz(anchorDate, orgTimezone);
      return { fromDay: dayStrs[0], toDay: dayStrs[6] };
    }
    if (viewMode === "custom") return { fromDay: customStart, toDay: customEnd };
    return { fromDay: dateToDateStr(rangeStart, orgTimezone), toDay: dateToDateStr(rangeEnd, orgTimezone) };
  }, [viewMode, anchorDate, customStart, customEnd, rangeStart, rangeEnd, orgTimezone]);

  /* ── Fetch data ────────────────────────────────────────── */

  const fetchLogs = useCallback(async () => {
    // Wait until we know who's signed in — a VA's query filters on their own
    // id, and running it first sent user_id=eq.(blank), which the database
    // rejects (400). The effect below re-runs once the id arrives.
    if (!currentUserId || !workPlace.ready) return;
    setLoading(true);
    const supabase = createClient();

    // By shift date, like the paystub. Day view still fetches its whole week
    // for the week overview cards.
    let fetchFrom = fromDay;
    let fetchTo = toDay;
    if (viewMode === "day") {
      const dayStrs = weekDaysInTz(anchorDate, orgTimezone);
      fetchFrom = dayStrs[0];
      fetchTo = dayStrs[6];
    }

    let query = filterToPlace(supabase.from("time_logs").select("*"), logsPlace)
      .is("deleted_at", null)
      .gte("session_date", fetchFrom)
      .lte("session_date", fetchTo)
      .order("start_time", { ascending: false });

    // VA: show only own entries; Admin/manager: optional VA filter
    if (!isAdminOrManager) {
      query = query.eq("user_id", currentUserId);
    } else if (selectedVA) {
      query = query.eq("user_id", selectedVA);
    }

    const { data } = await query;
    const fetchedLogs = (data ?? []) as TimeLog[];
    setLogs(fetchedLogs);

    // Fetch screenshots for all users
    if (fetchedLogs.length > 0) {
      const logIds = fetchedLogs.map((l) => l.id);
      // A raw unbounded select() here silently hit Supabase's 1000-row cap on a
      // busy multi-VA day and returned the oldest rows, cutting off screenshots
      // for anyone's later entries — see fetchScreenshotsForLogs for why this
      // paginated helper exists instead of querying task_screenshots directly.
      const ssData = await fetchScreenshotsForLogs(supabase, logIds);
      if (ssData) {
        const grouped = groupScreenshotsByLog(ssData);
        setScreenshots(grouped);
      }
    }

    // Fetch mood data from mood_logs for the date range
    {
      let moodStartDate: Date;
      let moodEndDate: Date;
      if (viewMode === "day") {
        const dayStrs = weekDaysInTz(anchorDate, orgTimezone);
        moodStartDate = dateFromDateStr(dayStrs[0], orgTimezone);
        moodEndDate = dateFromDateStr(dayStrs[6], orgTimezone);
      } else {
        moodStartDate = rangeStart;
        moodEndDate = rangeEnd;
      }
      const moodStart = dateToDateStr(moodStartDate, orgTimezone);
      const moodEnd = dateToDateStr(moodEndDate, orgTimezone);

      let moodQuery = supabase
        .from("mood_logs")
        .select("user_id, session_date, mood")
        .gte("session_date", moodStart)
        .lte("session_date", moodEnd);

      if (!isAdminOrManager) {
        const { data: { user } } = await supabase.auth.getUser();
        if (user) moodQuery = moodQuery.eq("user_id", user.id);
      } else if (selectedVA) {
        moodQuery = moodQuery.eq("user_id", selectedVA);
      }

      const { data: moodRows } = await moodQuery;
      if (moodRows) {
        const grouped: Record<string, Record<string, string>> = {};
        (moodRows as { user_id: string; session_date: string; mood: string }[]).forEach((row) => {
          if (!grouped[row.user_id]) grouped[row.user_id] = {};
          grouped[row.user_id][row.session_date] = row.mood;
        });
        setMoodData(grouped);
      }
    }

    setLoading(false);
  }, [viewMode, anchorDate, rangeStart, rangeEnd, fromDay, toDay, isAdminOrManager, selectedVA, currentUserId, workPlace, logsPlace]);

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  /* ── Fetch trash ────────────────────────────────────────── */

  const fetchTrash = useCallback(async () => {
    setTrashLoading(true);
    const supabase = createClient();
    let query = filterToPlace(supabase.from("time_logs").select("*"), logsPlace)
      .not("deleted_at", "is", null)
      .order("deleted_at", { ascending: false });

    if (!isAdminOrManager) {
      query = query.eq("user_id", currentUserId);
    } else if (selectedVA) {
      query = query.eq("user_id", selectedVA);
    }

    const { data } = await query;
    setTrashedLogs((data ?? []) as TimeLog[]);
    setTrashLoading(false);
  }, [isAdminOrManager, selectedVA, currentUserId, logsPlace]);

  useEffect(() => {
    if (showTrash) fetchTrash();
  }, [showTrash, fetchTrash]);

  /* ── Load edited log IDs ────────────────────────────────── */

  useEffect(() => {
    async function loadEditedIds() {
      const supabase = createClient();
      const { data } = await supabase
        .from("time_log_edits")
        .select("log_id");
      if (data) {
        const ids = new Set(data.map((d: { log_id: number }) => d.log_id));
        setEditedLogIds(ids);
      }
    }
    loadEditedIds();
  }, [logs]);

  /* ── Generate signed URLs for screenshots ─────────────── */

  useEffect(() => {
    const allScreenshots: TaskScreenshot[] = [];
    Object.values(screenshots).forEach((arr) => allScreenshots.push(...arr));
    if (allScreenshots.length === 0) return;

    // Markers (screenshot_type "failed") never have an image — drive_file_id
    // is always null for one, by design. Without this exclusion every marker
    // on the page fell into the Supabase Storage fallback below, which
    // targets a "screenshots" bucket that doesn't exist. On a busy day with
    // many markers, that queued dozens of doomed calls ahead of the real
    // screenshots' URLs in the one batched loop below — and since state only
    // committed once, at the very end, real screenshots that resolved
    // instantly stayed invisible until every marker's guaranteed-failing call
    // finished too.
    const missing = allScreenshots.filter((s) => !signedUrls[s.id] && s.screenshot_type !== "failed");
    if (missing.length === 0) return;

    async function generateUrls() {
      const supabase = createClient();
      // Tracked separately and merged via a functional update at the end,
      // rather than overwriting signedUrls from a snapshot this closure
      // captured — the same fix as the Admin gallery's equivalent effect,
      // applied here for the same reason: a second run (e.g. from paging to
      // another day) must not erase what an earlier run already resolved.
      const resolved: Record<number, string> = {};

      // Screenshots already synced to Drive — use public Drive URL (no Supabase hit)
      const driveReady = missing.filter((s) => s.drive_file_id);
      driveReady.forEach((ss) => {
        resolved[ss.id] = `/api/drive-image?id=${ss.drive_file_id}`;
      });

      // Legacy rows predating the Drive-only migration — fall back to Supabase signed URL
      const needSigned = missing.filter((s) => !s.drive_file_id);
      for (let i = 0; i < needSigned.length; i += 20) {
        const batch = needSigned.slice(i, i + 20);
        const results = await Promise.all(
          batch.map(async (ss) => {
            const { data } = await supabase.storage
              .from("screenshots")
              .createSignedUrl(ss.storage_path, 3600);
            return { id: ss.id, url: data?.signedUrl || "" };
          })
        );
        results.forEach((r) => {
          if (r.url) resolved[r.id] = r.url;
        });
      }
      setSignedUrls((prev) => ({ ...prev, ...resolved }));
    }
    generateUrls();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screenshots, isAdminOrManager]);

  /* ── Navigation ────────────────────────────────────────── */

  function navigatePrev() {
    if (viewMode === "custom") return; // no arrow nav in custom mode
    setAnchorDate((prev) => {
      const d = new Date(prev);
      if (viewMode === "day") d.setDate(d.getDate() - 1);
      else if (viewMode === "week") d.setDate(d.getDate() - 7);
      else d.setMonth(d.getMonth() - 1);
      return d;
    });
  }

  function navigateNext() {
    if (viewMode === "custom") return; // no arrow nav in custom mode
    setAnchorDate((prev) => {
      const d = new Date(prev);
      if (viewMode === "day") d.setDate(d.getDate() + 1);
      else if (viewMode === "week") d.setDate(d.getDate() + 7);
      else d.setMonth(d.getMonth() + 1);
      return d;
    });
  }

  function goToToday() {
    setAnchorDate(new Date());
  }

  /* ── Place picker (your own logs only) ─────────────────── */

  // Every place you can work for, plus any client team found in these logs
  // that you're no longer on (named after the log's account).
  const placeOptions = useMemo(() => {
    const byKey = new Map<string, string>();
    // Someone else's log: only the places they have time in (the agency name
    // still comes from your own list). Your own: every place you work for.
    for (const o of workPlace.options) {
      if (personView && o.id !== null) continue;
      if (personView && !logs.some((l) => !l.organization_id)) continue;
      byKey.set(o.id ?? "agency", o.name);
    }
    for (const l of logs) {
      if (l.organization_id && !byKey.has(l.organization_id)) byKey.set(l.organization_id, l.account || "Client");
      if (!l.organization_id && !byKey.has("agency")) byKey.set("agency", "Agency");
    }
    return Array.from(byKey, ([value, label]) => ({ value, label }));
  }, [workPlace.options, logs, personView]);

  const placeLogs = useMemo(() => {
    if (activePlaceFilter === "all") return logs;
    const place = activePlaceFilter === "agency" ? AGENCY_PLACE : { agency: false, orgId: activePlaceFilter };
    return logs.filter((l) => inPlace(place, l.organization_id));
  }, [logs, activePlaceFilter]);

  /* ── Week overview data ────────────────────────────────── */

  const weekDays: WeekDay[] = useMemo(() => {
    const todayStr = dateToDateStr(new Date(), orgTimezone);
    const dayStrs = weekDaysInTz(anchorDate, orgTimezone); // 7 YYYY-MM-DD strings Mon–Sun
    return DAY_NAMES_SHORT.map((name, i) => {
      const dStr = dayStrs[i];
      const dateNum = parseInt(dStr.split("-")[2], 10); // day-of-month from TZ-aware string
      const fullDate = dateFromDateStr(dStr, orgTimezone); // Date object that maps to this date in TZ
      const dayLogs = placeLogs.filter((l) => l.start_time && logDay(l, orgTimezone) === dStr);
      // The day's paid hours by the paystub's own rule (lib/payrollHours),
      // so this card reads the same as that day's line on the paystub and Team.
      const billableMs = sumPayrollMs(dayLogs, null);
      return {
        dayName: name,
        date: dateNum,
        fullDate,
        billableMs,
        taskCount: dayLogs.length,
        isToday: dStr === todayStr,
      };
    });
  }, [placeLogs, anchorDate, orgTimezone]);

  /* ── Filtered entries for current view ─────────────────── */

  const filteredLogs = useMemo(() => {
    // Every view filters by shift date, so a day here totals what the paystub
    // pays for that day.
    return placeLogs.filter((l) => {
      if (!l.start_time) return false;
      const day = logDay(l, orgTimezone);
      return day >= fromDay && day <= toDay;
    });
  }, [placeLogs, fromDay, toDay, orgTimezone]);

  /* ── Reset column filters when the date range changes ──── */

  useEffect(() => {
    setColumnFilters({
      user: new Set(),
      project: new Set(),
      category: new Set(),
      account: new Set(),
    });
  }, [viewMode, anchorDate, customStart, customEnd]);

  /* ── Unique column values for filter dropdowns ──────────── */

  const columnOptions = useMemo(() => {
    const userSet = new Set<string>();
    const projectSet = new Set<string>();
    const categorySet = new Set<string>();
    const accountSet = new Set<string>();
    filteredLogs.forEach((l) => {
      const userLabel = l.full_name || l.username;
      if (userLabel) userSet.add(userLabel);
      if (l.project) projectSet.add(l.project);
      if (l.category) categorySet.add(l.category);
      if (l.account) accountSet.add(l.account);
    });
    return {
      user: Array.from(userSet).sort(),
      project: Array.from(projectSet).sort(),
      category: Array.from(categorySet).sort(),
      account: Array.from(accountSet).sort(),
    };
  }, [filteredLogs]);

  /* ── Apply column filters ────────────────────────────────── */

  const columnFilteredLogs = useMemo(() => {
    return filteredLogs.filter((l) => {
      const userLabel = l.full_name || l.username || "";
      if (columnFilters.user.size > 0 && !columnFilters.user.has(userLabel)) return false;
      if (columnFilters.project.size > 0 && !columnFilters.project.has(l.project || "")) return false;
      if (columnFilters.category.size > 0 && !columnFilters.category.has(l.category || "")) return false;
      if (columnFilters.account.size > 0 && !columnFilters.account.has(l.account || "")) return false;
      return true;
    });
  }, [filteredLogs, columnFilters]);

  /* ── Group logs by day (for week/month view) ───────────── */

  const logsByDay = useMemo(() => {
    const grouped: Record<string, TimeLog[]> = {};
    columnFilteredLogs.forEach((l) => {
      if (!l.start_time) return;
      // Group by session_date (the day the session started) so that cross-midnight
      // entries (e.g. clock-out at 12:51 AM) stay under the clock-in day.
      const key = logDay(l, orgTimezone);
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(l);
    });
    return grouped;
  }, [columnFilteredLogs, orgTimezone]);

  /* ── Day summary stats (dynamic categories + type/status) ──── */

  const computeSummary = useCallback((logs: TimeLog[]) => {
    let totalMs = 0;
    let billableMs = 0;
    let personalMs = 0;
    let wizardMs = 0;
    let fixedCount = 0;
    let hourlyCount = 0;
    let inProgressCount = 0;
    let completedCount = 0;
    let onHoldCount = 0;
    const categoryMs: Record<string, number> = {};

    const BREAK_EXCLUSION_DAY = "2026-07-06";
    logs.forEach((l) => {
      totalMs += l.duration_ms || 0;
      // On/after July 6, breaks are never billable for any VA regardless of the flag
      const logDate = l.start_time ? l.start_time.slice(0, 10) : "";
      const breakExcluded = l.category === "Break" && logDate >= BREAK_EXCLUSION_DAY;
      if (l.billable && !breakExcluded) billableMs += l.duration_ms || 0;
      wizardMs += l.form_fill_ms || 0;

      const rawCat = l.category || "Other";
      const cat = rawCat === "Sorting Tasks" || rawCat === "Sorting" ? "Planning"
        : rawCat === "Message" ? "Communication"
        : rawCat === "Meeting" ? "Collaboration"
        : rawCat;
      categoryMs[cat] = (categoryMs[cat] || 0) + (l.duration_ms || 0);

      if (cat.toLowerCase() === "personal") {
        personalMs += l.duration_ms || 0;
      }

      // Fixed vs hourly
      if (l.billing_type === "fixed") fixedCount++;
      else hourlyCount++;

      // Progress status
      if (l.progress === "in_progress") inProgressCount++;
      else if (l.progress === "completed") completedCount++;
      else if (l.progress === "on_hold") onHoldCount++;
    });

    const entryCount = logs.length;

    // Build sorted category entries (alphabetical, Personal last)
    const categories = Object.entries(categoryMs)
      .filter(([, ms]) => ms > 0)
      .sort(([a], [b]) => {
        if (a.toLowerCase() === "personal") return 1;
        if (b.toLowerCase() === "personal") return -1;
        return a.localeCompare(b);
      })
      .map(([name, ms]) => ({ name, formatted: formatDuration(ms) }));

    return { totalMs, billableMs, wizardMs, entryCount, categories, fixedCount, hourlyCount, inProgressCount, completedCount, onHoldCount };
  }, []);

  const daySummary = useMemo(() => computeSummary(filteredLogs), [computeSummary, filteredLogs]);

  /* ── Mood summary for footer ────────────────────────────── */

  const moodSummary = useMemo(() => {
    const moodEmoji: Record<string, string> = { bad: "\uD83D\uDE1E", neutral: "\uD83D\uDE10", good: "\uD83D\uDE0A" };
    const allMoods: string[] = [];

    // Collect all moods from moodData for the current date range
    Object.values(moodData).forEach((dateMap) => {
      Object.entries(dateMap).forEach(([dateStr]) => {
        const d = new Date(dateStr + "T12:00:00");
        if (d >= rangeStart && d <= rangeEnd) {
          allMoods.push(dateMap[dateStr]);
        }
      });
    });

    if (allMoods.length === 0) return null;

    // If single VA selected (or VA viewing own data): show the emoji directly
    const userIds = Object.keys(moodData);
    if (userIds.length === 1) {
      // Single user — show latest mood emoji
      const latestMood = allMoods[allMoods.length - 1];
      return { type: "single" as const, emoji: moodEmoji[latestMood] || "", mood: latestMood };
    }

    // Multiple VAs — show count per mood
    const counts: Record<string, number> = {};
    allMoods.forEach((m) => { counts[m] = (counts[m] || 0) + 1; });
    const parts = (["good", "neutral", "bad"] as string[])
      .filter((m) => counts[m])
      .map((m) => `${counts[m]} ${moodEmoji[m]}`);
    return { type: "multi" as const, display: parts.join("  ") };
  }, [moodData, rangeStart, rangeEnd]);

  /* ── Export CSV ─────────────────────────────────────────── */

  function exportCSV() {
    const header = [
      "Date",
      "Start",
      "End",
      "Duration (min)",
      "Task",
      "Category",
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
        l.task_name || "",
        l.category || "",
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
    link.download = `MinuteFlow-TimeLog-${rangeStart.toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  /* ── Modal handlers ─────────────────────────────────────── */

  const handleModalSaved = () => {
    setEditingLog(null);
    setShowCreateModal(false);
    setCorrectionLog(null);
    fetchLogs();
  };

  /* ── Bulk select helpers ────────────────────────────────── */

  const selectableLogIds = useMemo(
    () => filteredLogs.map((l) => l.id),
    [filteredLogs]
  );

  const allSelected =
    selectableLogIds.length > 0 &&
    selectableLogIds.every((id) => selectedLogIds.has(id));

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedLogIds(new Set());
    } else {
      setSelectedLogIds(new Set(selectableLogIds));
    }
  };

  const toggleSelectLog = (id: number) => {
    setSelectedLogIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBulkDelete = async () => {
    const supabase = createClient();
    const idsToDelete = Array.from(selectedLogIds);
    const { error } = await supabase
      .from("time_logs")
      .update({ deleted_at: new Date().toISOString() })
      .in("id", idsToDelete);
    if (error) {
      showToast("error", "Move to trash failed: " + error.message);
      return;
    }
    setSelectedLogIds(new Set());
    setShowBulkDeleteConfirm(false);
    showToast("success", `${idsToDelete.length} ${idsToDelete.length === 1 ? "entry" : "entries"} moved to Trash`);
    fetchLogs();
  };

  /* ── Trash helpers ───────────────────────────────────────── */

  const toggleSelectTrash = (id: number) => {
    setSelectedTrashIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRestoreSelected = async () => {
    const supabase = createClient();
    const ids = Array.from(selectedTrashIds);
    const { error } = await supabase
      .from("time_logs")
      .update({ deleted_at: null })
      .in("id", ids);
    if (error) { showToast("error", "Restore failed: " + error.message); return; }
    showToast("success", `${ids.length} ${ids.length === 1 ? "entry" : "entries"} restored`);
    setSelectedTrashIds(new Set());
    fetchTrash();
    fetchLogs();
  };

  const handlePermanentDelete = async () => {
    const supabase = createClient();
    const ids = Array.from(selectedTrashIds);
    const { error } = await supabase
      .from("time_logs")
      .delete()
      .in("id", ids);
    if (error) { showToast("error", "Permanent delete failed: " + error.message); return; }
    showToast("success", `${ids.length} ${ids.length === 1 ? "entry" : "entries"} permanently deleted`);
    setSelectedTrashIds(new Set());
    setShowPermDeleteConfirm(false);
    fetchTrash();
  };

  /* ── Build flat item list for table ─────────────────────── */

  type DaySummary = ReturnType<typeof computeSummary>;

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/va-requests", { cache: "no-store" });
        const data = await res.json();
        const approved = (data.requests ?? [])
          .filter((r: { type: string; status: string; start_date: string | null }) => r.type === "time_off" && r.status === "approved" && r.start_date)
          .map((r: { user_id: string; start_date: string; end_date: string | null; start_time: string | null; end_time: string | null }) => ({
            user_id: r.user_id,
            start_date: r.start_date,
            end_date: r.end_date || r.start_date,
            start_time: r.start_time ?? null,
            end_time: r.end_time ?? null,
          }));
        setTimeOff(approved);
      } catch {
        setTimeOff([]);
      }
    })();
  }, []);

  // The single VA currently in view (explicit VA filter, or self for a VA).
  const singleViewedUserId = selectedVA || (role === "va" ? currentUserId : "");
  const timeOffOn = useCallback(
    (userId: string, dateKey: string) =>
      userId ? timeOff.find((t) => t.user_id === userId && dateKey >= t.start_date && dateKey <= t.end_date) : undefined,
    [timeOff]
  );

  type TableItem =
    | { _type: "header"; dateKey: string; dayLabel: string; dayTotalMs: number; summary: DaySummary; timeOff: string | null }
    | { _type: "log"; log: TimeLog };

  const tableItems: TableItem[] = useMemo(() => {
    if (viewMode !== "day") {
      // Days that have logs, plus (when one VA is in view) their full-day off
      // days that have no logs at all — so an entirely-off day still shows.
      const dateKeys = new Set(Object.keys(logsByDay));
      if (singleViewedUserId) {
        const cursor = new Date(rangeStart);
        while (cursor <= rangeEnd) {
          const key = dateToDateStr(cursor, orgTimezone);
          const off = timeOffOn(singleViewedUserId, key);
          if (off && !off.start_time && !off.end_time) dateKeys.add(key);
          cursor.setDate(cursor.getDate() + 1);
        }
      }
      let keys = Array.from(dateKeys);
      if (offOnly) keys = keys.filter((k) => Boolean(timeOffOn(singleViewedUserId, k)));
      return keys
        .sort((a, b) => b.localeCompare(a))
        .flatMap((dateKey) => {
          const dayLogs = logsByDay[dateKey] ?? [];
          const d = new Date(dateKey + "T12:00:00Z");
          const dayLabel = d.toLocaleDateString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            timeZone: orgTimezone,
          });
          const dayTotalMs = dayLogs.reduce((sum, l) => sum + (l.duration_ms || 0), 0);
          const sortedDayLogs = [...dayLogs].sort(
            (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
          );
          const summary = computeSummary(dayLogs);
          const timeOffLabel = formatTimeOffLabel(timeOffOn(singleViewedUserId, dateKey));
          return [
            { _type: "header" as const, dateKey, dayLabel, dayTotalMs, summary, timeOff: timeOffLabel },
            ...sortedDayLogs.map((l) => ({ _type: "log" as const, log: l })),
          ];
        });
    }
    // Day view: sort chronologically (oldest first) so the timeline reads top-to-bottom
    return [...columnFilteredLogs]
      .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())
      .map((l) => ({ _type: "log" as const, log: l }));
  }, [viewMode, logsByDay, columnFilteredLogs, computeSummary, singleViewedUserId, rangeStart, rangeEnd, orgTimezone, timeOffOn, offOnly]);

  /* ── Render ────────────────────────────────────────────── */

  return (
    <>
      {/* Page Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">
            Time Log
          </h1>
          <p className="mt-0.5 text-[13px] text-bark">
            {isAdminOrManager ? "Team time entries" : "Your personal time entries"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* VA Filter (admin/manager only) */}
          {isAdminOrManager && (
            <select
              value={selectedVA}
              onChange={(e) => setSelectedVA(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-2 text-[13px] text-espresso outline-none transition-colors focus:border-terracotta"
            >
              <option value="">All VAs</option>
              {placeProfiles.filter((p) => p.is_active !== false && shownInFilters(p)).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.full_name}
                </option>
              ))}
            </select>
          )}
          {viewMode !== "day" && singleViewedUserId && (
            <button
              onClick={() => setOffOnly((v) => !v)}
              className={`rounded-lg border px-3 py-2 text-[13px] font-semibold transition-colors ${
                offOnly ? "border-terracotta/40 bg-terracotta-soft text-terracotta" : "border-sand bg-white text-stone hover:bg-parchment"
              }`}
            >
              Off / Short only
            </button>
          )}
          <button
            onClick={exportCSV}
            className="rounded-lg bg-parchment px-4 py-2 text-[13px] font-semibold text-walnut border border-sand transition-all hover:bg-sand hover:text-espresso"
          >
            Export CSV
          </button>
          {selectedLogIds.size > 0 && (
            <button
              onClick={() => setShowBulkDeleteConfirm(true)}
              className="rounded-lg border border-red-400 bg-white px-4 py-2 text-[13px] font-semibold text-red-500 transition-all hover:bg-red-500 hover:text-white"
            >
              🗑 Move to Trash ({selectedLogIds.size})
            </button>
          )}
          <button
            onClick={() => { setShowTrash((v) => !v); setSelectedTrashIds(new Set()); }}
            className={`rounded-lg border px-4 py-2 text-[13px] font-semibold transition-all ${showTrash ? "border-red-400 bg-red-500 text-white" : "border-sand bg-white text-walnut hover:border-red-400 hover:text-red-500"}`}
          >
            🗑 Trash
          </button>
          {canEditTimeLogs && (
            <>
              <button
                onClick={() => setShowCSVUpload(true)}
                className="rounded-lg border border-terracotta bg-white px-4 py-2 text-[13px] font-semibold text-terracotta transition-all hover:bg-terracotta hover:text-white"
              >
                ↑ Upload CSV
              </button>
              <button
                onClick={() => setShowCreateModal(true)}
                className="rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840]"
              >
                + Add Time Entry
              </button>
            </>
          )}
        </div>
      </div>

      {/* ── Trash View ──────────────────────────────────────── */}
      {showTrash && (
        <div>
          <div className="mb-4 flex items-center gap-3">
            <h2 className="font-serif text-lg font-bold text-espresso">🗑 Trash</h2>
            <span className="text-[12px] text-bark">{trashedLogs.length} deleted {trashedLogs.length === 1 ? "entry" : "entries"}</span>
            <div className="ml-auto flex gap-2">
              {selectedTrashIds.size > 0 && (
                <>
                  <button
                    onClick={handleRestoreSelected}
                    className="rounded-lg border border-sage bg-white px-4 py-2 text-[13px] font-semibold text-sage transition-all hover:bg-sage hover:text-white"
                  >
                    ↩ Restore ({selectedTrashIds.size})
                  </button>
                  <button
                    onClick={() => setShowPermDeleteConfirm(true)}
                    className="rounded-lg border border-red-500 bg-white px-4 py-2 text-[13px] font-semibold text-red-500 transition-all hover:bg-red-500 hover:text-white"
                  >
                    Delete Forever ({selectedTrashIds.size})
                  </button>
                </>
              )}
            </div>
          </div>

          {trashLoading ? (
            <div className="h-40 animate-pulse rounded-xl border border-sand bg-white" />
          ) : trashedLogs.length === 0 ? (
            <div className="rounded-xl border border-sand bg-white px-5 py-12 text-center">
              <p className="text-sm text-bark">Trash is empty</p>
            </div>
          ) : (
            <div className="rounded-xl border border-sand bg-white">
              <div className="overflow-x-auto">
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/60">
                      <th className="w-8 px-4 py-3 text-left">
                        <input
                          type="checkbox"
                          checked={selectedTrashIds.size === trashedLogs.length && trashedLogs.length > 0}
                          onChange={(e) => {
                            if (e.target.checked) setSelectedTrashIds(new Set(trashedLogs.map((l) => l.id)));
                            else setSelectedTrashIds(new Set());
                          }}
                          className="cursor-pointer accent-terracotta"
                        />
                      </th>
                      <th className="px-4 py-3 text-left font-semibold text-bark">Task</th>
                      {isAdminOrManager && <th className="px-4 py-3 text-left font-semibold text-bark">VA</th>}
                      <th className="px-4 py-3 text-left font-semibold text-bark">Date</th>
                      <th className="px-4 py-3 text-left font-semibold text-bark">Duration</th>
                      <th className="px-4 py-3 text-left font-semibold text-bark">Deleted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trashedLogs.map((log) => (
                      <tr
                        key={log.id}
                        className={`border-b border-parchment last:border-0 transition-colors ${selectedTrashIds.has(log.id) ? "bg-red-50" : "hover:bg-parchment/30"}`}
                      >
                        <td className="w-8 px-4 py-3">
                          <input
                            type="checkbox"
                            checked={selectedTrashIds.has(log.id)}
                            onChange={() => toggleSelectTrash(log.id)}
                            className="cursor-pointer accent-terracotta"
                          />
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1 font-medium text-espresso">
                            {log.task_name}
                            <RevisionBadge count={revisionByLogId.get(log.id) ?? 0} />
                            <ClientBadge organizationId={log.organization_id} clientName={log.account} compact />
                          </div>
                          {log.account && <div className="text-[11px] text-bark">{log.account}</div>}
                        </td>
                        {isAdminOrManager && (
                          <td className="px-4 py-3 text-bark">{log.full_name}</td>
                        )}
                        <td className="px-4 py-3 text-bark">
                          {log.start_time ? new Date(log.start_time).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: orgTimezone }) : "—"}
                        </td>
                        <td className="px-4 py-3 text-bark">
                          {log.duration_ms ? formatDuration(log.duration_ms) : "—"}
                        </td>
                        <td className="px-4 py-3 text-bark text-[11px]">
                          {log.deleted_at ? new Date(log.deleted_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: orgTimezone }) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Date Navigation */}
      {!showTrash && (<><div className="mb-5 flex flex-wrap items-center gap-3">
        {viewMode !== "custom" && (
          <div className="flex gap-1">
            <button
              onClick={navigatePrev}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
            >
              &larr;
            </button>
            <button
              onClick={navigateNext}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-sand bg-white text-base font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
            >
              &rarr;
            </button>
          </div>
        )}

        <span className="font-serif text-base font-bold text-espresso">
          {displayLabel}
        </span>

        {viewMode !== "custom" && (
          <button
            onClick={goToToday}
            className="ml-1 rounded-lg border border-sand bg-white px-3 py-1.5 text-xs font-semibold text-walnut transition-all hover:border-terracotta hover:text-terracotta"
          >
            Today
          </button>
        )}

        {viewMode !== "custom" && (
          <input
            type="date"
            value={dateToDateStr(anchorDate, orgTimezone)}
            onChange={(e) => {
              if (!e.target.value) return;
              setAnchorDate(dateFromDateStr(e.target.value, orgTimezone));
              setViewMode("day");
            }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs font-semibold text-walnut outline-none transition-colors hover:border-terracotta focus:border-terracotta"
          />
        )}

        {pickerAllowed && placeOptions.length > 1 && (
          <select
            aria-label="Show time for"
            value={placeFilter}
            onChange={(e) => setPlaceFilter(e.target.value)}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs font-semibold text-walnut outline-none transition-colors hover:border-terracotta focus:border-terracotta"
          >
            <option value="all">All places</option>
            {placeOptions.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        )}

        <div className="ml-auto flex gap-1">
          {(["day", "week", "month", "custom"] as ViewMode[]).map((mode) => (
            <button
              key={mode}
              onClick={() => setViewMode(mode)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold capitalize transition-all ${
                viewMode === mode
                  ? "bg-espresso text-cream border border-espresso"
                  : "border border-sand bg-white text-walnut hover:border-terracotta hover:text-terracotta"
              }`}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      {/* Custom Date Range Picker */}
      {viewMode === "custom" && (
        <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-sand bg-white px-5 py-3">
          <label className="text-[12px] font-semibold text-bark">From</label>
          <input
            type="date"
            value={customStart}
            onChange={(e) => setCustomStart(e.target.value)}
            className="rounded-lg border border-sand bg-parchment px-3 py-1.5 text-[13px] text-espresso outline-none transition-colors focus:border-terracotta"
          />
          <label className="text-[12px] font-semibold text-bark">To</label>
          <input
            type="date"
            value={customEnd}
            onChange={(e) => setCustomEnd(e.target.value)}
            className="rounded-lg border border-sand bg-parchment px-3 py-1.5 text-[13px] text-espresso outline-none transition-colors focus:border-terracotta"
          />
        </div>
      )}

      {loading ? (
        <div className="space-y-4">
          <div className="h-24 animate-pulse rounded-xl border border-sand bg-white" />
          <div className="h-80 animate-pulse rounded-xl border border-sand bg-white" />
        </div>
      ) : (
        <>
          {/* Week Overview Cards (hidden in custom range mode) */}
          {viewMode !== "custom" && <div className="mb-5 rounded-xl border border-sand bg-white">
            <div className="grid grid-cols-7 gap-2 p-4 max-md:grid-cols-3 max-md:gap-3">
              {weekDays.map((day) => {
                const isSelected = viewMode === "day" && isSameDay(day.fullDate, anchorDate);
                return (
                <button
                  key={day.date}
                  onClick={() => {
                    setAnchorDate(day.fullDate);
                    setViewMode("day");
                  }}
                  className={`rounded-[10px] px-3 py-3.5 text-center transition-all cursor-pointer ${
                    isSelected
                      ? "bg-espresso/10 border-2 border-espresso ring-1 ring-espresso/20"
                      : day.isToday
                        ? "bg-terracotta-soft border border-terracotta"
                        : "bg-parchment hover:bg-sand border border-transparent"
                  }`}
                >
                  <div className="text-[10px] font-semibold uppercase tracking-[1px] text-bark">
                    {day.dayName}
                  </div>
                  <div className="my-1.5 font-serif text-xl font-bold text-espresso">
                    {day.date}
                  </div>
                  <div className="text-xs font-semibold text-sage">
                    {day.billableMs > 0 ? formatDuration(day.billableMs) : "\u2014"}
                  </div>
                  <div className="mt-0.5 text-[10px] text-stone">
                    {day.taskCount > 0
                      ? `${day.taskCount} task${day.taskCount !== 1 ? "s" : ""}`
                      : "\u00A0"}
                  </div>
                </button>
                );
              })}
            </div>
          </div>}

          {/* Timeline Card */}
          <div className="rounded-xl border border-sand bg-white">
            <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
              <h3 className="text-sm font-bold text-espresso">
                {viewMode === "day"
                  ? isSameDay(anchorDate, new Date())
                    ? "Today's Timeline"
                    : "Timeline"
                  : viewMode === "week"
                    ? "This Week's Entries"
                    : "This Month's Entries"}
              </h3>
              <span className="text-[11px] text-bark">
                {columnFilteredLogs.length}{" "}
                {columnFilteredLogs.length === 1 ? "entry" : "entries"}
              </span>
            </div>

            {columnFilteredLogs.length === 0 ? (
              <div className="px-5 py-12 text-center">
                <p className="text-sm text-bark">
                  {filteredLogs.length === 0
                    ? "No time entries for this period"
                    : "No entries match the current filters"}
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-3 py-2.5 w-[36px]">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={toggleSelectAll}
                          className="cursor-pointer accent-terracotta"
                          title="Select all"
                        />
                      </th>
                      {isAdminOrManager && (
                        <th className="px-3 py-2.5">
                          <span className="inline-flex items-center">
                            User
                            <TimeLogColumnFilter
                              label="User"
                              options={columnOptions.user}
                              selected={columnFilters.user}
                              onChange={(next) => setColumnFilters((prev) => ({ ...prev, user: next }))}
                            />
                          </span>
                        </th>
                      )}
                      <th className="px-3 py-2.5">
                        <span className="inline-flex items-center">
                          Project
                          <TimeLogColumnFilter
                            label="Project"
                            options={columnOptions.project}
                            selected={columnFilters.project}
                            onChange={(next) => setColumnFilters((prev) => ({ ...prev, project: next }))}
                          />
                        </span>
                      </th>
                      <th className="px-3 py-2.5">Task</th>
                      <th className="px-3 py-2.5">
                        <span className="inline-flex items-center">
                          Category
                          <TimeLogColumnFilter
                            label="Category"
                            options={columnOptions.category}
                            selected={columnFilters.category}
                            onChange={(next) => setColumnFilters((prev) => ({ ...prev, category: next }))}
                          />
                        </span>
                      </th>
                      <th className="px-3 py-2.5">
                        <span className="inline-flex items-center">
                          Account
                          <TimeLogColumnFilter
                            label="Account"
                            options={columnOptions.account}
                            selected={columnFilters.account}
                            onChange={(next) => setColumnFilters((prev) => ({ ...prev, account: next }))}
                          />
                        </span>
                      </th>
                      <th className="px-3 py-2.5 text-right">Duration</th>
                      <th className="px-3 py-2.5">Memos</th>
                      <th className="px-3 py-2.5">Screenshots</th>
                      <th className="px-2 py-2.5 w-[50px]"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {tableItems.map((item, idx) => {
                      if (item._type === "header") {
                        // cols: checkbox(admin) + user(admin) + project + task + category + account + duration + memos + screenshots + actions
                        const colSpan = isAdminOrManager ? 10 : 9;
                        const s = item.summary;
                        return (
                          <tr key={`hdr-${item.dateKey}`} className="bg-parchment/40">
                            <td colSpan={colSpan} className="px-4 py-2.5">
                              <div className="flex items-center justify-between">
                                <span className="flex items-center gap-2">
                                  <span className="text-[11px] font-bold text-espresso">{item.dayLabel}</span>
                                  {item.timeOff && (
                                    <span className="rounded-full border border-terracotta/30 bg-terracotta-soft px-2 py-[1px] text-[10px] font-bold uppercase tracking-wide text-terracotta">
                                      {item.timeOff}
                                    </span>
                                  )}
                                </span>
                                <span className="text-[11px] font-bold text-sage">{formatDuration(item.dayTotalMs)}</span>
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
                                <MiniSummaryItem value={formatDuration(s.totalMs)} label="Total" colorClass="text-espresso" />
                                <MiniSummaryItem value={formatDuration(s.billableMs)} label="Billable" colorClass="text-sage" />
                                {s.categories.map((cat) => (
                                  <MiniSummaryItem key={cat.name} value={cat.formatted} label={cat.name} colorClass="text-bark" />
                                ))}
                                <MiniSummaryItem value={formatDuration(s.wizardMs)} label="Wizard Time" colorClass="text-walnut" />
                                <MiniSummaryItem value={s.entryCount.toString()} label="Entries" colorClass="text-espresso" />
                              </div>
                            </td>
                          </tr>
                        );
                      }

                      const log = item.log;
                      const isBreak = log.category === "Break";
                      const isLive = !log.end_time;
                      const isOwnEntry = log.user_id === currentUserId;
                      const isEdited = editedLogIds.has(log.id);
                      const isManual = log.is_manual;
                      const catClass = catColors[log.category] || "bg-parchment text-bark";

                      const isExpanded = expandedEntry === log.id;
                      const hasMemos = !!(log.client_memo || log.internal_memo);

                      return (
                        <tr
                          key={log.id}
                          className={`transition-colors cursor-pointer ${isExpanded ? "bg-parchment/50" : "hover:bg-parchment/30"} ${isLive ? "bg-sage-soft/20" : ""} ${selectedLogIds.has(log.id) ? "!bg-red-50/60" : ""}`}
                          onClick={() => setExpandedEntry(isExpanded ? null : log.id)}
                        >
                          {/* Bulk select checkbox */}
                          <td className="px-3 py-2.5 align-top w-[36px]" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={selectedLogIds.has(log.id)}
                              onChange={() => toggleSelectLog(log.id)}
                              className="cursor-pointer accent-terracotta"
                            />
                          </td>
                          {/* User (admin/manager only) */}
                          {isAdminOrManager && (
                            <td className="px-3 py-2.5 align-top">
                              <div className="text-[12px] font-medium text-espresso">{log.full_name || log.username}</div>
                            </td>
                          )}

                          {/* Project */}
                          <td className="px-3 py-2.5 align-top max-w-[140px]">
                            {log.project ? (
                              <span className={`text-[12px] text-espresso ${isExpanded ? "whitespace-pre-wrap break-words" : "block overflow-hidden text-ellipsis whitespace-nowrap"}`}>
                                {log.project}
                              </span>
                            ) : (
                              <span className="text-stone text-[12px]">&mdash;</span>
                            )}
                          </td>

                          {/* Task Name */}
                          <td className="px-3 py-2.5 align-top max-w-[180px]">
                            <div className={`flex items-center gap-1 ${isExpanded ? "" : "max-w-[180px]"}`}>
                              <span className={`font-semibold text-espresso text-[12px] ${isExpanded ? "whitespace-pre-wrap break-words" : "overflow-hidden text-ellipsis whitespace-nowrap"}`}>
                                {log.task_name}
                              </span>
                              <RevisionBadge count={revisionByLogId.get(log.id) ?? 0} />
                              <ClientBadge organizationId={log.organization_id} clientName={log.account} compact />
                              {isLive && (
                                <span className="inline-block h-2 w-2 rounded-full bg-terracotta animate-pulse shrink-0" />
                              )}
                              {isManual && (
                                <span className="shrink-0 inline-block py-[1px] px-1 rounded text-[8px] font-semibold bg-slate-blue-soft text-slate-blue">M</span>
                              )}
                              {log.manual_status === "pending" && (
                                <span className="shrink-0 inline-block py-[1px] px-1.5 rounded text-[8px] font-semibold bg-amber-soft text-amber">⏳ Pending</span>
                              )}
                              {log.manual_status === "denied" && (
                                <span className="shrink-0 inline-block py-[1px] px-1.5 rounded text-[8px] font-semibold bg-terracotta-soft text-terracotta">✕ Denied</span>
                              )}
                              {isEdited && (
                                <span className="shrink-0 inline-block py-[1px] px-1 rounded text-[8px] font-semibold bg-amber-soft text-amber">E</span>
                              )}
                              {hasMemos && (
                                <span className="shrink-0 inline-block py-[1px] px-1 rounded text-[8px] font-semibold bg-parchment text-bark">
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-stone mt-0.5 whitespace-nowrap">
                              {log.start_time ? formatTimeTZ(log.start_time, orgTimezone) : "\u2014"}
                            </div>
                            {/* Expanded: show memos inline */}
                            {isExpanded && hasMemos && (
                              <div className="mt-2 space-y-1.5 text-[11px]">
                                {log.client_memo && (
                                  <div className="p-2 rounded bg-slate-blue-soft/50 border border-slate-blue/20">
                                    <span className="font-semibold text-slate-blue text-[9px] uppercase tracking-wide">Client</span>
                                    <p className="text-espresso mt-0.5 whitespace-pre-wrap">{log.client_memo}</p>
                                  </div>
                                )}
                                {log.internal_memo && (
                                  <div className="p-2 rounded bg-amber-soft/50 border border-amber/20">
                                    <span className="font-semibold text-walnut text-[9px] uppercase tracking-wide">Internal</span>
                                    <p className="text-espresso mt-0.5 whitespace-pre-wrap">{log.internal_memo}</p>
                                  </div>
                                )}
                              </div>
                            )}
                          </td>

                          {/* Category */}
                          <td className="pl-1 pr-3 py-2.5 align-top">
                            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${catClass}`}>
                              {log.category}
                            </span>
                          </td>

                          {/* Account / Client */}
                          <td className="px-3 py-2.5 align-top max-w-[120px]">
                            <span className={`text-[12px] text-espresso ${isExpanded ? "whitespace-pre-wrap break-words" : "block overflow-hidden text-ellipsis whitespace-nowrap"}`}>
                              {log.account || "\u2014"}
                            </span>
                            <div className="text-[10px] text-stone mt-0.5">{log.client_name || ""}</div>
                          </td>

                          {/* Duration */}
                          <td className="px-3 py-2.5 text-right align-top whitespace-nowrap">
                            <div className={`font-serif font-bold ${isLive ? "text-terracotta" : isBreak ? "text-amber" : "text-sage"}`}>
                              {isLive ? "live" : log.duration_ms > 0 ? formatDurationShort(log.duration_ms) : "0:00"}
                            </div>
                            <div className="text-[10px] text-stone mt-0.5 tabular-nums">
                              {log.start_time ? formatTimeTZ(log.start_time, orgTimezone) : "—"}
                              {log.end_time && log.end_time !== log.start_time && (
                                <>{" "}<span className="text-stone/50">&ndash;</span>{" "}{formatTimeTZ(log.end_time, orgTimezone)}</>
                              )}
                            </div>
                          </td>

                          {/* Memos */}
                          <td className="px-3 py-2.5 align-top">
                            <div className="flex gap-1">
                              {log.client_memo && (
                                <span className="rounded bg-slate-blue-soft px-1.5 py-0.5 text-[9px] font-semibold text-slate-blue">C</span>
                              )}
                              {log.internal_memo && (
                                <span className="rounded bg-amber-soft px-1.5 py-0.5 text-[9px] font-semibold text-walnut">I</span>
                              )}
                              {!log.client_memo && !log.internal_memo && (
                                <span className="text-stone text-[11px]">&mdash;</span>
                              )}
                            </div>
                          </td>

                          {/* Screenshots */}
                          <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                            {(() => {
                              const logScreenshots = screenshots[log.id] || [];
                              return (
                                <div className="flex gap-1 items-center">
                                  {logScreenshots.length > 0 ? (
                                    logScreenshots.slice(0, 3).map((ss) => {
                                      const url = signedUrls[ss.id];
                                      return (
                                        <button
                                          key={ss.id}
                                          onClick={() => {
                                            if (ss.screenshot_type === "failed") {
                                              setMarkerDetail(ss);
                                              return;
                                            }
                                            if (!url) return;
                                            const urls = logScreenshots
                                              .map((s) => signedUrls[s.id])
                                              .filter((candidate): candidate is string => Boolean(candidate));
                                            setLightboxUrls(urls);
                                            setLightboxIndex(Math.max(0, urls.indexOf(url)));
                                          }}
                                          className="w-[28px] h-[20px] rounded border border-sand bg-parchment overflow-hidden cursor-pointer transition-all hover:border-terracotta hover:scale-105 flex-shrink-0"
                                          title={screenshotTileTitle(ss)}
                                        >
                                          <ScreenshotTile ss={ss} url={url} />
                                        </button>
                                      );
                                    })
                                  ) : (
                                    <span className="text-stone text-[11px]">&mdash;</span>
                                  )}
                                  {logScreenshots.length > 3 && (
                                    <span className="text-[9px] text-bark font-medium">+{logScreenshots.length - 3}</span>
                                  )}
                                </div>
                              );
                            })()}
                          </td>

                          {/* Actions */}
                          <td className="px-2 py-2.5" onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center gap-1">
                              {canEditTimeLogs && (
                                <button
                                  onClick={() => setEditingLog(log)}
                                  className="w-[24px] h-[24px] rounded flex items-center justify-center text-stone hover:text-terracotta hover:bg-terracotta-soft transition-all"
                                  title="Edit entry"
                                >
                                  <PencilIcon className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {role === "va" && isOwnEntry && !isLive && (
                                <button
                                  onClick={() => setCorrectionLog(log)}
                                  className="text-[10px] font-medium text-stone hover:text-terracotta transition-colors"
                                  title="Request correction"
                                >
                                  Fix
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>

                {/* Expanded detail handled inline in the row */}
              </div>
            )}

            {/* Day Summary Footer */}
            {filteredLogs.length > 0 && (
              <div className="border-t border-sand bg-parchment px-5 py-4 rounded-b-xl">
                <div className="flex flex-wrap items-end gap-7">
                  <SummaryItem
                    value={formatDuration(daySummary.totalMs)}
                    label="Total"
                    colorClass="text-espresso"
                  />
                  <SummaryItem
                    value={formatDuration(daySummary.billableMs)}
                    label="Billable"
                    colorClass="text-sage"
                  />

                  {/* Dynamic category breakdown */}
                  {daySummary.categories.map((cat) => {
                    const colorClass =
                      cat.name.toLowerCase() === "execution" || cat.name.toLowerCase() === "task" ? "text-terracotta" :
                      cat.name.toLowerCase() === "break" ? "text-amber" :
                      cat.name.toLowerCase() === "communication" || cat.name.toLowerCase() === "message" ? "text-slate-blue" :
                      cat.name.toLowerCase() === "personal" ? "text-clay-rose" :
                      cat.name.toLowerCase() === "planning" || cat.name.toLowerCase() === "sorting tasks" || cat.name.toLowerCase() === "sorting" ? "text-amber" :
                      cat.name.toLowerCase() === "collaboration" || cat.name.toLowerCase() === "meeting" ? "text-terracotta" :
                      "text-bark";
                    return (
                      <SummaryItem
                        key={cat.name}
                        value={cat.formatted}
                        label={cat.name}
                        colorClass={colorClass}
                      />
                    );
                  })}

                  <SummaryItem
                    value={formatDuration(daySummary.wizardMs)}
                    label="Wizard Time"
                    colorClass="text-walnut"
                  />
                  <SummaryItem
                    value={daySummary.entryCount.toString()}
                    label="Entries"
                    colorClass="text-espresso"
                  />

                  {/* Mood indicator */}
                  {moodSummary && (
                    <div className="ml-auto">
                      {moodSummary.type === "single" ? (
                        <div className="text-center">
                          <div className="text-2xl">{moodSummary.emoji}</div>
                          <div className="mt-0.5 text-[10px] font-semibold text-bark">Mood</div>
                        </div>
                      ) : (
                        <div className="text-center">
                          <div className="text-sm font-semibold text-espresso">{moodSummary.display}</div>
                          <div className="mt-0.5 text-[10px] font-semibold text-bark">Team Mood</div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Task type & status breakdown */}
                <div className="flex gap-4 mt-3 pt-3 border-t border-sand/60 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-sage"></span>
                    <span className="text-[11px] font-semibold text-espresso">{daySummary.hourlyCount}</span>
                    <span className="text-[10px] text-bark">Time-based</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-slate-blue"></span>
                    <span className="text-[11px] font-semibold text-espresso">{daySummary.fixedCount}</span>
                    <span className="text-[10px] text-bark">Output Based</span>
                  </div>
                  <div className="w-px h-4 bg-sand/80 self-center"></div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-terracotta"></span>
                    <span className="text-[11px] font-semibold text-espresso">{daySummary.inProgressCount}</span>
                    <span className="text-[10px] text-bark">In Progress</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-block w-2 h-2 rounded-full bg-sage"></span>
                    <span className="text-[11px] font-semibold text-espresso">{daySummary.completedCount}</span>
                    <span className="text-[10px] text-bark">Completed</span>
                  </div>
                  {daySummary.onHoldCount > 0 && (
                    <div className="flex items-center gap-1.5">
                      <span className="inline-block w-2 h-2 rounded-full bg-amber"></span>
                      <span className="text-[11px] font-semibold text-espresso">{daySummary.onHoldCount}</span>
                      <span className="text-[10px] text-bark">On Hold</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      </>)}

      {/* ── Modals ──────────────────────────────────────────── */}

      {(editingLog || showCreateModal) && (
        <EditTimeLogModal
          log={editingLog}
          profiles={profiles}
          currentUserId={currentUserId}
          currentUserRole={role}
          onClose={() => {
            setEditingLog(null);
            setShowCreateModal(false);
          }}
          onSaved={handleModalSaved}
        />
      )}

      {correctionLog && (
        <CorrectionRequestModal
          log={correctionLog}
          currentUserId={currentUserId}
          timezone={orgTimezone}
          onClose={() => setCorrectionLog(null)}
          onSubmitted={handleModalSaved}
        />
      )}

      {lightboxUrls && lightboxUrls.length > 0 && (
        <ScreenshotLightbox
          urls={lightboxUrls}
          initialIndex={lightboxIndex}
          onClose={() => {
            setLightboxUrls(null);
            setLightboxIndex(0);
          }}
        />
      )}

      {markerDetail && (
        <ScreenshotMarkerModal screenshot={markerDetail} onClose={() => setMarkerDetail(null)} />
      )}

      {showCSVUpload && (
        <CSVUploadModal
          title="Upload Time Logs (CSV)"
          type="time_logs"
          columns={[
            { key: "va_name", label: "va_name", required: true, example: "Arianne Claire Rivera" },
            { key: "task_name", label: "task_name", required: true, example: "Social Media Post" },
            { key: "date", label: "date", required: true, example: "2025-04-01" },
            { key: "duration_hours", label: "duration_hours", required: false, example: "2.5" },
            { key: "start_time", label: "start_time", required: false, example: "09:00" },
            { key: "end_time", label: "end_time", required: false, example: "11:30" },
            { key: "category", label: "category", required: false, example: "Task" },
            { key: "account", label: "account", required: false, example: "Virtual Concierge" },
            { key: "project", label: "project", required: false, example: "Website Redesign" },
            { key: "client_name", label: "client_name", required: false, example: "Toni Colina" },
            { key: "billable", label: "billable", required: false, example: "yes" },
            { key: "client_memo", label: "client_memo", required: false, example: "Completed 5 posts" },
            { key: "internal_memo", label: "internal_memo", required: false, example: "Used Canva template" },
          ]}
          onClose={() => setShowCSVUpload(false)}
          onSuccess={() => {
            setShowCSVUpload(false);
            fetchLogs();
          }}
        />
      )}

      {/* Bulk Delete Confirmation Modal */}
      {showBulkDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
            <h2 className="font-serif text-lg font-bold text-espresso">
              Move {selectedLogIds.size} {selectedLogIds.size === 1 ? "entry" : "entries"} to Trash?
            </h2>
            <p className="mt-2 text-[13px] text-bark">
              The selected entries will be moved to the Trash. You can restore them later or permanently delete them from there.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setShowBulkDeleteConfirm(false)}
                className="rounded-lg border border-sand px-4 py-2 text-[13px] font-semibold text-walnut transition-all hover:bg-parchment"
              >
                Cancel
              </button>
              <button
                onClick={handleBulkDelete}
                className="rounded-lg bg-red-500 px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-red-600"
              >
                Move to Trash
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Permanent Delete Confirmation Modal */}
      {showPermDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
            <h2 className="font-serif text-lg font-bold text-espresso">
              Permanently delete {selectedTrashIds.size} {selectedTrashIds.size === 1 ? "entry" : "entries"}?
            </h2>
            <p className="mt-2 text-[13px] text-bark">
              This cannot be undone. The data will be gone forever.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setShowPermDeleteConfirm(false)}
                className="rounded-lg border border-sand px-4 py-2 text-[13px] font-semibold text-walnut transition-all hover:bg-parchment"
              >
                Cancel
              </button>
              <button
                onClick={handlePermanentDelete}
                className="rounded-lg bg-red-600 px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-red-700"
              >
                Delete Forever
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ── Summary Item ────────────────────────────────────────── */

function SummaryItem({
  value,
  label,
  colorClass,
}: {
  value: string;
  label: string;
  colorClass: string;
}) {
  return (
    <div>
      <div className={`font-serif text-lg font-bold ${colorClass}`}>
        {value}
      </div>
      <div className="mt-0.5 text-[10px] font-semibold text-bark">{label}</div>
    </div>
  );
}

/* ── Mini Summary Item (per-day header row) ─────────────────── */

function MiniSummaryItem({
  value,
  label,
  colorClass,
}: {
  value: string;
  label: string;
  colorClass: string;
}) {
  return (
    <div className="flex items-baseline gap-1">
      <span className={`text-[11px] font-bold ${colorClass}`}>{value}</span>
      <span className="text-[9px] font-semibold text-bark">{label}</span>
    </div>
  );
}
