"use client";

import { isBillableCategory } from "@/lib/billable";
import { Suspense, useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createClient } from "@/lib/supabase/client";
import { useSession, type SessionActions } from "@/contexts/SessionContext";
import { type SessionState } from "@/components/SessionBanner";
import SessionBannerWrapper from "@/components/SessionBannerWrapper";
import ActiveTaskBar from "@/components/ActiveTaskBar";
import TaskEntryForm, { type TaskFormData } from "@/components/TaskEntryForm";
import { captureAppFor, captureBannerText, isAppleDeviceUA, type CaptureApp } from "@/lib/captureApp";
import TeamSidebar from "@/components/TeamSidebar";
import ActivityLog from "@/components/ActivityLog";
import DashboardBoardView from "@/components/DashboardBoardView";
import LiveSessionPrompt from "@/components/LiveSessionPrompt";
import ProjectSidebar, { type QuickActionMapping } from "@/components/ProjectSidebar";
import DashboardMessagePanel from "@/components/DashboardMessagePanel";
import ClaimableTasksColumn from "@/components/ClaimableTasksColumn";
import TaskWidgetsTabs from "@/components/TaskWidgetsTabs";
import { isResumableLog, postBreakGapDecision } from "@/lib/postBreakGapCheck";
import AssignedTasksWidget from "@/components/AssignedTasksWidget";
import AvailableTasksWidget from "@/components/AvailableTasksWidget";
import GapFillModal from "@/components/GapFillModal";
import VAPerformanceMetrics from "@/components/VAPerformanceMetrics";
import OrgInviteBanner from "@/components/OrgInviteBanner";
import { useScreenCaptureCtx } from "@/contexts/ScreenCaptureProvider";
import { getTodayBoundsInTimezone, countWords, isDuplicateActiveLogError } from "@/lib/utils";
import { fetchScreenshotsForLogs, groupScreenshotsByLog, mergeScreenshotsByLog } from "@/lib/screenshots";
import { setAssignedTaskStatus } from "@/lib/assignedTaskStatus";
import { syncTaskDetailFromMemo } from "@/lib/syncTaskDetailFromMemo";
import { todoLabel, type TaskTodo } from "@/lib/taskTodos";
import { hasBroadAdminAccess, hasModerationAccess } from "@/lib/financialAccess";
import { useAccountsAndClients } from "@/hooks/useAccountsAndClients";
import type {
  Profile,
  Session,
  ActiveTask,
  TimeLog,
  TaskScreenshot,
  UserRole,
  Message,
  VAAssignedTask,
} from "@/types/database";
import { normalizePosition } from "@/types/database";
import { clockInBlockedReason, isWindowsBrowser, windowsWebBlockedReason } from "@/lib/clockInAccess";
import { cappedCloseTime } from "@/lib/cappedCloseTime";
import { shownInFilters } from "@/lib/filterVisibility";
import { fetchClientOnlyVas } from "@/lib/clientOnlyVas";
import { loadWorkPlace } from "@/hooks/useWorkPlace";
import { filterToPlace, peopleInPlace, sessionForPlace } from "@/lib/workPlace";

type DashboardTaskFormData = TaskFormData & { _skipClockIn?: boolean; _assignedTaskId?: number; _todoLabel?: string; _noSwitchConfirm?: boolean };

const CLIENT_MEMO_WORD_LIMIT = 15;

function limitToWords(text: string, limit: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= limit) return text;
  return words.slice(0, limit).join(" ");
}

// ─── Helpers ───────────────────────────────────────────────

function getGreeting(timezone?: string): string {
  const now = new Date();
  const hourStr = now.toLocaleTimeString("en-US", {
    timeZone: timezone || "UTC",
    hour: "numeric",
    hour12: false,
  });
  const h = parseInt(hourStr, 10);
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function formatDateLong(timezone?: string): string {
  return new Date().toLocaleDateString("en-US", {
    timeZone: timezone || "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

// Single source of truth for "what session_date should this new time_log get."
// A stored session.session_date can go stale if Clock Out ever fails to
// register (network blip, closed tab, etc.) — without this check, every
// later insert would keep blindly copying that old date forward, sometimes
// for days. Rule: a shift that's still going in the early morning hours is
// treated as a real overnight continuation (kept on the Clock In day, per
// policy). Anything older than that is stale and gets today's real date
// instead, so a missed Clock Out can only ever corrupt one day, not several.
//
// The overnight rule only applies while the VA is still clocked in. Once they
// clock out, the shift is over: the stored session_date is just the leftover
// from that finished shift, and anything they start next is a new day. Without
// this check, a VA who clocked out at 11:22 PM and started a task at 4:53 AM
// had that task filed under the previous day (Neil, Nov 17 2026).
const OVERNIGHT_CUTOFF_HOUR = 6;

function getCorrectSessionDate(
  session: { session_date?: string | null; clocked_in?: boolean | null } | null | undefined,
  orgTimezone: string
): string {
  const now = new Date();
  const todayStr = now.toLocaleDateString("en-CA", { timeZone: orgTimezone });
  const storedDate = session?.session_date;

  if (session?.clocked_in === false) {
    return todayStr; // previous shift already ended — this starts a new day
  }

  if (!storedDate || storedDate === todayStr) {
    return storedDate || todayStr;
  }

  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toLocaleDateString("en-CA", { timeZone: orgTimezone });
  const currentHour = Number(
    now.toLocaleString("en-US", { timeZone: orgTimezone, hour: "numeric", hour12: false })
  );

  if (storedDate === yesterdayStr && currentHour < OVERNIGHT_CUTOFF_HOUR) {
    return storedDate; // genuine overnight shift — keep it on the Clock In day
  }

  return todayStr; // stale (missed Clock Out) — start fresh
}

// The dashboard's Activity Log needs "today" (any timezone) fully intact, plus
// recently unresolved (in_progress/on_hold) tasks from prior days. A flat
// row-count limit truncated by team-wide volume, not by relevance — a team
// logging >200 rows/day could lose part of *today's own* data. A rolling
// date window guarantees "today" is never cut off, while staying bounded so
// months-old abandoned on_hold/in_progress rows don't pile up forever.
// One capture every 5 minutes. Must stay in step with CAPTURE_INTERVAL_MINUTES in
// extension/background.js — the extension normally owns this schedule, and this
// path only runs for VAs without the extension installed.
const CAPTURE_INTERVAL_MS = 5 * 60 * 1000;

// A "close ALL open logs" sweep (clockIn, startTask, doStartBreak,
// resumePreBreakTask) is meant to close what an EARLIER action left running —
// never a log some OTHER concurrent action just created a moment ago. Two tabs
// of the dashboard open at once (or one tab's session-mutating call landing
// late after the VA already moved on in another) each run their own sweep
// with no idea the other exists, and neither is protected by the in-memory
// isStartingTaskRef/sessionActionPendingRef guards, which are per-tab.
//
// This is what actually happened to Charinade on 2026-09-09: a task closed
// 21 seconds after it started while her screenshots kept arriving against it
// for another 1h50m, proving the work itself never stopped — only a second,
// unrelated sweep closed the log out from under the tab still using it. The
// page-load version of this sweep already learned this lesson on 2026-08-10
// (see the comment above the mount effect below); every other sweep in this
// file gets the same floor here, for the same reason.
const SWITCH_MIN_AGE_MS = 30 * 1000;

// Performance card is hidden on the VA dashboard until Ownership and Points
// have real data instead of "coming soon"/"--" placeholders (Toni's call,
// 2026-11-06) — flip to true once both are wired up.
const SHOW_PERFORMANCE_METRICS = false;

const ACTIVITY_LOOKBACK_DAYS = 14;
function activityLogFloorIso(): string {
  return new Date(Date.now() - ACTIVITY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function formatHoursMinutes(ms: number): string {
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes.toString().padStart(2, "0")}m`;
  return `${minutes}m`;
}

// cappedCloseTime lives in @/lib/cappedCloseTime — see that file for why
// "day" has to be an org-timezone concept, not the browser's local clock.

// ─── Page Component ────────────────────────────────────────

export default function DashboardPage() {
  const supabase = createClient();

  // Session context — provides timer, state, action registration, and the
  // userId/orgTimezone already resolved server-side in (app)/layout.tsx (see
  // SessionContext's initialUserId) — reading them here instead of doing our
  // own auth.getUser()/organization_settings round trips.
  const {
    userId,
    orgTimezone,
    sessionState,
    setSessionState,
    breakStartTime,
    setBreakStartTime,
    actionPending: sessionActionPending,
    actionPendingRef: sessionActionPendingRef,
    setActionPending: setSessionActionPending,
    refresh: refreshSession,
    registerActions,
  } = useSession();

  // Profile
  const [profile, setProfile] = useState<Profile | null>(null);
  const { accountClientMap } = useAccountsAndClients();

  // Session state
  const [session, setSession] = useState<Session | null>(null);
  const [claimRefreshKey, setClaimRefreshKey] = useState(0);
  const [preBreakTask, setPreBreakTask] = useState<ActiveTask | null>(null);
  // Whether the task closed to go on break was marked Completed — a
  // completed task has nothing to resume, so ending break should never offer
  // to "resume" it.
  const [preBreakTaskCompleted, setPreBreakTaskCompleted] = useState(false);

  // One in-flight submission per action type — synchronous refs so a rapid
  // double-click can't create two time_logs rows for the same action.
  const isStartingBreakRef = useRef(false);
  const isStartingTaskRef = useRef(false);
  // Guards the gap between a Start Task click and startTask() actually
  // running — handleCheckAndStartTask awaits checkLiveSession() (a real
  // network round-trip) before it ever reaches startTask()'s own guard.
  // Without this, a second click landing in that window sails through
  // unblocked and produces a short "phantom" log immediately followed by
  // a duplicate of the same task.
  const isCheckingLiveSessionRef = useRef(false);

  // Active task
  const [activeTask, setActiveTask] = useState<ActiveTask | null>(null);

  // Team & logs
  const [teamMembers, setTeamMembers] = useState<
    { profile: Profile; session: Session | null }[]
  >([]);
  // Where this VA is working now (client switcher). In a client team — or for
  // a VA who works only for a client — Quick Pick shows that client's actions
  // only, never the agency's, which log agency time. boardOrgIds is the one
  // client team picked (empty in the agency).
  const [clientOnlyVa, setClientOnlyVa] = useState(false);
  const [boardOrgIds, setBoardOrgIds] = useState<string[] | null>(null);
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    fetch("/api/va-work-scope", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) {
          setClientOnlyVa(Boolean(d.clientOnly));
          setBoardOrgIds(Array.isArray(d.orgIds) ? (d.orgIds as string[]) : []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userId]);
  const [allClientQuickPicks, setClientQuickPicks] = useState<
    { organizationId: string; orgName: string; message: boolean; planning: boolean }[]
  >([]);
  // Only the client team this VA is working in now (none in the agency, and
  // none until the scope has loaded) — feeds Quick Pick and "Your Clients".
  const clientQuickPicks = useMemo(
    () => (boardOrgIds ? allClientQuickPicks.filter((c) => boardOrgIds.includes(c.organizationId)) : []),
    [allClientQuickPicks, boardOrgIds]
  );
  const [timeLogs, setTimeLogs] = useState<TimeLog[]>([]);
  const [screenshots, setScreenshots] = useState<
    Record<number, TaskScreenshot[]>
  >({});
  // Mirror of timeLogs for the screenshot poller, which scopes its fetch to the
  // logs currently on screen without restarting the interval on every log change.
  const timeLogsRef = useRef<TimeLog[]>([]);
  // Newest screenshot id on screen, so the 15s poll only fetches what's new.
  const maxShotIdRef = useRef(0);
  useEffect(() => {
    timeLogsRef.current = timeLogs;
  }, [timeLogs]);
  useEffect(() => {
    let max = 0;
    Object.values(screenshots).forEach((list) => list.forEach((ss) => { if (ss.id > max) max = ss.id; }));
    maxShotIdRef.current = max;
  }, [screenshots]);

  // Role
  const [role, setRole] = useState<UserRole>("va");
  // Stable list for the Activity Log: a fresh .filter() on every render made
  // its data effects (edit history, revision badges) refetch on every tick.
  const activityLogs = useMemo(
    () => (role === "va" ? timeLogs.filter((l) => l.user_id === userId) : timeLogs),
    [role, timeLogs, userId]
  );

  // Live session rejoin
  const [liveSessionData, setLiveSessionData] = useState<TimeLog | null>(null);
  const [showLivePrompt, setShowLivePrompt] = useState(false);
  const [pendingFormData, setPendingFormData] = useState<TaskFormData | null>(null);

  // Assigned task pending play (tracks which assignee row to mark in_progress)
  const [pendingAssignedTaskId, setPendingAssignedTaskId] = useState<number | null>(null);
  const pendingAssignedTaskIdRef = useRef<number | null>(null);
  // Set right before playing a specific to-do (bypasses the close-old-task
  // wizard's formData merge entirely, same reason pendingAssignedTaskIdRef
  // is a ref and not a formData field — the wizard reuses client_memo/
  // internal_memo for the OLD task's close-out, so anything that needs to
  // survive to the NEW task's insert has to ride outside formData).
  const pendingTodoLabelRef = useRef<string | null>(null);
  const prevActiveLogIdRef = useRef<string | null>(null);
  // Counter that tells AssignedTasksWidget to re-fetch from DB
  const [widgetRefetchCount, setWidgetRefetchCount] = useState(0);

  // Close-old-task wizard state
  const [closeOldStep, setCloseOldStep] = useState<"screenshot" | "details" | null>(null);
  const [closeOldScreenshotBlob, setCloseOldScreenshotBlob] = useState<Blob | null>(null);
  const [closeOldStatus, setCloseOldStatus] = useState("");
  const [closeOldMemoType, setCloseOldMemoType] = useState<"client" | "internal" | "">("");
  const [closeOldMemoText, setCloseOldMemoText] = useState("");
  const [closeOldClientMemo, setCloseOldClientMemo] = useState("");
  const [closeOldInternalMemo, setCloseOldInternalMemo] = useState("");
  const [closeOldCapturing, setCloseOldCapturing] = useState(false);

  // Rating state for close-old wizard
  const [closeOldRating, setCloseOldRating] = useState<number | null>(null);
  const [closeOldRatingNote, setCloseOldRatingNote] = useState("");
  const [showCloseOldMemoGuide, setShowCloseOldMemoGuide] = useState(false);
  const [showCloseOldRatingGuide, setShowCloseOldRatingGuide] = useState(false);

  // Rating state for clock-out modal
  const [clockOutRating, setClockOutRating] = useState<number | null>(null);
  const [clockOutRatingNote, setClockOutRatingNote] = useState("");
  const [showClockOutRatingGuide, setShowClockOutRatingGuide] = useState(false);
  const [clockOutSummary, setClockOutSummary] = useState("");

  // Clock Out gate (Phase 3, Toni's call, 2026-11-02): narrow version — only
  // blocks on a task actively in_progress right now, not on older
  // started-then-stopped-but-never-submitted work. Null means "not checked
  // /nothing open"; a non-empty array means Clock Out is blocked until each
  // is Stopped or Submitted.
  const [clockOutBlockedTasks, setClockOutBlockedTasks] = useState<
    { id: number; task_name: string; logId: number; start_time: string }[] | null
  >(null);
  const [stoppingBlockedLogId, setStoppingBlockedLogId] = useState<number | null>(null);

  // End-of-day review modal state (mood + day rating only — no task-status
  // or memo gate; closing whatever's still running is performClockOut's own
  // silent orphan sweep, same as Stop/Start everywhere else).
  const [showClockOutModal, setShowClockOutModal] = useState(false);
  const [clockingOut, setClockingOut] = useState(false);
  const [clockOutMood, setClockOutMood] = useState<'bad' | 'neutral' | 'good' | null>(null);

  // In-app messages
  const [messages, setMessages] = useState<(Message & { senderName?: string })[]>([]);

  // Loading state
  const [loading, setLoading] = useState(true);

  // Extension install popup (first login for VAs who require extension)
  const [showExtensionPopup, setShowExtensionPopup] = useState(false);

  // Gap-fill modal (shown when clocked in but no active task)
  const [showGapFillModal, setShowGapFillModal] = useState(false);
  const [gapFillStartTime, setGapFillStartTime] = useState<string>("");

  // ─── Persistent Screen Capture ─────────────────────────────
  const { isActive: screenShareActive, requestStream, captureFrame, stopStream } = useScreenCaptureCtx();
  const captureTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const activeLogIdRef = useRef<number | null>(null);
  const captureWorkerRef = useRef<Worker | null>(null);
  const silentCaptureRef = useRef<((logId: number, screenshotType: 'start' | 'progress' | 'end' | 'manual') => Promise<boolean>) | null>(null);
  const isCapturingRef = useRef(false);
  // True while the SCE extension is alive for this VA. The extension runs its own
  // 5-minute schedule, so the in-page capture path stands down rather than adding
  // a second stream of screenshots on top of it.
  const extensionLiveRef = useRef(false);
  // True while desktop is open for this VA (Toni's call, 2026-11-16) — same
  // idea as extensionLiveRef, but for the "reshare your screen"/"extension
  // offline" nagging below: none of it is relevant when desktop is the one
  // actually handling capture.
  const desktopLiveRef = useRef(false);
  // Same as desktopLiveRef, for rendering: the Reshare Screen / Screenshot
  // buttons hide while the desktop app is the one capturing.
  const [desktopLive, setDesktopLive] = useState(false);
  // Desktop app or extension (Mac users — Flordeliz — have no desktop app);
  // words the capture banner for the app they actually use. captureApp.ts.
  const [captureApp, setCaptureApp] = useState<CaptureApp>("desktop");
  // Read inside clockIn without making it re-create on every change.
  const captureAppRef = useRef<CaptureApp>("desktop");
  captureAppRef.current = captureApp;
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void captureAppFor(supabase, userId, { appleDevice: isAppleDeviceUA(navigator.userAgent) }).then((app) => {
      if (!cancelled) setCaptureApp(app);
    });
    return () => {
      cancelled = true;
    };
  }, [userId, supabase]);
  const lastCaptureTimeRef = useRef(0);
  const consecutiveCaptureFailuresRef = useRef(0);
  const [showScreenShareAlert, setShowScreenShareAlert] = useState(false);
  const [showScreenShareDisclaimer, setShowScreenShareDisclaimer] = useState(false);
  const disclaimerShownRef = useRef(false);
  const pendingCaptureLogIdRef = useRef<number | null>(null);
  const streamPromptOnLoadRef = useRef(false);

  // ─── Capture Drop Banner ───────────────────────────────────
  const [showCaptureDropBanner, setShowCaptureDropBanner] = useState(false);
  const [bannerReason, setBannerReason] = useState<'screenshare' | 'sce' | 'sce-login'>('screenshare');
  const sceCheckRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const captureAlertIdRef = useRef<number | null>(null);
  const prevScreenShareActiveRef = useRef(false);
  // Continuous monitoring refs
  const lastCaptureAlertTimeRef = useRef<number>(Date.now());
  const captureAlertCountRef = useRef<number>(0);
  const captureMonitorRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Kept in sync so interval callbacks always read current values
  const screenShareActiveRef = useRef(screenShareActive);
  const showCaptureDropBannerRef = useRef(showCaptureDropBanner);
  const sessionStateRef = useRef(sessionState);

  // ─── Browser notification helper (surfaces above all tabs) ──
  // Used when the VA is not looking at MinuteFlow (e.g. selected wrong screen share surface).
  const notifyVA = useCallback((title: string, body: string) => {
    // Try to focus the MinuteFlow tab
    try { window.focus(); } catch {}
    if (typeof Notification === 'undefined') return;
    // If permission not yet asked, request it then send
    if (Notification.permission === 'default') {
      Notification.requestPermission().then((perm) => {
        if (perm === 'granted') new Notification(title, { body });
      }).catch(() => {});
      return;
    }
    if (Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  }, []);

  // ─── Capture Drop Detection ────────────────────────────────
  // When screen share goes from active → inactive while the VA is clocked in,
  // show the sticky banner and log the event so admins can see it.
  useEffect(() => {
    const wasActive = prevScreenShareActiveRef.current;
    prevScreenShareActiveRef.current = screenShareActive;

    if (wasActive && !screenShareActive && sessionState !== "idle" && !desktopLiveRef.current) {
      // Stream just dropped — show the banner and fire OS notification
      setBannerReason('screenshare');
      setShowCaptureDropBanner(true);
      notifyVA("⚠️ Screenshots stopped", "Your screen share stopped. Open MinuteFlow to reshare and keep capturing.");
      captureAlertIdRef.current = null;
      // Sync monitor refs so the continuous monitor knows an alert was already sent
      lastCaptureAlertTimeRef.current = Date.now();
      captureAlertCountRef.current += 1;

      // Log to DB and send email via API
      fetch("/api/capture-alerts", { method: "POST" })
        .then((r) => r.json())
        .then((data: { id?: number }) => {
          if (data.id) captureAlertIdRef.current = data.id;
        })
        .catch(console.error);
    }
  }, [screenShareActive, sessionState]);

  // ─── Keep refs in sync with state (for interval callbacks) ────
  useEffect(() => {
    screenShareActiveRef.current = screenShareActive;
    if (screenShareActive) {
      // Screen share is active again — reset alert cooldown
      lastCaptureAlertTimeRef.current = Date.now();
      captureAlertCountRef.current = 0;
    }
  }, [screenShareActive]);

  useEffect(() => { showCaptureDropBannerRef.current = showCaptureDropBanner; }, [showCaptureDropBanner]);
  useEffect(() => { sessionStateRef.current = sessionState; }, [sessionState]);

  // ─── Continuous capture monitoring ────────────────────────────
  // Polls every 30s. If VA is clocked in with no active screen share:
  // - First alert fires 2 min after session starts (or 2 min after last reshare)
  // - After each dismiss without resharing, re-alerts every 5 min
  useEffect(() => {
    if (captureMonitorRef.current) clearInterval(captureMonitorRef.current);
    if (sessionState === "idle") return;

    captureMonitorRef.current = setInterval(() => {
      if (
        sessionStateRef.current === "idle" ||
        screenShareActiveRef.current ||
        showCaptureDropBannerRef.current ||
        desktopLiveRef.current
      ) return;

      const now = Date.now();
      const COOLDOWN_MS = captureAlertCountRef.current === 0 ? 2 * 60 * 1000 : 5 * 60 * 1000;
      if (now - lastCaptureAlertTimeRef.current < COOLDOWN_MS) return;

      // Show the amber banner, fire OS notification, and log to DB
      setBannerReason('screenshare');
      setShowCaptureDropBanner(true);
      notifyVA("⚠️ Screenshots not running", "Open MinuteFlow and reshare your screen to continue tracking.");
      captureAlertIdRef.current = null;
      captureAlertCountRef.current += 1;
      lastCaptureAlertTimeRef.current = now;

      fetch("/api/capture-alerts", { method: "POST" })
        .then((r) => r.json())
        .then((data: { id?: number }) => {
          if (data.id) captureAlertIdRef.current = data.id;
        })
        .catch(console.error);
    }, 30 * 1000);

    return () => {
      if (captureMonitorRef.current) clearInterval(captureMonitorRef.current);
    };
  }, [sessionState]);

  // ─── SCE heartbeat monitor ─────────────────────────────────
  // Every 2 min while clocked in: check if the extension last_seen is stale (>5 min).
  // If so and screenshare is also inactive, trigger the amber banner so the VA
  // Track whether the extension is capturing, so the in-page path knows to stand
  // down. Deliberately separate from the banner check below, which stops polling
  // once it has something to show — this needs an answer every cycle.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    const refresh = async () => {
      const { data } = await supabase
        .from("extension_heartbeats")
        .select("last_seen")
        .eq("user_id", userId)
        .maybeSingle();
      if (cancelled) return;
      const staleMs = data?.last_seen ? Date.now() - new Date(data.last_seen).getTime() : Infinity;
      extensionLiveRef.current = staleMs <= 5 * 60 * 1000;
    };

    refresh();
    const interval = setInterval(refresh, 2 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [userId]);

  // Client orgs this VA belongs to, with whichever Quick Pick actions each
  // client has turned on for their own team — feeds the extra sections
  // ProjectSidebar renders below the fixed, agency-wide ones.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("organization_members")
        .select("organization_id, organizations(name, quick_pick_message, quick_pick_planning)")
        .eq("va_id", userId)
        .eq("status", "active");
      if (cancelled || !data) return;
      setClientQuickPicks(
        data
          .map((row) => {
            const org = row.organizations as unknown as
              | { name: string; quick_pick_message: boolean; quick_pick_planning: boolean }
              | null;
            if (!org) return null;
            return {
              organizationId: row.organization_id as string,
              orgName: org.name,
              message: org.quick_pick_message,
              planning: org.quick_pick_planning,
            };
          })
          .filter((c): c is NonNullable<typeof c> => c !== null)
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // ─── Desktop heartbeat monitor ──────────────────────────────
  // Desktop sends a heartbeat every 30s while open (see desktopHeartbeat.ts).
  // Two missed beats means it's genuinely closed, not a slow tick — same
  // staleness window the extension's own check above uses.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    const refresh = async () => {
      const { data } = await supabase
        .from("desktop_heartbeats")
        .select("last_seen")
        .eq("user_id", userId)
        .maybeSingle();
      if (cancelled) return;
      const staleMs = data?.last_seen ? Date.now() - new Date(data.last_seen).getTime() : Infinity;
      desktopLiveRef.current = staleMs <= 60 * 1000;
      setDesktopLive(desktopLiveRef.current);
    };

    refresh();
    const interval = setInterval(refresh, 30 * 1000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [userId]);

  // One fresh look at the desktop heartbeat, for the moments that would ask
  // the VA to share their screen (page load, starting a task) — they can come
  // before the 30s poll above has answered. When desktop is open the web page
  // neither asks nor captures: desktop is the capture app (Toni, 2026-12-11).
  const isDesktopLiveNow = useCallback(async (): Promise<boolean> => {
    if (desktopLiveRef.current) return true;
    if (!userId) return false;
    const { data } = await supabase
      .from("desktop_heartbeats")
      .select("last_seen")
      .eq("user_id", userId)
      .maybeSingle();
    const live = Boolean(data?.last_seen) && Date.now() - new Date(data!.last_seen as string).getTime() <= 60 * 1000;
    desktopLiveRef.current = live;
    setDesktopLive(live);
    return live;
  }, [userId, supabase]);

  // knows to reshare screen as a fallback.
  useEffect(() => {
    if (sceCheckRef.current) clearInterval(sceCheckRef.current);
    if (sessionState === "idle" || !userId) return;

    const checkSce = async () => {
      if (sessionStateRef.current === "idle" || screenShareActiveRef.current || showCaptureDropBannerRef.current || desktopLiveRef.current) return;
      const { data } = await supabase
        .from("extension_heartbeats")
        .select("last_seen")
        .eq("user_id", userId)
        .single();
      // Treat missing heartbeat (never logged in) as stale — no record = extension offline
      const staleMs = data?.last_seen
        ? Date.now() - new Date(data.last_seen).getTime()
        : Infinity;
      if (staleMs > 5 * 60 * 1000) {
        setBannerReason('sce');
        setShowCaptureDropBanner(true);
        notifyVA("⚠️ Screenshots paused", "Your SCE extension went offline. Open MinuteFlow to reshare your screen.");
        captureAlertIdRef.current = null;
        fetch("/api/capture-alerts", { method: "POST" })
          .then((r) => r.json())
          .then((d: { id?: number }) => { if (d.id) captureAlertIdRef.current = d.id; })
          .catch(console.error);
      }
    };

    sceCheckRef.current = setInterval(checkSce, 2 * 60 * 1000);
    return () => {
      if (sceCheckRef.current) clearInterval(sceCheckRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionState, userId]);

  // ─── Request notification permission on page load ─────────
  // Do this early so off-tab alerts work before the VA even clocks in.
  useEffect(() => {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }, []);

  // ─── Initial Data Load ────────────────────────────────────
  // userId comes from SessionContext, which gets it from the server layout
  // (see (app)/layout.tsx) — no separate client-side auth.getUser() needed here.

  useEffect(() => {
    if (!userId) return;

    async function loadData() {
      setLoading(true);
      try {

      // Everything that doesn't depend on "Working for" starts at once,
      // side by side with it — each round trip from the Philippines costs
      // ~0.6s, and the whole page waits on this load. Only the time logs
      // need the place, so only they wait for it.
      const workPlacePromise = loadWorkPlace();
      const clientOnlyPromise = fetchClientOnlyVas(); // never rejects; empty on failure
      const placeFreePromise = Promise.all([
        supabase.from("profiles").select("*").eq("id", userId!).single(),
        supabase.from("sessions").select("*").eq("user_id", userId!).maybeSingle(),
        supabase.from("profiles").select("*"),
        supabase.from("sessions").select("*"),
      ]);

      // Your Team and the Activity Log show only the place this person is
      // working in now ("Working for"): the agency's, or that client team's.
      const { place, peopleIds } = await workPlacePromise;
      const onClientTeam = Boolean(place && !place.agency);

      const [[profileRes, sessionRes, allProfilesRes, allSessionsRes], logsRes] = await Promise.all([
        placeFreePromise,
        filterToPlace(supabase.from("time_logs").select("*"), place)
          .gte("start_time", activityLogFloorIso())
          .order("start_time", { ascending: false }),
      ]);

      if (profileRes.data) {
        setProfile(profileRes.data);
        setRole(profileRes.data.role || "va");
        // Show extension install popup on first login if required
        if (profileRes.data.requires_extension && !profileRes.data.extension_popup_shown) {
          setShowExtensionPopup(true);
        }
      }

      // Process session (context owns sessionState/elapsed/timer; dashboard syncs local session obj + active task)
      if (sessionRes.data) {
        const s = sessionRes.data as Session;
        setSession(s);

        if (s.clocked_in) {
          if (s.active_task && !s.active_task.isBreak) {
            setActiveTask(s.active_task);
            // Restore the active log ID so Capture Now works after a page refresh
            if (s.active_task.logId) {
              activeLogIdRef.current = parseInt(s.active_task.logId, 10);
            }
          }
        }
      }

      // Team members (filter out inactive VAs)
      if (allProfilesRes.data && allSessionsRes.data) {
        const sessionsMap = new Map<string, Session>();
        // Someone working for another place right now isn't working here.
        (allSessionsRes.data as Session[]).forEach((s) =>
          sessionsMap.set(s.user_id, sessionForPlace(s, place))
        );
        // Client-only VAs work for a client team, not the agency. On a client
        // team it's that team's members instead (client-only VAs included).
        const { ids: clientOnlyIds } = onClientTeam ? { ids: new Set<string>() } : await clientOnlyPromise;
        const members = peopleInPlace(allProfilesRes.data as Profile[], place, peopleIds)
          // A client isn't a team member — without this, every client who
          // signs up would show up mixed into the internal staff roster.
          .filter((p) => p.is_active !== false && p.role !== "client" && !clientOnlyIds.has(p.id))
          .map((p) => ({
            profile: p,
            session: sessionsMap.get(p.id) || null,
          }));
        setTeamMembers(members);
      }

      // Time logs
      if (logsRes.data) setTimeLogs(logsRes.data as TimeLog[]);

      // Gap-fill detection removed: clocking in means time is always running.
      // There is no untracked gap for a clocked-in VA regardless of active task state.

      // Screenshots for the logs actually on screen, grouped by log_id. Scoped to
      // those logs rather than fetched table-wide: an unscoped select returns the
      // oldest 1000 rows a viewer is allowed to see, which for a VA with thousands
      // of stored shots meant today's never arrived (see src/lib/screenshots.ts).
      if (logsRes.data) {
        const shots = await fetchScreenshotsForLogs(
          supabase,
          (logsRes.data as TimeLog[]).map((l) => l.id)
        );
        setScreenshots(groupScreenshotsByLog(shots));
      }

      // After load: recover any pending capture requests missed during page refresh.
      // If the VA refreshed their browser while a capture request was in-flight,
      // the INSERT realtime event was missed. We catch those here.
      if (userId && activeLogIdRef.current) {
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
        const { data: pendingCaptures } = await supabase
          .from("capture_requests")
          .select("id")
          .eq("target_user_id", userId)
          .eq("status", "pending")
          .gte("created_at", fiveMinutesAgo);

        if (pendingCaptures && pendingCaptures.length > 0) {
          for (const req of pendingCaptures) {
            const logId = activeLogIdRef.current;
            const blob = await captureFrame();
            if (!blob) {
              await supabase
                .from("capture_requests")
                .update({ status: "failed", completed_at: new Date().toISOString() })
                .eq("id", req.id);
              continue;
            }
            const uploadForm = new FormData();
            uploadForm.append("file", blob, "screenshot.png");
            uploadForm.append("userId", userId);
            uploadForm.append("logId", String(logId));
            uploadForm.append("screenshotType", "remote");
            uploadForm.append("captureRequestId", String(req.id));
            const uploadRes = await fetch("/api/upload-screenshot", { method: "POST", body: uploadForm });
            if (!uploadRes.ok) {
              await supabase
                .from("capture_requests")
                .update({ status: "failed", completed_at: new Date().toISOString() })
                .eq("id", req.id);
              continue;
            }
            const { screenshot: ssData } = await uploadRes.json();
            await supabase
              .from("capture_requests")
              .update({
                status: "completed",
                log_id: logId,
                screenshot_id: ssData?.id ?? null,
                completed_at: new Date().toISOString(),
              })
              .eq("id", req.id);
            if (ssData) {
              setScreenshots((prev) => ({
                ...prev,
                [logId]: [...(prev[logId] || []), ssData as TaskScreenshot],
              }));
            }
          }
        }
      }

      } catch (err) {
        console.error("[Dashboard] loadData error:", err);
      } finally {
        setLoading(false);
      }
    }

    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // ─── Re-share prompt on page load (stream drops on refresh) ──
  // If VA reloads the page mid-session, their screen share stream is gone.
  // Detect this once after initial data load and prompt them to re-share.
  // Never when the MinuteFlow desktop app is open: it does the capturing now
  // (Toni, 2026-12-11), and the page asking to share the screen on every
  // refresh was the most visible nag. Checked fresh here rather than through
  // desktopLiveRef, whose first poll may not have landed yet on page load.
  useEffect(() => {
    if (loading) return;
    if (streamPromptOnLoadRef.current) return;
    streamPromptOnLoadRef.current = true; // Only run once
    if (sessionState === "clocked-in" && activeTask && !screenShareActive) {
      void (async () => {
        if (await isDesktopLiveNow()) return;
        notifyVA("⚠️ Screenshots stopped", "Your screen share stopped. Open MinuteFlow and re-share your screen.");
        setShowScreenShareAlert(true);
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, sessionState, activeTask, screenShareActive, notifyVA]);

  // ─── Screenshot polling (refresh counts every 15s) ───────
  // Runs for VAs too — they see their own shots in the Activity Log, and skipping
  // the refresh for them meant a shot taken after page load never appeared.
  useEffect(() => {
    if (!userId) return;
    // Only asks for shots newer than the newest one already on screen, and
    // skips the check while the tab is in the background (VAs keep this tab
    // open all day behind their work) — it catches up on the next tick.
    const interval = setInterval(async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const logIds = timeLogsRef.current.map((l) => l.id);
      if (logIds.length === 0) return;
      const shots = await fetchScreenshotsForLogs(supabase, logIds, maxShotIdRef.current);
      if (shots.length > 0) setScreenshots((prev) => mergeScreenshotsByLog(prev, shots));
    }, 15000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // ─── In-app message polling ──────────────────────────────
  useEffect(() => {
    if (!userId) return;

    async function fetchMessages() {
      const { data } = await supabase
        .from("messages")
        .select("*")
        .eq("target_user_id", userId!)
        .eq("read", false)
        .order("created_at", { ascending: false });

      if (data && data.length > 0) {
        // Fetch sender names
        const senderIds = [...new Set((data as Message[]).map((m) => m.sender_id))];
        const { data: senderProfiles } = await supabase
          .from("profiles")
          .select("id, full_name")
          .in("id", senderIds);
        const senderMap = new Map((senderProfiles || []).map((p: { id: string; full_name: string }) => [p.id, p.full_name]));

        setMessages(
          (data as Message[]).map((m) => ({
            ...m,
            senderName: senderMap.get(m.sender_id) || "Admin",
          }))
        );
      }
    }

    fetchMessages();
    const interval = setInterval(fetchMessages, 10000); // Poll every 10s

    // Also listen for realtime inserts
    const channel = supabase
      .channel("messages-for-user")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "messages", filter: `target_user_id=eq.${userId}` },
        () => fetchMessages()
      )
      .subscribe();

    return () => {
      clearInterval(interval);
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Follow another device changing the task this tab is showing. The desktop
  // app's Break closes the running log and opens a new one, so the card here
  // kept pointing at the old, already-closed log: its timer counted straight
  // through the break, and the next stopCurrentTask() on this tab rewrote
  // that old log's end_time to "now" — overlapping the break and the resumed
  // log and billing those minutes twice. Deliberately narrow: only
  // acts when the session names a different log than the one this tab shows
  // (a new task appears here too, e.g. after a desktop Resume, so the card
  // comes back), and never while this tab is mid-action (its own writes
  // produce the same realtime event and are already handled by that flow).
  const activeTaskRef = useRef<ActiveTask | null>(null);
  useEffect(() => { activeTaskRef.current = activeTask; }, [activeTask]);
  useEffect(() => {
    if (!userId) return;
    const channel = supabase
      .channel(`dash-active-task-${userId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "sessions", filter: `user_id=eq.${userId}` },
        (payload) => {
          if (payload.eventType === "DELETE" || sessionActionPendingRef.current) return;
          const row = payload.new as Session;
          const current = activeTaskRef.current;
          const next = row.active_task as ActiveTask | null;
          // Cleared elsewhere (Stop, Submit, or Clock Out on another device
          // or tab) with nothing replacing it — this tab was still showing
          // the old task as active, ticking forever against an already-
          // closed log. Confirmed live, 2026-11-04: stopping a task on
          // desktop left a still-open web tab displaying it as running
          // indefinitely, looking exactly like a duplicate/stuck entry even
          // though the database had already closed it cleanly. The original
          // "only acts on a new logId" narrowing above was deliberately kept
          // for the Break-overlap fix this effect exists for; this just
          // additionally covers the "nothing is active anymore" case it left out.
          if (current && (!row.clocked_in || !next?.logId)) {
            captureTimersRef.current.forEach((t) => clearTimeout(t));
            captureTimersRef.current = [];
            if (captureWorkerRef.current) {
              captureWorkerRef.current.postMessage({ type: "stop" });
            }
            activeLogIdRef.current = null;
            setSession((prev) => (prev ? { ...prev, active_task: null } : prev));
            setActiveTask(null);
            return;
          }
          if (!row.clocked_in || !next?.logId || next.logId === current?.logId) return;
          // Nothing showing and the new state is a break: nothing to clear.
          if (!current && next.isBreak) return;
          setSession((prev) => (prev ? { ...prev, active_task: next } : prev));
          if (next.isBreak) {
            setActiveTask(null);
          } else {
            setActiveTask(next);
            activeLogIdRef.current = parseInt(next.logId, 10);
          }
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const dismissMessage = useCallback(
    async (messageId: number) => {
      await supabase.from("messages").update({ read: true }).eq("id", messageId);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    },
    [supabase]
  );

  // Each toast dismisses itself the same way the × button does — marked read,
  // not just hidden — so it doesn't reappear on the next 10s poll. One timer
  // per message id, scheduled exactly once (a ref survives the poll re-running
  // fetchMessages and rebuilding the array); cleared early if the message is
  // gone from the list before it fires (× clicked, or read from elsewhere).
  const autoDismissTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    for (const m of messages) {
      if (autoDismissTimers.current.has(m.id)) continue;
      const timer = setTimeout(() => {
        autoDismissTimers.current.delete(m.id);
        void dismissMessage(m.id);
      }, 8000);
      autoDismissTimers.current.set(m.id, timer);
    }
    for (const [id, timer] of autoDismissTimers.current) {
      if (!messages.some((m) => m.id === id)) {
        clearTimeout(timer);
        autoDismissTimers.current.delete(id);
      }
    }
  }, [messages, dismissMessage]);
  useEffect(() => {
    const timers = autoDismissTimers.current;
    return () => { for (const t of timers.values()) clearTimeout(t); };
  }, []);

  // ─── Capture Requests (admin "Capture Now") ───────────────
  useEffect(() => {
    if (!userId) return;

    const channel = supabase
      .channel("capture-requests-for-user")
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "capture_requests",
          filter: `target_user_id=eq.${userId}`,
        },
        async (payload) => {
          const request = payload.new as { id: number; status: string };
          if (request.status !== "pending") return;

          const logId = activeLogIdRef.current;
          if (!logId) {
            await supabase
              .from("capture_requests")
              .update({ status: "failed", completed_at: new Date().toISOString() })
              .eq("id", request.id);
            return;
          }

          const blob = await captureFrame();
          if (!blob) {
            await supabase
              .from("capture_requests")
              .update({ status: "failed", completed_at: new Date().toISOString() })
              .eq("id", request.id);
            return;
          }

          const liveUploadForm = new FormData();
          liveUploadForm.append("file", blob, "screenshot.png");
          liveUploadForm.append("userId", userId);
          liveUploadForm.append("logId", String(logId));
          liveUploadForm.append("screenshotType", "remote");
          liveUploadForm.append("captureRequestId", String(request.id));
          const liveUploadRes = await fetch("/api/upload-screenshot", { method: "POST", body: liveUploadForm });
          if (!liveUploadRes.ok) {
            await supabase
              .from("capture_requests")
              .update({ status: "failed", completed_at: new Date().toISOString() })
              .eq("id", request.id);
            return;
          }
          const { screenshot: ssData } = await liveUploadRes.json();

          await supabase
            .from("capture_requests")
            .update({
              status: "completed",
              log_id: logId,
              screenshot_id: ssData?.id ?? null,
              completed_at: new Date().toISOString(),
            })
            .eq("id", request.id);

          if (ssData) {
            setScreenshots((prev) => ({
              ...prev,
              [logId]: [...(prev[logId] || []), ssData as TaskScreenshot],
            }));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // ─── Session heartbeat (keeps updated_at fresh for stale detection) ───
  useEffect(() => {
    if (!userId || sessionState === "idle") return;
    const heartbeat = setInterval(async () => {
      await supabase
        .from("sessions")
        .update({ updated_at: new Date().toISOString() })
        .eq("user_id", userId);
    }, 60_000); // every 60 seconds
    return () => clearInterval(heartbeat);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, sessionState]);

  // ─── Stop Task (defined early so clockOut can reference it) ─

  const stopCurrentTask = useCallback(async () => {
    if (!activeTask?.logId || !userId) return;
    const now = new Date().toISOString();
    const logId = parseInt(activeTask.logId, 10);
    // Guard: ensure duration is never negative (clock skew protection)
    const startMs = activeTask.start_time ? new Date(activeTask.start_time).getTime() : Date.now();
    const durationMs = Math.max(0, new Date(now).getTime() - startMs);

    if (logId) {
      const { error: closeError } = await supabase
        .from("time_logs")
        .update({ end_time: now, duration_ms: durationMs })
        .eq("id", logId);

      if (closeError) {
        // Don't clear the on-screen "active task" if the DB row is still open —
        // that would make a running task look like it silently stopped, when it's
        // actually still live in the database with no end_time. Leave the UI
        // matching reality so the VA notices and can retry, instead of orphaning
        // an open log that only surfaces later as a corrupted multi-hour entry.
        console.error("[stopCurrentTask] failed to close log", logId, closeError.message);
        alert("Couldn't stop the current task (it's still being tracked): " + closeError.message + ". Please try again.");
        return;
      }

      setTimeLogs((prev) =>
        prev.map((log) =>
          log.id === logId
            ? { ...log, end_time: now, duration_ms: durationMs }
            : log
        )
      );
    }

    const { error: stopSessionError } = await supabase.from("sessions").upsert(
      {
        user_id: userId,
        clocked_in: true,
        clock_in_time: session?.clock_in_time || now,
        active_task: null,
        updated_at: now,
      },
      { onConflict: "user_id" }
    );
    if (stopSessionError) {
      console.error("[stopCurrentTask] session upsert failed:", stopSessionError.message);
    }

    // The assignment itself stays "in_progress" — Stop just pauses the
    // timer, it doesn't send the task back to on_queue (Toni's call,
    // 2026-11-03, reversing the Phase 1 auto-demote). A task left
    // in_progress with nothing running behind it is expected: the Start
    // button already shows again for any in_progress task that isn't the
    // live active one, so it's always one click to resume.

    // Stop the capture sequence for the closed task (keep the screen-share
    // stream alive — the next task may schedule its own captures). Inlined
    // instead of clearCaptureTimers() because that callback is declared later.
    captureTimersRef.current.forEach((t) => clearTimeout(t));
    captureTimersRef.current = [];
    if (captureWorkerRef.current) {
      captureWorkerRef.current.postMessage({ type: "stop" });
    }
    activeLogIdRef.current = null;

    setActiveTask(null);
    setSession((prev) => (prev ? { ...prev, active_task: null } : prev));
  }, [activeTask, userId, supabase, session]);

  // Closes a stray open log surfaced by the Clock Out gate directly — same
  // close-the-row logic as stopCurrentTask above, generalized to any open
  // log rather than just whatever's in activeTask. A blocked task here is
  // exactly the invisible, already-submitted-but-still-running log that has
  // no Stop button reachable anywhere else in the app (confirmed live, two
  // independent reports, 2026-11-04) — this is the escape hatch for it,
  // and for anything else that might leave a log open this way in the future.
  const stopBlockedTask = useCallback(
    async (task: { id: number; task_name: string; logId: number; start_time: string }) => {
      if (!userId) return;
      setStoppingBlockedLogId(task.logId);
      try {
        const now = new Date().toISOString();
        const durationMs = Math.max(0, new Date(now).getTime() - new Date(task.start_time).getTime());
        const { error } = await supabase
          .from("time_logs")
          .update({ end_time: now, duration_ms: durationMs })
          .eq("id", task.logId);
        if (error) {
          alert("Couldn't stop that task: " + error.message + ". Please try again.");
          return;
        }
        setTimeLogs((prev) =>
          prev.map((log) => (log.id === task.logId ? { ...log, end_time: now, duration_ms: durationMs } : log))
        );
        // If the UI still thinks this one is active (shouldn't normally
        // happen — a blocked task is by definition not reachable any other
        // way — but cheap to cover), clear it too.
        if (activeTask?.logId === String(task.logId)) {
          setActiveTask(null);
          await supabase.from("sessions").upsert(
            {
              user_id: userId,
              clocked_in: true,
              clock_in_time: session?.clock_in_time || now,
              active_task: null,
              updated_at: now,
            },
            { onConflict: "user_id" }
          );
          setSession((prev) => (prev ? { ...prev, active_task: null } : prev));
        }
        setClockOutBlockedTasks((prev) => {
          const next = (prev ?? []).filter((t) => t.logId !== task.logId);
          return next.length > 0 ? next : null;
        });
      } finally {
        setStoppingBlockedLogId(null);
      }
    },
    [userId, supabase, activeTask, session]
  );

  // Sweeps up ANY open log for this user — Break included. One activity runs
  // at a time, no exceptions; a Break-category log left open (whether started
  // from the dedicated Break button or by picking "Break" as a category in
  // the task wizard) must close exactly like any other task would when
  // something else starts, or it just keeps running "live" forever alongside
  // the new activity.
  const closeOpenLogs = useCallback(
    async (now: string, excludeLogId?: number, minAgeMs?: number) => {
      if (!userId) return;

      let query = supabase
        .from("time_logs")
        .select("id, start_time, assigned_task_id")
        .eq("user_id", userId)
        .is("end_time", null)
        .neq("category", "Clock Out");

      if (excludeLogId !== undefined) {
        query = query.neq("id", excludeLogId);
      }
      if (minAgeMs !== undefined) {
        // Never touch anything that started too recently to be a genuine
        // orphan — protects against the id-exclusion race below.
        const cutoff = new Date(new Date(now).getTime() - minAgeMs).toISOString();
        query = query.lt("start_time", cutoff);
      }

      const { data: openLogs } = await query;

      if (openLogs && openLogs.length > 0) {
        type ClosedLog = { id: number; end_time: string; duration_ms: number };
        const closedLogs: ClosedLog[] = [];

        for (const openLog of openLogs) {
          // A log that crossed org midnight AND has been open 8h+ is one
          // somebody walked away from, and closes at 23:59:59.999 of the day
          // it started so overnight/weekend stragglers don't get impossibly
          // long durations. Crossing midnight alone doesn't count — see
          // cappedCloseTime.
          const { endTime, durationMs: duration_ms } = cappedCloseTime(openLog.start_time, now, orgTimezone);
          closedLogs.push({ id: openLog.id, end_time: endTime, duration_ms });

          await supabase
            .from("time_logs")
            .update({ end_time: endTime, duration_ms })
            .eq("id", openLog.id);
        }

        setTimeLogs((prev) =>
          prev.map((log) => {
            const closed = closedLogs.find((c) => c.id === log.id);
            if (closed && !log.end_time) {
              return {
                ...log,
                end_time: closed.end_time,
                duration_ms: closed.duration_ms,
              } as TimeLog;
            }
            return log;
          })
        );

        // No demotion here (Toni's call, 2026-11-03) — closing a log never
        // sends its assignment back to on_queue; it stays in_progress until
        // Submit, same as every other close path below.
      }
    },
    [supabase, userId, orgTimezone]
  );

  // ─── Auto-close stale open logs on page load ──────────────
  // Two layers of protection, because either alone still raced in testing:
  // 1. Guard on `loading` — session starts as null before the initial fetch
  //    resolves, so without this the very first fire computed activeLogId as
  //    undefined and closed every open log with no exclusion at all.
  // 2. A minimum age (2 min) on top of the id exclusion — session.active_task
  //    is written by a *separate*, later upsert in startTask (after the log
  //    insert). If a refresh lands in that gap, session hasn't caught up to
  //    the brand-new log yet even once `loading` is false, so id-exclusion
  //    alone still couldn't recognize it and this sweep closed a task within
  //    milliseconds of it starting. Because that close path never touches
  //    sessions.active_task, the session row kept claiming the (now-closed)
  //    task was still live — the UI showed a running timer for a task that
  //    had already stopped accumulating time in the database. Requiring the
  //    log to be at least 2 minutes old means a task that just started can
  //    never be touched here regardless of session's state, while genuinely
  //    orphaned logs (crash, closed laptop) are always much older than that
  //    by the time the VA reloads.
  useEffect(() => {
    if (!userId || loading) return;
    const now = new Date().toISOString();
    const activeLogId = session?.active_task?.logId
      ? parseInt(session.active_task.logId, 10)
      : undefined;
    closeOpenLogs(now, activeLogId, 2 * 60 * 1000);
  }, [userId, loading, closeOpenLogs, session]);

  // ─── Close-the-gap safety net: recover from an ended break with no active task ──────────
  // endBreak() clears active_task and relies on pure client state (auto-resume, or
  // showNextActivityModal) to get the VA into a new task. If the VA reloads,
  // disconnects, or otherwise never resolves that, they're left clocked in with no
  // running log. Runs once per page load — if a prior session was left in that gap
  // state, auto-resume the last task that was actually running before the break so
  // time keeps being logged instead of silently vanishing.
  const postBreakGapCheckedRef = useRef(false);
  useEffect(() => {
    if (!userId || !profile || !session) return;
    // One look per page load, at the first session seen (see postBreakGapDecision).
    // Marking it only after the "no active task" test let it fire later, mid
    // task-switch, and open the "Welcome Back!" window for no reason.
    const decision = postBreakGapDecision(postBreakGapCheckedRef.current, session);
    if (decision.markChecked) postBreakGapCheckedRef.current = true;
    if (!decision.run) return;

    let cancelled = false;
    (async () => {
      // Break included here — session.active_task being null doesn't mean
      // nothing is open; it can just mean the session row fell out of sync
      // with an orphaned Break log. Auto-resuming the last real task on top
      // of that would create the same kind of concurrent-log duplicate this
      // whole effect exists to avoid.
      const { data: openLogs } = await supabase
        .from("time_logs")
        .select("id")
        .eq("user_id", userId)
        .is("end_time", null)
        .neq("category", "Clock Out")
        .limit(1);
      if (cancelled || (openLogs && openLogs.length > 0)) return;

      const { data: lastLogs } = await supabase
        .from("time_logs")
        .select("*")
        .eq("user_id", userId)
        .neq("category", "Break")
        .neq("category", "Clock Out")
        .not("end_time", "is", null)
        .order("end_time", { ascending: false })
        .limit(1);
      if (cancelled || !lastLogs || lastLogs.length === 0) return;

      const lastLog = lastLogs[0] as TimeLog;
      // Just clocked in (the last entry is the Clocked In marker): nothing to
      // resume — stay clocked in with no task, as a fresh clock-in should.
      if (!isResumableLog(lastLog)) return;

      // A task the VA already marked Completed has nothing to resume —
      // silently reopening it as a fresh, ongoing log would duplicate
      // already-finished work with no way for the VA to know it happened.
      // Ask what's next instead, the same as the normal (non-gap) post-break
      // path already does for a completed task.
      if (lastLog.progress === "completed") {
        setNextActivityReason("break");
        setShowNextActivityModal(true);
        return;
      }

      const now = new Date().toISOString();
      const isBillable = isBillableCategory(lastLog.category);

      const { data: logData, error: autoResumeLogError } = await supabase
        .from("time_logs")
        .insert({
          user_id: userId,
          username: profile.username,
          full_name: profile.full_name,
          department: profile.department,
          position: profile.position,
          task_name: lastLog.task_name,
          category: lastLog.category,
          project: lastLog.project || null,
          account: lastLog.account || null,
          client_name: lastLog.client_name || null,
          // Keep a client-org task's time with that client — without this
          // the resumed log silently became agency time. Null for agency work.
          organization_id: lastLog.organization_id ?? null,
          start_time: now,
          billable: isBillable,
          billing_type: lastLog.billing_type || "hourly",
          task_rate: lastLog.task_rate ?? null,
          session_date: getCorrectSessionDate(session, orgTimezone),
        })
        .select()
        .single();
      if (cancelled) return;

      // Nobody asked for this resume, so there's no one to show an alert to.
      // Leaving the session without an active task is the honest outcome —
      // the VA sees they aren't tracking and can start a task themselves,
      // which beats a timer running against a row that doesn't exist.
      if (autoResumeLogError || !logData) {
        console.error("auto-resume: time_logs insert failed", autoResumeLogError);
        return;
      }

      const resumedTask: ActiveTask = {
        task_name: lastLog.task_name,
        category: lastLog.category,
        project: lastLog.project || "",
        account: lastLog.account || "",
        client_name: lastLog.client_name || "",
        client_memo: "",
        internal_memo: "",
        start_time: now,
        end_time: null,
        duration_ms: 0,
        logId: logData?.id?.toString() || "",
        _startMs: Date.now(),
        billing_type: lastLog.billing_type || "hourly",
        task_rate: lastLog.task_rate ?? undefined,
      };

      await supabase.from("sessions").upsert(
        {
          user_id: userId,
          clocked_in: true,
          clock_in_time: session.clock_in_time || now,
          active_task: resumedTask,
          updated_at: now,
        },
        { onConflict: "user_id" }
      );

      setActiveTask(resumedTask);
      setSession((prev) => (prev ? { ...prev, active_task: resumedTask } : prev));
      if (logData) {
        setTimeLogs((prev) => [logData as TimeLog, ...prev]);
      }
    })();

    return () => { cancelled = true; };
  }, [userId, profile, session, supabase, orgTimezone]);

  // ─── Actions ──────────────────────────────────────────────

  const clockIn = useCallback(async () => {
    // Blocked either by the per-person flag or by being Output Based, whose
    // work is paid per task rather than per hour. Checked before anything is
    // written, so a blocked attempt leaves no half-started shift behind.
    const blocked = clockInBlockedReason(profile);
    if (blocked) {
      alert(blocked);
      return;
    }
    // Clocking in/out itself stays open on Windows web — only starting a
    // tracked task is gated (see startTask, resumePreBreakTask,
    // resumeOnHoldTask). Toni's call, 2026-11-11: attendance marking isn't
    // what needs to move to the desktop app, running the timer is.
    // Check ref synchronously — state check alone has an async race that allows
    // double-clicks to both pass before either setState has landed.
    if (!userId || !profile || sessionActionPendingRef.current) return;
    setSessionActionPending(true); // also sets the ref via setActionPendingSync
    try {
      const now = new Date().toISOString();

      await closeOpenLogs(now, undefined, SWITCH_MIN_AGE_MS);

      // No default task log on clock-in (Toni's call, 2026-11-04) — it used to
      // silently drop everyone onto a "Planning" placeholder, which became the
      // mindless default instead of a conscious choice. VAs now land clocked-in
      // with no active task and either start a real task or deliberately pick
      // Planning/Sorting from Quick Pick.
      const clockInSessionDate = new Date().toLocaleDateString("en-CA", { timeZone: orgTimezone });

      const { error } = await supabase.from("sessions").upsert(
        {
          user_id: userId,
          clocked_in: true,
          clock_in_time: now,
          active_task: null,
          session_date: clockInSessionDate,
          updated_at: now,
        },
        { onConflict: "user_id" }
      );

      if (!error) {
        setSession((prev) => ({
          ...(prev || {
            id: 0,
            user_id: userId,
            clock_out_time: null,
            updated_at: now,
          }),
          clocked_in: true,
          clock_in_time: now,
          active_task: null,
          session_date: clockInSessionDate,
        } as Session));
        setActiveTask(null);
        await refreshSession();

        // Create a "Clocked In" time_log entry to mark the boundary — mirrors
        // the "Clocked Out" marker in performClockOut. Inserted already closed
        // (start_time === end_time, zero duration) so it's never an open log:
        // it can't trip the one-open-log constraint or need the SWITCH_MIN_AGE_MS
        // exemption the old running "Clock In" placeholder needed.
        if (profile) {
          const { data: clockInLog, error: clockInLogError } = await supabase
            .from("time_logs")
            .insert({
              user_id: userId,
              username: profile.username,
              full_name: profile.full_name,
              department: profile.department,
              position: profile.position,
              task_name: "Clocked In",
              category: "Clock In",
              start_time: now,
              end_time: now,
              duration_ms: 0,
              billable: false,
              session_date: clockInSessionDate,
            })
            .select()
            .single();

          // Deliberately not fatal — same reasoning as the Clocked Out marker:
          // zero-duration boundary row, losing it costs no tracked time.
          if (clockInLogError) {
            console.error("clockIn: Clocked In marker insert failed", clockInLogError);
          }
          if (clockInLog) {
            setTimeLogs((prev) => [clockInLog as TimeLog, ...prev]);
          }
        }

        // Request notification permission at clock-in so off-tab alerts work
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          Notification.requestPermission().catch(() => {});
        }

        // Check SCE at clock-in — alert immediately if extension isn't connected.
        // Not when the desktop app is open: it's the capture app now.
        if (userId && !(await isDesktopLiveNow())) {
          const { data: hb } = await supabase
            .from("extension_heartbeats")
            .select("last_seen")
            .eq("user_id", userId)
            .single();
          const sceStaleMs = hb?.last_seen
            ? Date.now() - new Date(hb.last_seen).getTime()
            : Infinity;
          if (sceStaleMs > 5 * 60 * 1000) {
            setBannerReason('sce-login');
            setShowCaptureDropBanner(true);
            notifyVA(
              "⚠️ Screen capture not connected",
              captureBannerText(captureAppRef.current, "sce-login").replace(/^⚠️ Screen capture not connected — p/, "P")
            );
          }
        }
      } else {
        console.error("clockIn: sessions upsert failed", error);
        notifyVA("⚠️ Clock In may not have registered", "Something went wrong saving your clock-in. Please refresh and check your status before continuing.");
      }
    } finally {
      setSessionActionPending(false);
    }
  }, [userId, profile, supabase, sessionActionPendingRef, notifyVA, refreshSession, isDesktopLiveNow]);

  const performClockOut = useCallback(async (mood?: 'bad' | 'neutral' | 'good' | null, dayRating?: number | null, dayRatingNote?: string, daySummary?: string) => {
    // Check ref synchronously — state check alone has an async race that allows
    // double-clicks to both pass before either setState has landed.
    if (!userId || sessionActionPendingRef.current) return;
    setSessionActionPending(true);
    const now = new Date().toISOString();

    // ─── Safety net: close any orphaned open logs before clocking out ───
    // Catches logs that were missed by state-based stopCurrentTask calls.
    //
    // Breaks are included. They used to be skipped, which left an open break row
    // behind whenever someone clocked out without pressing End Break first. That
    // was invisible — a break log with no end time contributes zero to every
    // total — until the one-active-log unique index made it fatal: the stale row
    // rejected that person's NEXT clock-in, with an error telling them to
    // refresh, which could not help. Nobody is on a break after clocking out, so
    // the break ends when the shift does.
    {
      const { data: orphanedLogs } = await supabase
        .from("time_logs")
        .select("id, start_time, assigned_task_id")
        .eq("user_id", userId)
        .is("end_time", null)
        .neq("category", "Clock Out");

      if (orphanedLogs && orphanedLogs.length > 0) {
        // A log abandoned overnight (across org midnight, open 8h+) caps at
        // end-of-day instead of billing the whole dead gap up to now — see
        // cappedCloseTime. This
        // orphan-close block missed that fix when it was applied to the other
        // three (Break flow, resumeOnHoldTask, startTask) — confirmed on
        // Shem's Aug 12 WebUpdate Processing row, which ran 26+ hours because
        // clocking out the next day billed the whole overnight gap.
        const closeTimes = new Map(orphanedLogs.map((o) => [o.id, cappedCloseTime(o.start_time, now, orgTimezone)]));
        for (const orphan of orphanedLogs) {
          const { endTime, durationMs } = closeTimes.get(orphan.id)!;
          await supabase
            .from("time_logs")
            .update({ end_time: endTime, duration_ms: durationMs })
            .eq("id", orphan.id);
        }
        setTimeLogs((prev) =>
          prev.map((log) => {
            const closed = closeTimes.get(log.id);
            if (closed && !log.end_time) {
              return { ...log, end_time: closed.endTime, duration_ms: closed.durationMs } as TimeLog;
            }
            return log;
          })
        );

        // No demotion (Toni's call, 2026-11-03) — see stopCurrentTask.
      }
    }

    const upsertPayload: Record<string, unknown> = {
      user_id: userId,
      clocked_in: false,
      clock_in_time: null,
      clock_out_time: now,
      active_task: null,
      updated_at: now,
    };
    if (mood) {
      upsertPayload.mood = mood;
    }
    if (dayRating) {
      upsertPayload.day_rating = dayRating;
    }
    if (dayRatingNote?.trim()) {
      upsertPayload.day_rating_note = dayRatingNote.trim();
    }

    const { error } = await supabase.from("sessions").upsert(
      upsertPayload,
      { onConflict: "user_id" }
    );

    if (!error) {
      // Persist mood to mood_logs for historical tracking
      if (mood) {
        const moodDate = getCorrectSessionDate(session, orgTimezone);
        await supabase.from("mood_logs").upsert(
          { user_id: userId, session_date: moodDate, mood },
          { onConflict: "user_id,session_date" }
        );
      }
      // Create a "Clocked Out" time_log entry to mark the boundary
      if (profile) {
        const { data: clockOutLog, error: clockOutLogError } = await supabase
          .from("time_logs")
          .insert({
            user_id: userId,
            username: profile.username,
            full_name: profile.full_name,
            department: profile.department,
            position: profile.position,
            task_name: "Clocked Out",
            category: "Clock Out",
            start_time: now,
            end_time: now,
            duration_ms: 0,
            billable: false,
            // Use the session's start date so the clock-out entry groups under
            // the same day as the rest of the shift (handles overnight clock-outs).
            session_date: getCorrectSessionDate(session, orgTimezone),
            // The end-of-day review's free-text summary rides on this marker
            // row as an internal_memo — Time Log's existing memo icon/expand
            // view picks it up for free, no new UI needed.
            internal_memo: daySummary?.trim() || null,
          })
          .select()
          .single();

        // Deliberately not fatal, unlike the start-side guards: this row is a
        // zero-duration marker, so losing it costs no tracked time, and
        // refusing to clock out would strand someone on the clock.
        if (clockOutLogError) {
          console.error("performClockOut: Clocked Out marker insert failed", clockOutLogError);
        }
        if (clockOutLog) {
          setTimeLogs((prev) => [clockOutLog as TimeLog, ...prev]);
        }
      }

      setSession((prev) =>
        prev
          ? {
              ...prev,
              clocked_in: false,
              clock_in_time: null,
              active_task: null,
              clock_out_time: now,
              mood: mood || null,
            }
          : prev
      );
      setActiveTask(null);
      await refreshSession();

      // Stop screen sharing and clear capture timers on clock out
      captureTimersRef.current.forEach((t) => clearTimeout(t));
      captureTimersRef.current = [];
      if (captureWorkerRef.current) {
        captureWorkerRef.current.postMessage({ type: "stop" });
      }
      stopStream();
      activeLogIdRef.current = null;
    } else {
      console.error("performClockOut: sessions upsert failed", error);
      notifyVA("⚠️ Clock Out may not have registered", "Something went wrong saving your clock-out. Please refresh and check your status before trying again.");
    }
    setSessionActionPending(false);
  }, [userId, profile, supabase, stopStream, refreshSession, sessionActionPendingRef, notifyVA, session, orgTimezone]);

  const clockOut = useCallback(async () => {
    if (!userId) return;

    // Clock Out gate — narrow version: block only on a task actively
    // in_progress right now. First built this against
    // assigned_task_assignees.status === "in_progress", but live-testing
    // caught that status column drifting stale with no running timer behind
    // it (22 rows stuck at in_progress on the test account with zero open
    // time_logs — leftover from well before this phase, not something
    // currently running) — so trusting it here would have permanently
    // locked a VA out of clocking out over data that was already wrong.
    // A genuinely open time_log is the one signal that can't go stale this
    // way: every close path (Stop, switch, Submit, the orphan sweeps) already
    // closes it the moment a task actually stops, so one being open always
    // means something is really running right now (Phase 3, Toni's call,
    // 2026-11-02).
    try {
      const { data: openLogs } = await supabase
        .from("time_logs")
        .select("id, assigned_task_id, task_name, start_time")
        .eq("user_id", userId)
        .is("end_time", null)
        .not("assigned_task_id", "is", null);
      const blocked = (openLogs ?? [])
        .filter((l) => l.assigned_task_id != null)
        .map((l) => ({
          id: l.assigned_task_id as number,
          task_name: l.task_name as string,
          logId: l.id as number,
          start_time: l.start_time as string,
        }));
      if (blocked.length > 0) {
        setClockOutBlockedTasks(blocked);
        return;
      }
    } catch {
      // Best-effort check — if it fails, fall through to clocking out rather
      // than trapping the VA over a network hiccup on the gate itself.
    }

    // No forced "close this task first" popup — performClockOut()'s own
    // orphan sweep already closes whatever's still open (including the
    // active task's log) and demotes its status correctly on its own
    // (Phase 1/2, Toni's call, 2026-11-02). The only thing shown now is the
    // end-of-day review (mood + day rating), and nothing in it is required.
    setShowClockOutModal(true);
  }, [userId, supabase]);

  const submitDayReviewAndClockOut = useCallback(async () => {
    setClockingOut(true);
    try {
      // Capture mood, day rating, and the free-text summary before resetting
      const savedMood = clockOutMood;
      const savedDayRating = clockOutRating;
      const savedDayRatingNote = clockOutRatingNote;
      const savedSummary = clockOutSummary;

      setShowClockOutModal(false);
      setClockOutMood(null);
      setClockOutRating(null);
      setClockOutRatingNote("");
      setShowClockOutRatingGuide(false);
      setClockOutSummary("");

      // Whatever's still running (including the active task) is closed by
      // performClockOut()'s own orphan sweep — nothing to do here.
      await performClockOut(savedMood, savedDayRating, savedDayRatingNote, savedSummary);
    } finally {
      setClockingOut(false);
    }
  }, [clockOutMood, clockOutRating, clockOutRatingNote, clockOutSummary, performClockOut]);

  const cancelClockOutModal = useCallback(() => {
    setShowClockOutModal(false);
    setClockOutMood(null);
    setClockOutRating(null);
    setClockOutRatingNote("");
    setShowClockOutRatingGuide(false);
    setClockOutSummary("");
  }, []);

  // Track if we're triggering the wizard for a break (vs switching tasks)
  const [breakPending, setBreakPending] = useState(false);

  // Actually start the break (called after wizard or directly).
  // closedTaskStatus is the status just chosen for the task being closed to
  // go on break ("Completed" / "In Progress" / "On Hold"), when there was
  // one — it decides what endBreak() does when the break ends.
  const doStartBreak = useCallback(async (closedTaskStatus?: string) => {
    // isStartingBreakRef blocks a double-click of Break itself.
    // sessionActionPendingRef is the same ref clockIn/clockOut/startTask/
    // endBreak/resumePreBreakTask/resumeOnHoldTask all check — without it,
    // Break and any of those could run concurrently (each with its own
    // "close open logs, then insert my own"), producing two overlapping
    // logs instead of one clean switch.
    if (!userId || !profile || isStartingBreakRef.current || sessionActionPendingRef.current) return;
    isStartingBreakRef.current = true;
    setSessionActionPending(true);
    try {
      const now = new Date().toISOString();

      // Close any orphaned break logs first, at their real elapsed length —
      // not 0, which used to make a break that was already running (e.g. one
      // started by picking "Break" as a category in the task wizard instead
      // of this button) look like it took no time when this ran again.
      const { data: orphanBreaksAtStart } = await supabase
        .from("time_logs")
        .select("id, start_time")
        .eq("user_id", userId)
        .eq("category", "Break")
        .is("end_time", null);
      for (const orphan of orphanBreaksAtStart ?? []) {
        await supabase
          .from("time_logs")
          .update({
            end_time: now,
            duration_ms: Math.max(
              0,
              new Date(now).getTime() - new Date(orphan.start_time as string).getTime()
            ),
          })
          .eq("id", orphan.id);
      }

      // Save current task info so we can resume after break
      if (activeTask && !activeTask.isBreak) {
        setPreBreakTask({ ...activeTask });
        setPreBreakTaskCompleted(closedTaskStatus === "Completed");
        await stopCurrentTask();
      } else {
        setPreBreakTask(null);
        setPreBreakTaskCompleted(false);
      }

      // Safety net: close ANY other open logs at DB level (the orphaned-break
      // sweep above already closed a stray Break; this catches anything else,
      // e.g. stopCurrentTask() bailing because activeTask.logId was empty —
      // a Clock In Planning log whose insert returned null).
      // closeOpenLogs caps an overnight-stale one at end-of-day
      // instead of billing the whole gap until now — this used to be a
      // separate, uncapped copy of that same close. The age floor keeps it
      // from closing a log some OTHER tab/action just created a moment ago.
      await closeOpenLogs(now, undefined, SWITCH_MIN_AGE_MS);

      // Create a break time log
      const { data: logData, error: breakLogError } = await supabase
        .from("time_logs")
        .insert({
          user_id: userId,
          username: profile.username,
          full_name: profile.full_name,
          department: profile.department,
          position: profile.position,
          task_name: "Break",
          category: "Break",
          account: "Virtual Concierge",
          client_name: "Toni Colina",
          start_time: now,
          billable: false,
          billing_type: "hourly",
          session_date: getCorrectSessionDate(session, orgTimezone),
        })
        .select()
        .single();

      // Your previous task was already closed above, so bailing here leaves you
      // clocked in with nothing running. Say so plainly rather than showing a
      // break timer that isn't being recorded.
      if (breakLogError || !logData) {
        alert(
          isDuplicateActiveLogError(breakLogError)
            ? "You're already tracking something else somewhere (another tab, device, or the extension?). Your previous task has been stopped — refresh this page to see your current status."
            : "Couldn't start your break: " +
                (breakLogError?.message || "unknown error") +
                ". Your previous task has been stopped and nothing is being tracked right now — try Break again."
        );
        return;
      }

      const breakTask: ActiveTask = {
        task_name: "Break",
        category: "Break",
        project: "",
        account: "",
        client_name: "",
        client_memo: "",
        internal_memo: "",
        start_time: now,
        end_time: null,
        duration_ms: 0,
        logId: logData?.id?.toString() || "",
        _startMs: Date.now(),
        isBreak: true,
        billing_type: "hourly",
      };

      await supabase.from("sessions").upsert(
        {
          user_id: userId,
          clocked_in: true,
          clock_in_time: session?.clock_in_time || now,
          active_task: breakTask,
          updated_at: now,
        },
        { onConflict: "user_id" }
      );

      setActiveTask(null);
      // Update local session state so endBreak can find the break logId
      setSession((prev) => prev ? { ...prev, active_task: breakTask } : prev);

      if (logData) {
        setTimeLogs((prev) => [logData as TimeLog, ...prev]);
      }
      await refreshSession();
    } finally {
      isStartingBreakRef.current = false;
      setSessionActionPending(false);
    }
  }, [userId, profile, supabase, session, activeTask, stopCurrentTask, refreshSession, sessionActionPendingRef, setSessionActionPending]);

  const startBreak = useCallback(async () => {
    if (!userId || !profile) return;

    // Silent, same as every other switch now — doStartBreak() already calls
    // stopCurrentTask() itself when there's a real (non-break) active task,
    // which carries its own demotion fix (Phase 1/2, Toni's call,
    // 2026-11-02). No forced wizard here anymore.
    await doStartBreak();
  }, [userId, profile, doStartBreak]);

  // Resume the pre-break task
  const resumePreBreakTask = useCallback(async () => {
    // Had no guard at all before — a double-click, or racing with any other
    // session action, could insert this task's log twice or alongside
    // another action's own insert. Shares the same ref every other
    // session-mutating action in this file checks.
    if (!preBreakTask || !userId || !profile || sessionActionPendingRef.current) return;
    // Resuming is still "running a task" — the same Windows-web gate
    // startTask() checks. See windowsWebBlockedReason's own comment.
    const windowsBlocked = windowsWebBlockedReason(profile, isWindowsBrowser());
    if (windowsBlocked) {
      alert(windowsBlocked);
      return;
    }
    setSessionActionPending(true);
    try {
    const now = new Date().toISOString();

    // No negotiations: close ALL open task logs at DB level first — the same
    // safety net startTask() already runs before every other task start.
    // endBreak() closes the break log itself right before calling this, but
    // that update has no result check of its own — relying on it alone is
    // exactly what let a break sit open for over an hour alongside a resumed
    // task on 2026-09-04 (Flordeliz). This re-checks the database directly
    // rather than trusting that the earlier close actually landed.
    //
    // Excludes anything younger than SWITCH_MIN_AGE_MS — a log some OTHER
    // tab or action just created is not what this is here to catch, and
    // closing it out from under that tab is exactly what happened to
    // Charinade on 2026-09-09 (see SWITCH_MIN_AGE_MS's own comment). The
    // Clock In marker log is exempted from that age check regardless — it's
    // never "someone else's" work, so there's no race to protect, and
    // leaving it exempt meant resuming within 30s of clocking in hit the
    // one-open-log DB constraint instead of switching cleanly (confirmed
    // live, 2026-11-04).
    {
      const gapCutoff = new Date(new Date(now).getTime() - SWITCH_MIN_AGE_MS).toISOString();
      const { data: openLogs } = await supabase
        .from("time_logs")
        .select("id, start_time, assigned_task_id")
        .eq("user_id", userId)
        .is("end_time", null)
        .neq("category", "Clock Out")
        .or(`start_time.lt.${gapCutoff},task_name.eq.Clock In`);

      if (openLogs && openLogs.length > 0) {
        const closeTimes = new Map(openLogs.map((o) => [o.id, cappedCloseTime(o.start_time, now, orgTimezone)]));
        for (const openLog of openLogs) {
          const { endTime, durationMs } = closeTimes.get(openLog.id)!;
          const { error: closeError } = await supabase
            .from("time_logs")
            .update({ end_time: endTime, duration_ms: durationMs })
            .eq("id", openLog.id);
          if (closeError) {
            // Bail rather than resume on top of a log that failed to close —
            // that's the exact overlapping situation this block prevents.
            alert("Couldn't resume your task (failed to close a leftover open log): " + closeError.message + ". Please try again.");
            return;
          }
        }
        setTimeLogs((prev) =>
          prev.map((log) => {
            const closed = closeTimes.get(log.id);
            if (closed && !log.end_time) {
              return { ...log, end_time: closed.endTime, duration_ms: closed.durationMs } as TimeLog;
            }
            return log;
          })
        );

        // No demotion (Toni's call, 2026-11-03) — see stopCurrentTask.
      }
    }

    const isBillable = isBillableCategory(preBreakTask.category);

    // The resumed log stays with the same client org as the pre-break one
    // (null for agency work) — the session's active_task doesn't carry it.
    const { data: preBreakLog } = preBreakTask.logId
      ? await supabase.from("time_logs").select("organization_id").eq("id", Number(preBreakTask.logId)).maybeSingle()
      : { data: null };

    const { data: logData, error: resumeLogError } = await supabase
      .from("time_logs")
      .insert({
        user_id: userId,
        username: profile.username,
        full_name: profile.full_name,
        department: profile.department,
        position: profile.position,
        task_name: preBreakTask.task_name,
        category: preBreakTask.category,
        project: preBreakTask.project || null,
        account: preBreakTask.account || null,
        client_name: preBreakTask.client_name || null,
        organization_id: (preBreakLog?.organization_id as string | null | undefined) ?? null,
        start_time: now,
        billable: isBillable,
        billing_type: preBreakTask.billing_type || "hourly",
        task_rate: preBreakTask.task_rate ?? null,
        session_date: getCorrectSessionDate(session, orgTimezone),
      })
      .select()
      .single();

    if (resumeLogError || !logData) {
      alert(
        isDuplicateActiveLogError(resumeLogError)
          ? "You're already tracking something else somewhere (another tab, device, or the extension?). Refresh this page to see your current status."
          : "Couldn't resume your task: " +
              (resumeLogError?.message || "unknown error") +
              ". Please try again — nothing is being tracked right now."
      );
      return;
    }

    // If the pre-break task was started from an Assigned Task, re-link this
    // new log to it the same way startTask() does — otherwise the resumed
    // log's assigned_task_id stays null, which hides it from the Clock Out
    // gate and from the assignment's own log_id pointer.
    if (preBreakTask.assignedTaskId && logData) {
      void setAssignedTaskStatus({
        assignedTaskId: preBreakTask.assignedTaskId,
        status: "in_progress",
        vaId: userId,
        logId: logData.id,
      });
    }

    const resumedTask: ActiveTask = {
      ...preBreakTask,
      start_time: now,
      end_time: null,
      duration_ms: 0,
      logId: logData?.id?.toString() || "",
      _startMs: Date.now(),
      isBreak: false,
    };

    await supabase.from("sessions").upsert(
      {
        user_id: userId,
        clocked_in: true,
        clock_in_time: session?.clock_in_time || now,
        active_task: resumedTask,
        updated_at: now,
      },
      { onConflict: "user_id" }
    );

    setActiveTask(resumedTask);
    if (logData) {
      setTimeLogs((prev) => [logData as TimeLog, ...prev]);
    }

    setPreBreakTask(null);
    setPreBreakTaskCompleted(false);
    } finally {
      setSessionActionPending(false);
    }
  }, [preBreakTask, userId, profile, supabase, session, orgTimezone, sessionActionPendingRef, setSessionActionPending]);

  const endBreak = useCallback(async () => {
    if (!userId || sessionActionPendingRef.current) return;
    setSessionActionPending(true);
    const now = new Date().toISOString();

    // Update the break log
    if (session?.active_task?.logId) {
      const logId = parseInt(session.active_task.logId, 10);
      if (logId) {
        // The row's own start_time is the fallback, not zero. breakStartTime
        // is client state and is gone after a refresh mid-break, which is how
        // Flordeliz's 26-minute break on 2026-08-28 was stored as 0 ms —
        // making it invisible to the totals and to the allowance maths.
        let breakDurationMs = breakStartTime
          ? Math.max(0, Date.now() - new Date(breakStartTime).getTime())
          : 0;
        if (breakDurationMs === 0) {
          const { data: breakRow } = await supabase
            .from("time_logs")
            .select("start_time")
            .eq("id", logId)
            .single();
          if (breakRow?.start_time) {
            breakDurationMs = Math.max(
              0,
              new Date(now).getTime() - new Date(breakRow.start_time).getTime()
            );
          }
        }
        const { error: closeBreakError } = await supabase
          .from("time_logs")
          .update({ end_time: now, duration_ms: breakDurationMs })
          .eq("id", logId);

        if (closeBreakError) {
          // This update failing silently — with nothing after it re-checking —
          // is exactly what let a break stay open for over an hour alongside a
          // resumed task on 2026-09-04. resumePreBreakTask() now re-verifies
          // and force-closes any still-open log itself, so this alone won't
          // repeat that incident, but the person should still know now rather
          // than finding out from a payroll report later.
          console.error("[endBreak] failed to close break log", logId, closeBreakError.message);
        }

        setTimeLogs((prev) =>
          prev.map((log) =>
            log.id === logId
              ? { ...log, end_time: now, duration_ms: breakDurationMs }
              : log
          )
        );
      }
    }

    // Close any other orphaned break logs for this user.
    //
    // This used to close them at duration_ms: 0 outright, so any break the
    // client had lost track of was recorded as having taken no time at all.
    // They are read first and closed at their real elapsed length instead.
    const { data: orphanBreaks } = await supabase
      .from("time_logs")
      .select("id, start_time")
      .eq("user_id", userId)
      .eq("category", "Break")
      .is("end_time", null);

    for (const orphan of orphanBreaks ?? []) {
      await supabase
        .from("time_logs")
        .update({
          end_time: now,
          duration_ms: Math.max(
            0,
            new Date(now).getTime() - new Date(orphan.start_time as string).getTime()
          ),
        })
        .eq("id", orphan.id);
    }

    await supabase.from("sessions").upsert(
      {
        user_id: userId,
        clocked_in: true,
        clock_in_time: session?.clock_in_time || now,
        active_task: null,
        updated_at: now,
      },
      { onConflict: "user_id" }
    );

    setActiveTask(null);
    setSession((prev) => (prev ? { ...prev, active_task: null } : prev));
    await refreshSession();
    setSessionActionPending(false);

    // Decide what happens to the task that was running before break, if any.
    // A task marked Completed has nothing to resume — asking "Resume or
    // Start New" for it is a non-question, so skip straight to logging the
    // next thing. Anything still open (In Progress / On Hold) just picks up
    // again automatically; no "Welcome Back" popup needed for that either.
    if (preBreakTask) {
      if (preBreakTaskCompleted) {
        setPreBreakTask(null);
        setPreBreakTaskCompleted(false);
        setNextActivityReason("break");
        setShowNextActivityModal(true);
      } else {
        await resumePreBreakTask();
      }
    }
  }, [userId, supabase, session, breakStartTime, preBreakTask, preBreakTaskCompleted, resumePreBreakTask, sessionActionPendingRef, refreshSession]);

  // Register dashboard's complex action handlers with context so the layout's SessionBanner
  // calls these (wizard flows, memos, etc.) instead of the simple context defaults.
  useEffect(() => {
    const actions: SessionActions = { clockIn, clockOut, startBreak, endBreak };
    return registerActions(actions);
  }, [registerActions, clockIn, clockOut, startBreak, endBreak]);

  // Resume an on-hold task (Play button from Activity Log)
  const resumeOnHoldTask = useCallback(async (log: TimeLog) => {
    // Also had no guard at all before — same shared ref as every other
    // session-mutating action in this file.
    if (!userId || !profile || sessionActionPendingRef.current) return;
    // Resuming is still "running a task" — the same Windows-web gate
    // startTask() checks. See windowsWebBlockedReason's own comment.
    const windowsBlocked = windowsWebBlockedReason(profile, isWindowsBrowser());
    if (windowsBlocked) {
      alert(windowsBlocked);
      return;
    }
    setSessionActionPending(true);
    try {
    const now = new Date().toISOString();

    // Stop current task if any
    if (activeTask && !activeTask.isBreak) {
      await stopCurrentTask();
    }

    // Safety net: close ANY other open logs at DB level, Break included — one
    // activity runs at a time, no exceptions. stopCurrentTask() bails if
    // activeTask.logId is empty (e.g. Clock In Planning log whose insert
    // returned null); this catches those orphaned logs too. closeOpenLogs
    // caps an overnight-stale one at end-of-day instead of billing the whole
    // gap until now.
    await closeOpenLogs(now);

    const isBillable = isBillableCategory(log.category);

    const { data: logData, error: onHoldLogError } = await supabase
      .from("time_logs")
      .insert({
        user_id: userId,
        username: profile.username,
        full_name: profile.full_name,
        department: profile.department,
        position: profile.position,
        task_name: log.task_name,
        category: log.category,
        project: log.project || null,
        account: log.account || null,
        client_name: log.client_name || null,
        start_time: now,
        billable: isBillable,
        billing_type: log.billing_type || "hourly",
        task_rate: log.task_rate ?? null,
        session_date: getCorrectSessionDate(session, orgTimezone),
      })
      .select()
      .single();

    if (onHoldLogError || !logData) {
      alert(
        isDuplicateActiveLogError(onHoldLogError)
          ? "You're already tracking something else somewhere (another tab, device, or the extension?). Refresh this page to see your current status."
          : "Couldn't resume that task: " +
              (onHoldLogError?.message || "unknown error") +
              ". Please try again — nothing is being tracked right now."
      );
      return;
    }

    const resumedTask: ActiveTask = {
      task_name: log.task_name,
      category: log.category,
      project: log.project || "",
      account: log.account || "",
      client_name: log.client_name || "",
      client_memo: "",
      internal_memo: "",
      start_time: now,
      end_time: null,
      duration_ms: 0,
      logId: logData?.id?.toString() || "",
      _startMs: Date.now(),
      isBreak: false,
      billing_type: log.billing_type || "hourly",
      task_rate: log.task_rate ?? null,
    };

    await supabase.from("sessions").upsert(
      {
        user_id: userId,
        clocked_in: true,
        clock_in_time: session?.clock_in_time || now,
        active_task: resumedTask,
        updated_at: now,
      },
      { onConflict: "user_id" }
    );

    setActiveTask(resumedTask);
    if (logData) {
      setTimeLogs((prev) => [logData as TimeLog, ...prev]);
    }
    } finally {
      setSessionActionPending(false);
    }
  }, [userId, profile, supabase, session, activeTask, stopCurrentTask, closeOpenLogs, orgTimezone, sessionActionPendingRef, setSessionActionPending]);

  // ─── Update progress status on a time_log (clickable badge) ───
  const updateLogProgress = useCallback(async (logId: number, progress: string) => {
    await supabase.from("time_logs").update({ progress }).eq("id", logId);
    setTimeLogs((prev) =>
      prev.map((log) =>
        log.id === logId ? { ...log, progress } as TimeLog : log
      )
    );
  }, [supabase]);

  // Forces the VA straight into logging the next activity instead of
  // dwelling on one that's already wrapped up — after a break ends with
  // nothing to resume (the old task was Completed), or right after
  // submitting the task they're currently clocked into (see
  // handleActiveTaskSubmitted). "reason" only changes the modal's title.
  const [showNextActivityModal, setShowNextActivityModal] = useState(false);
  const [nextActivityTab, setNextActivityTab] = useState<"log" | "assigned">("log");
  const [nextActivityReason, setNextActivityReason] = useState<"break" | "submit">("break");

  // ─── Screenshot utilities (must be before startTask) ──────

  /** Upload a blob directly to Google Drive and insert a task_screenshots record */
  const uploadScreenshot = useCallback(
    async (blob: Blob, logId: number, screenshotType: 'start' | 'progress' | 'end' | 'manual' | 'remote', captureRequestId?: number) => {
      if (!userId) return undefined;

      const form = new FormData();
      form.append("file", blob, "screenshot.png");
      form.append("userId", userId);
      form.append("logId", String(logId));
      form.append("screenshotType", screenshotType);
      form.append("source", "web");
      if (captureRequestId !== undefined) {
        form.append("captureRequestId", String(captureRequestId));
      }

      const res = await fetch("/api/upload-screenshot", { method: "POST", body: form });
      if (!res.ok) {
        console.error("Upload failed:", await res.text());
        return undefined;
      }

      const { screenshot: ssData } = await res.json();

      if (ssData) {
        setScreenshots((prev) => ({
          ...prev,
          [logId]: [...(prev[logId] || []), ssData as TaskScreenshot],
        }));
      }

      return ssData ?? undefined;
    },
    [userId]
  );

  /**
   * Log a screenshot failure to task_screenshots (no file, just a record of
   * what went wrong) — through /api/screenshot-marker, not a direct insert.
   * task_screenshots intentionally has no anon/authenticated grants (every
   * write goes through a service-role route), so a direct insert here was
   * rejected with 42501 every single time, forever — the exact bug the
   * extension already hit and fixed for its own marker path. This call site
   * just never got the same fix.
   */
  const logCaptureFailure = useCallback(
    async (logId: number, reason: string) => {
      if (!userId) return;
      try {
        const res = await fetch("/api/screenshot-marker", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId,
            logId,
            failureReason: reason,
            capturedAt: new Date().toISOString(),
            source: "web",
          }),
        });
        if (!res.ok) {
          console.error("[logCaptureFailure] marker insert failed:", await res.text());
        }
      } catch (err) {
        console.error("[logCaptureFailure] marker request failed:", err);
      }
    },
    [userId]
  );

  /** Capture a frame silently from the persistent stream. Returns true if captured. */
  const silentCapture = useCallback(
    async (logId: number, screenshotType: 'start' | 'progress' | 'end' | 'manual'): Promise<boolean> => {
      // Guard: skip if a capture is already in progress
      if (isCapturingRef.current) {
        console.warn(`[Screenshot] Skipped (${screenshotType}): another capture is already in progress.`);
        return false;
      }
      // This path captures the whole monitor, so it is the only one that can see
      // work outside Chrome — a video call, a design tool, a spreadsheet app. The
      // extension can only photograph a browser tab, which is why it used to own
      // the schedule and why an hour in a meeting came back as a row of blanks.
      // Whenever a screen share is running, this captures and the extension steps
      // aside instead.
      // Guard: the capture Worker fires on a fixed schedule against whatever
      // logId it was last told, with no idea whether that log is still open —
      // it only stops when told to. Every path that closes a log as a safety
      // net (task switch, break, force clock-out) does so with a raw DB
      // update and doesn't always follow up with a new task's capture
      // schedule, so a stale Worker can keep capturing against a closed log
      // for hours: real screenshots pile up on a row billing zero time, and
      // the actual worked time never gets a log of its own. Check before
      // capturing instead of trusting the schedule — inlined instead of
      // clearCaptureTimers() because that callback is declared later.
      if (screenshotType !== 'manual') {
        const { data: logCheck } = await supabase
          .from("time_logs")
          .select("end_time")
          .eq("id", logId)
          .single();
        if (logCheck?.end_time) {
          console.warn(`[Screenshot] Stopping: log ${logId} is already closed.`);
          captureTimersRef.current.forEach((t) => clearTimeout(t));
          captureTimersRef.current = [];
          if (captureWorkerRef.current) {
            captureWorkerRef.current.postMessage({ type: "stop" });
          }
          return false;
        }
      }
      // Guard: skip if something else already covered this slot — most likely
      // the desktop app, which captures on its own 5-minute schedule with no
      // idea this browser tab exists. The desktop app already checks for a
      // screenshot from here before capturing (autoCapture.ts's
      // slotAlreadyCovered, itself ported from the extension's own version);
      // this is the one capture path that never deferred to anyone, so two
      // independent schedules could land within a few minutes of each other.
      if (screenshotType !== 'manual') {
        const since = new Date(Date.now() - 4 * 60000).toISOString();
        const { data: covered } = await supabase
          .from("task_screenshots")
          .select("id")
          .eq("log_id", logId)
          .gte("captured_at", since)
          .neq("screenshot_type", "failed")
          .limit(1);
        if (covered && covered.length > 0) {
          console.info(`[Screenshot] Skipped (${screenshotType}): slot already covered for log ${logId}.`);
          return false;
        }
      }
      // Guard: enforce 45-second cooldown between captures (skip for 'end' and 'manual' — those are intentional)
      if (screenshotType !== 'end' && screenshotType !== 'manual') {
        const now = Date.now();
        const secsSinceLast = Math.round((now - lastCaptureTimeRef.current) / 1000);
        if (now - lastCaptureTimeRef.current < 45_000) {
          console.warn(`[Screenshot] Skipped (${screenshotType}): cooldown active (${secsSinceLast}s since last capture, need 45s).`);
          return false;
        }
      }
      isCapturingRef.current = true;
      try {
        const blob = await captureFrame();
        if (!blob) {
          const reason = "Screen share stream stopped. VA may have clicked 'Stop sharing' in the browser.";
          console.warn(`[Screenshot] Failed (${screenshotType}) for log ${logId}: ${reason}`);
          await logCaptureFailure(logId, reason);
          consecutiveCaptureFailuresRef.current += 1;
          if (consecutiveCaptureFailuresRef.current >= 3 && !desktopLiveRef.current) {
            notifyVA("⚠️ Screenshots stopped", "Your screen share stopped. Open MinuteFlow and re-share your screen.");
            setShowScreenShareAlert(true);
          }
          return false;
        }
        await uploadScreenshot(blob, logId, screenshotType);
        lastCaptureTimeRef.current = Date.now();
        consecutiveCaptureFailuresRef.current = 0; // Reset on success
        console.info(`[Screenshot] Captured (${screenshotType}) for log ${logId}.`);
        return true;
      } catch (err) {
        const reason = `Unexpected error during capture: ${err instanceof Error ? err.message : String(err)}`;
        console.error(`[Screenshot] Error during capture (${screenshotType}) for log ${logId}:`, err);
        await logCaptureFailure(logId, reason);
        consecutiveCaptureFailuresRef.current += 1;
        if (consecutiveCaptureFailuresRef.current >= 3 && !desktopLiveRef.current) {
          notifyVA("⚠️ Screenshots stopped", "Your screen share stopped. Open MinuteFlow and re-share your screen.");
          setShowScreenShareAlert(true);
        }
        return false;
      } finally {
        isCapturingRef.current = false;
      }
    },
    [captureFrame, uploadScreenshot, logCaptureFailure, supabase]
  );

  /** Clear all scheduled auto-capture timers and stop worker */
  const clearCaptureTimers = useCallback(() => {
    // Clear fallback timers
    captureTimersRef.current.forEach((t) => clearTimeout(t));
    captureTimersRef.current = [];
    // Stop worker timers
    if (captureWorkerRef.current) {
      captureWorkerRef.current.postMessage({ type: "stop" });
    }
  }, []);

  // Keep silentCaptureRef in sync so the Worker listener can call it
  useEffect(() => {
    silentCaptureRef.current = silentCapture;
  }, [silentCapture]);

  // Initialize Web Worker for capture timers (not throttled in background tabs)
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const worker = new Worker("/capture-worker.js");
      worker.onmessage = (e: MessageEvent) => {
        const { type, logId, screenshotType } = e.data;
        if (type === "capture" && silentCaptureRef.current) {
          silentCaptureRef.current(logId, screenshotType);
        }
      };
      worker.onerror = () => {
        // Worker failed to load — fallback timers will be used instead
        captureWorkerRef.current = null;
      };
      captureWorkerRef.current = worker;
    } catch {
      // Web Workers not supported — fallback timers will be used
      captureWorkerRef.current = null;
    }
    return () => {
      captureWorkerRef.current?.terminate();
      captureWorkerRef.current = null;
    };
  }, []);

  // No visibility change listener needed — screenshots are taken on a fixed
  // 10-minute schedule regardless of tab activity/inactivity.

  /** Schedule the auto-capture sequence using Web Worker (with setTimeout fallback) */
  const scheduleCaptureSequence = useCallback(
    (logId: number) => {
      clearCaptureTimers();
      activeLogIdRef.current = logId;

      // Use Web Worker if available (timers won't be throttled in background tabs)
      if (captureWorkerRef.current) {
        captureWorkerRef.current.postMessage({ type: "start", logId });
        return;
      }

      // ── Fallback: main-thread timers (throttled in background tabs) ──

      // Immediate start screenshot
      silentCapture(logId, "start");

      // Every 5 minutes, matching the extension's schedule
      const scheduleRepeating = (afterMs: number) => {
        const t = setTimeout(() => {
          if (activeLogIdRef.current === logId) {
            silentCapture(logId, "progress");
            scheduleRepeating(CAPTURE_INTERVAL_MS);
          }
        }, afterMs);
        captureTimersRef.current.push(t);
      };

      scheduleRepeating(CAPTURE_INTERVAL_MS);
    },
    [clearCaptureTimers, silentCapture]
  );

  // ─── Auto-update assignment status helper ───────────────────
  const autoUpdateAssignmentStatus = useCallback(
    async (taskName: string) => {
      // Same IT-admin carve-out as canWorkTasks below — "manager" role only
      // ever pairs with department "IT" for staff who also do task work.
      const canWorkTasks = role === "va" || (role === "manager" && profile?.department === "IT");
      if (!canWorkTasks || !taskName || !userId) return;
      try {
        const assignRes = await fetch(`/api/va-task-assignments?va_id=${userId}&assignment_type=include`);
        const assignData = await assignRes.json();
        const formTaskLower = taskName.trim().toLowerCase();
        const matching = (assignData.assignments ?? []).find(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (a: any) => {
            if (a.status !== "not_started" && a.status !== "revision_needed") return false;
            const libName = (a.project_task_assignments?.task_library?.task_name ?? "").trim().toLowerCase();
            if (!libName) return false;
            return libName === formTaskLower || libName.includes(formTaskLower) || formTaskLower.includes(libName);
          }
        );
        if (matching) {
          await fetch("/api/va-task-assignments", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: matching.id, status: "in_progress" }),
          });
        }
      } catch (err) {
        console.error("Auto-status update failed:", err);
      }
    },
    [role, userId, profile]
  );

  // ─── Start Task ─────────────────────────────────────────────

  const startTask = useCallback(
    async (formData: TaskFormData) => {
      // Two guards: isStartingTaskRef blocks a double-click of Start Activity
      // itself. sessionActionPendingRef is the SAME ref clockIn/clockOut/
      // startBreak/endBreak use — without also checking it here, clicking
      // Clock In and Start Activity within a couple seconds of each other
      // could run concurrently (each with its own "close open logs, then
      // insert my own" sequence), producing two overlapping logs for the
      // same time window instead of one clean switch.
      if (!userId || !profile || isStartingTaskRef.current || sessionActionPendingRef.current) return;
      isStartingTaskRef.current = true;
      setSessionActionPending(true);
      try {
        // A VA can work for several clients as well as the agency (Toni,
        // 2026-11-26) — time must never land on the wrong one by accident.
        // Moving from one client's work to another's, or between agency and
        // client work, asks first. Automatic switches (the message-activity
        // log) skip this with _noSwitchConfirm; a break isn't anyone's work.
        if (
          activeTask?.logId &&
          !activeTask.isBreak &&
          activeTask.category !== "Break" &&
          !(formData as DashboardTaskFormData)._noSwitchConfirm
        ) {
          const { data: current } = await supabase
            .from("time_logs")
            .select("organization_id, account")
            .eq("id", Number(activeTask.logId))
            .maybeSingle();
          const fromOrg = (current?.organization_id as string | null | undefined) ?? null;
          const toOrg = formData.organization_id || null;
          if (fromOrg !== toOrg) {
            const nameOf = (org: string | null, fallback: string | null | undefined) =>
              org
                ? allClientQuickPicks.find((c) => c.organizationId === org)?.orgName || fallback || "a client"
                : "the agency";
            const ok = window.confirm(
              `You're switching from ${nameOf(fromOrg, current?.account as string | null)} work to ${nameOf(toOrg, formData.account)} work.\n\nContinue?`
            );
            if (!ok) {
              // The task list shows "In Progress" the instant Start is
              // clicked; reload it so a cancelled switch goes back to the
              // task's real status instead of looking started.
              setWidgetRefetchCount((c) => c + 1);
              return;
            }
          }
        }

        const now = new Date().toISOString();
        const skipClockIn = Boolean((formData as DashboardTaskFormData)._skipClockIn);

        // ─── Fixed Task Log: instant insert, no timer, no screenshots ───
        if (formData._isFixedTaskLog) {
          if (activeTask?.logId) {
            await stopCurrentTask();
          }
          await closeOpenLogs(now);

          const progressValue = formData.task_status
            ? formData.task_status.toLowerCase().replace(" ", "_")
            : "in_progress";

          const { data: logData, error: fixedLogError } = await supabase
            .from("time_logs")
            .insert({
              user_id: userId,
              username: profile.username,
              full_name: profile.full_name,
              department: profile.department,
              position: profile.position,
              task_name: formData.task_name,
              category: formData.category,
              project: formData.project || null,
              account: formData.account || null,
              client_name: formData.client_name || null,
              organization_id: formData.organization_id || null,
              start_time: now,
              end_time: now,
              duration_ms: 0,
              billable: isBillableCategory(formData.category),
              client_memo: formData.client_memo || null,
              internal_memo: formData.internal_memo || null,
              form_fill_ms: formData.form_fill_ms || 0,
              billing_type: "fixed",
              task_rate: formData.task_rate ?? null,
              progress: progressValue,
              session_date: getCorrectSessionDate(session, orgTimezone),
            })
            .select()
            .single();

          if (fixedLogError || !logData) {
            alert("Failed to save task: " + (fixedLogError?.message || "unknown error") + ". Please try again.");
            return;
          }
          setTimeLogs((prev) => [logData as TimeLog, ...prev]);
          // Auto-update assignment status for fixed tasks too
          await autoUpdateAssignmentStatus(formData.task_name);
          if (formData._assignedTaskId) {
            void setAssignedTaskStatus({
              assignedTaskId: formData._assignedTaskId,
              status: "in_progress",
              vaId: userId,
              logId: logData?.id ?? null,
            }).then(() => setWidgetRefetchCount((c) => c + 1));
          }
          return; // No timer, no active task, no screenshots
        }

        // Windows is expected to track time through the desktop app — Toni's
        // call, 2026-11-11. The Fixed Task Log branch above is exempt (it's
        // an instant log entry, no running timer, no screenshots — not what
        // this blocks); only the real timer path below is gated.
        const windowsBlocked = windowsWebBlockedReason(profile, isWindowsBrowser());
        if (windowsBlocked) {
          alert(windowsBlocked);
          return;
        }

        // Capture end screenshot for the previous task before stopping it
        if (activeTask?.logId && screenShareActive) {
          const prevLogId = parseInt(activeTask.logId, 10);
          silentCapture(prevLogId, "end");
          clearCaptureTimers();
        }

        // If closing an old task via wizard, save the memos + rating to the OLD task (not the new one)
        if (formData.task_status && activeTask?.logId) {
          const oldLogId = parseInt(activeTask.logId, 10);
          const oldTaskUpdate: Record<string, unknown> = {};
          if (formData.client_memo) oldTaskUpdate.client_memo = formData.client_memo;
          if (formData.internal_memo) oldTaskUpdate.internal_memo = formData.internal_memo;
          if (formData.task_status) oldTaskUpdate.progress = formData.task_status.toLowerCase().replace(' ', '_');
          if (formData.task_rating != null) oldTaskUpdate.task_rating = formData.task_rating;
          if (formData.task_rating_note) oldTaskUpdate.task_rating_note = formData.task_rating_note;
          if (Object.keys(oldTaskUpdate).length > 0) {
            await supabase.from("time_logs").update(oldTaskUpdate).eq("id", oldLogId);
            setTimeLogs((prev) =>
              prev.map((log) =>
                log.id === oldLogId ? { ...log, ...oldTaskUpdate } as TimeLog : log
              )
            );
          }
        }

        // ─── No negotiations: close ALL open task logs at DB level ───
        // This prevents concurrent running tasks even if React state is out of sync.
        // Rule: when a new task starts, every previous task ends. No exceptions —
        // Break included. A Break-category log can come from the dedicated Break
        // button OR from picking "Break" as a category right here in the task
        // wizard; either way it's still "an activity," and it used to be
        // carved out of this query, which let a wizard-started Break run
        // forever alongside whatever was started next.
        //
        // Excludes anything younger than SWITCH_MIN_AGE_MS — a log some OTHER
        // tab or action just created is not what this is here to catch, and
        // closing it out from under that tab is exactly what happened to
        // Charinade on 2026-09-09 (see SWITCH_MIN_AGE_MS's own comment). The
        // Clock In marker log is exempted from that age check regardless —
        // it's never "someone else's" work, so there's no race to protect,
        // and leaving it exempt meant starting a task within 30s of clocking
        // in hit the one-open-log DB constraint instead of switching
        // cleanly, with the ONLY symptom being a confusing "you're already
        // tracking something else" alert (confirmed live, 2026-11-04).
        {
          const gapCutoff = new Date(new Date(now).getTime() - SWITCH_MIN_AGE_MS).toISOString();
          const { data: openLogs } = await supabase
            .from("time_logs")
            .select("id, start_time, assigned_task_id")
            .eq("user_id", userId)
            .is("end_time", null)
            .neq("category", "Clock Out")
            .or(`start_time.lt.${gapCutoff},task_name.eq.Clock In`);

          if (openLogs && openLogs.length > 0) {
            // A log abandoned overnight (a "Clock In" nobody switched off:
            // across org midnight and open 8h+) caps at end-of-day instead of
            // billing the whole dead gap up to now — see cappedCloseTime.
            // Anything else, including a task genuinely worked through
            // midnight, closes at now.
            const closeTimes = new Map(openLogs.map((o) => [o.id, cappedCloseTime(o.start_time, now, orgTimezone)]));
            for (const openLog of openLogs) {
              const { endTime, durationMs } = closeTimes.get(openLog.id)!;
              const { error: closeError } = await supabase
                .from("time_logs")
                .update({ end_time: endTime, duration_ms: durationMs })
                .eq("id", openLog.id);
              if (closeError) {
                // Bail rather than start a new task on top of one that failed to
                // close — that would create the exact overlapping-duplicate-log
                // situation this whole block exists to prevent.
                alert("Couldn't switch tasks (failed to close previous task): " + closeError.message + ". Please try again.");
                return;
              }
            }
            // Sync React state to match
            setTimeLogs((prev) =>
              prev.map((log) => {
                const closed = closeTimes.get(log.id);
                if (closed && !log.end_time) {
                  return { ...log, end_time: closed.endTime, duration_ms: closed.durationMs } as TimeLog;
                }
                return log;
              })
            );

            // No demotion (Toni's call, 2026-11-03) — see stopCurrentTask. A
            // task switched away from stays in_progress, same as a plain Stop.
          }
        }
        setActiveTask(null);
        setSession((prev) => (prev ? { ...prev, active_task: null } : prev));

        const isBillable = isBillableCategory(formData.category);

        // If memos were for the old task (wizard flow), use new_task_client_memo for the new task
        const newTaskClientMemo = formData.task_status
          ? (formData.new_task_client_memo || null)
          : (formData.client_memo || null);
        const newTaskInternalMemo = formData.task_status ? null : formData.internal_memo || null;

        // Playing a specific to-do sets this right before the call — read
        // and clear it here so it never leaks onto a later, unrelated task.
        const todoLabelForNewLog = pendingTodoLabelRef.current;
        pendingTodoLabelRef.current = null;

        // Insert time log
        const { data: logData, error: newLogError } = await supabase
          .from("time_logs")
          .insert({
            user_id: userId,
            username: profile.username,
            full_name: profile.full_name,
            department: profile.department,
            position: profile.position,
            task_name: formData.task_name,
            category: formData.category,
            project: formData.project || null,
            account: formData.account || null,
            client_name: formData.client_name || null,
            organization_id: formData.organization_id || null,
            start_time: now,
            billable: isBillable,
            client_memo: newTaskClientMemo,
            internal_memo: newTaskInternalMemo,
            form_fill_ms: formData.form_fill_ms || 0,
            billing_type: formData.billing_type || "hourly",
            task_rate: formData.task_rate ?? null,
            session_date: getCorrectSessionDate(session, orgTimezone),
            todo_label: todoLabelForNewLog,
          })
          .select()
          .single();

        if (newLogError || !logData) {
          // The old task was already closed above — if we silently kept going here,
          // the UI would show the new task as "live" with nothing actually being
          // recorded (looks exactly like "the task stopped on its own"). Surface the
          // failure and leave the VA idle instead, so it's obvious and retryable.
          alert(
            isDuplicateActiveLogError(newLogError)
              ? "You're already tracking something else somewhere (another tab, device, or the extension?). Refresh this page to see your current status."
              : "Failed to start task: " + (newLogError?.message || "unknown error") + ". Please try again — nothing is being tracked right now."
          );
          return;
        }

        // Auto-update assignment status to "in_progress" when VA starts working
        await autoUpdateAssignmentStatus(formData.task_name);

        // If this task was started from the assigned tasks widget, mark it in_progress now.
        // Use the ref so we read the latest value synchronously (avoids the timing issues of the old useEffect).
        const assignedTaskIdToMark = pendingAssignedTaskIdRef.current;
        if (assignedTaskIdToMark && logData) {
          setPendingAssignedTaskId(null);
          pendingAssignedTaskIdRef.current = null;
          void setAssignedTaskStatus({
            assignedTaskId: assignedTaskIdToMark,
            status: "in_progress",
            vaId: userId,
            logId: logData.id,
          }).then(() => setWidgetRefetchCount((c) => c + 1));
        }

        const newActiveTask: ActiveTask = {
          task_name: formData.task_name,
          category: formData.category,
          project: formData.project,
          account: formData.account,
          client_name: formData.client_name,
          client_memo: newTaskClientMemo || "",
          internal_memo: newTaskInternalMemo || "",
          start_time: now,
          end_time: null,
          duration_ms: 0,
          logId: logData?.id?.toString() || "",
          _startMs: Date.now(),
          billing_type: formData.billing_type || "hourly",
          task_rate: formData.task_rate ?? null,
          assignedTaskId: assignedTaskIdToMark ?? null,
          todoLabel: todoLabelForNewLog ?? null,
          // Picking "Break" as a category here is a second route onto break,
          // same as the dedicated Break button — mark it isBreak so the rest
          // of the break machinery (doStartBreak's !activeTask.isBreak check,
          // endBreak's duration math, resumePreBreakTask) recognizes it
          // instead of treating it as an ordinary task.
          isBreak: formData.category === "Break",
        };

        if (!skipClockIn) {
          // Auto-clock in if idle
          const clockInTime =
            sessionState === "idle" ? now : session?.clock_in_time || now;
          const taskSessionDate = getCorrectSessionDate(session, orgTimezone);

          const { error: sessionUpsertError } = await supabase.from("sessions").upsert(
            {
              user_id: userId,
              clocked_in: true,
              clock_in_time: clockInTime,
              active_task: newActiveTask,
              session_date: taskSessionDate,
              updated_at: now,
            },
            { onConflict: "user_id" }
          );
          if (sessionUpsertError) {
            // The time_log row above was already created — real time is being
            // tracked. But the persisted session's active_task (what a page
            // refresh restores, and what Team/admin views read) is now stale,
            // which can make it look like the task "switched back" or vanished.
            console.error("[startTask] session upsert failed:", sessionUpsertError.message);
            alert("Task started, but your session status may not update everywhere until you refresh. (" + sessionUpsertError.message + ")");
          }

          if (sessionState === "idle") {
            setSession((prev) => ({
              ...(prev || {
                id: 0,
                user_id: userId,
                clock_out_time: null,
              }),
              clocked_in: true,
              clock_in_time: now,
              active_task: newActiveTask,
              session_date: taskSessionDate,
              updated_at: now,
            } as Session));
          }
          // Any break log (this session's own, or another stray one) was
          // already closed with its real duration by the "close ALL open
          // task logs" sweep above — that query isn't gated on sessionState,
          // so there's nothing break-specific left to do here.
          await refreshSession();
        }

        // Always update active task state (even when skipping clock-in for assigned tasks)
        setActiveTask(newActiveTask);

        if (logData) {
          setTimeLogs((prev) => [logData as TimeLog, ...prev]);
        }

        // ─── Screen capture: request stream on first task, then schedule ───
        // Skip screenshots during Break and Personal tasks, and whenever the
        // desktop app is open — it captures; the page doesn't ask to share.
        const shouldCapture =
          formData.category !== "Break" && formData.category !== "Personal" && !(await isDesktopLiveNow());
        if (logData && shouldCapture) {
          const newLogId = logData.id;
          if (screenShareActive) {
            // Stream already active — just start the capture schedule
            scheduleCaptureSequence(newLogId);
          } else if (!disclaimerShownRef.current) {
            // First time this session — show disclaimer before prompting
            pendingCaptureLogIdRef.current = newLogId;
            setShowScreenShareDisclaimer(true);
          } else {
            // Disclaimer already acknowledged — go straight to share picker
            const result = await requestStream();
            if (result === 'granted') {
              scheduleCaptureSequence(newLogId);
            }
          }
        }
      } finally {
        isStartingTaskRef.current = false;
        setSessionActionPending(false);
      }
    },
    [userId, profile, supabase, session, activeTask, sessionState, stopCurrentTask, screenShareActive, silentCapture, clearCaptureTimers, scheduleCaptureSequence, requestStream, autoUpdateAssignmentStatus, notifyVA, refreshSession, sessionActionPendingRef, setSessionActionPending, allClientQuickPicks, isDesktopLiveNow]
  );

  // ─── Screenshot (manual + fallback) ─────────────────────────

  /** Manual screenshot: uses persistent stream if available, fallback to prompt */
  const captureScreenshot = useCallback(
    async (logId: number) => {
      if (!userId) return;

      // Try persistent stream first
      const captured = await silentCapture(logId, "manual");
      if (captured) return;

      // Fallback: prompt user (old behavior)
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        const video = document.createElement("video");
        video.srcObject = stream;
        video.muted = true;

        await new Promise<void>((resolve) => {
          video.onloadedmetadata = () => { video.play(); resolve(); };
        });
        await new Promise((resolve) => requestAnimationFrame(resolve));

        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d")!.drawImage(video, 0, 0);
        stream.getTracks().forEach((t) => t.stop());
        video.srcObject = null;

        const blob = await new Promise<Blob>((resolve) => {
          canvas.toBlob((b) => resolve(b!), "image/png");
        });

        await uploadScreenshot(blob, logId, "manual");
      } catch (err) {
        console.log("Screenshot cancelled or failed:", err);
      }
    },
    [userId, silentCapture, uploadScreenshot]
  );

  const handleActiveTaskScreenshot = useCallback(() => {
    if (activeTask?.logId) {
      captureScreenshot(parseInt(activeTask.logId, 10));
    }
  }, [activeTask, captureScreenshot]);

  const handleReshare = useCallback(async () => {
    // Always stop the existing stream first so Chrome opens the share picker
    stopStream();
    const result = await requestStream();
    if (result === 'granted' && activeLogIdRef.current) {
      scheduleCaptureSequence(activeLogIdRef.current);
    }
  }, [stopStream, requestStream, scheduleCaptureSequence]);

  // Clean up capture timers and worker on unmount
  useEffect(() => {
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      captureTimersRef.current.forEach((t) => clearTimeout(t));
      captureWorkerRef.current?.terminate();
    };
  }, []);

  // ─── Live Session Check ─────────────────────────────────

  const checkLiveSession = useCallback(async (): Promise<TimeLog | null> => {
    if (!userId) return null;
    // Break included — an orphaned Break log (e.g. one started by picking
    // "Break" as a category in the wizard) is exactly the kind of stray open
    // row this check exists to catch, not something to look past.
    const { data } = await supabase
      .from("time_logs")
      .select("*")
      .eq("user_id", userId)
      .is("end_time", null)
      .order("start_time", { ascending: false })
      .limit(1);
    if (data && data.length > 0) {
      return data[0] as TimeLog;
    }
    return null;
  }, [userId, supabase]);

  const rejoinTask = useCallback(
    async (liveLog: TimeLog) => {
      const task: ActiveTask = {
        task_name: liveLog.task_name,
        category: liveLog.category,
        project: liveLog.project || "",
        account: liveLog.account || "",
        client_name: liveLog.client_name || "",
        client_memo: liveLog.client_memo || "",
        internal_memo: liveLog.internal_memo || "",
        start_time: liveLog.start_time,
        end_time: null,
        duration_ms: 0,
        logId: liveLog.id.toString(),
        _startMs: new Date(liveLog.start_time).getTime(),
        isBreak: liveLog.category === "Break",
        billing_type: liveLog.billing_type || "hourly",
        task_rate: liveLog.task_rate ?? null,
      };

      setActiveTask(task);

      // Update session to reflect rejoined task
      const now = new Date().toISOString();
      await supabase.from("sessions").upsert(
        {
          user_id: userId!,
          clocked_in: true,
          clock_in_time: session?.clock_in_time || liveLog.start_time,
          active_task: task,
          session_date: getCorrectSessionDate(session, orgTimezone),
          updated_at: now,
        },
        { onConflict: "user_id" }
      );

      if (sessionState === "idle") {
        setSession((prev) => ({
          ...(prev || {
            id: 0,
            user_id: userId!,
            clock_out_time: null,
          }),
          clocked_in: true,
          clock_in_time: session?.clock_in_time || liveLog.start_time,
          active_task: task,
          session_date: getCorrectSessionDate(session, orgTimezone),
          updated_at: now,
        } as Session));
        await refreshSession();
      }

      setShowLivePrompt(false);
      setLiveSessionData(null);
      setPendingFormData(null);
      // The task card the VA clicked Start on already flipped to "In
      // Progress" optimistically (AssignedTasksWidget's handlePlay, on
      // click, before it's known whether a live session elsewhere will
      // intervene) — Rejoin means that task was never actually started, so
      // without this the card is left showing a status the database never
      // had. A refetch clears the stale optimistic flag and re-reads the
      // real (on_queue) status. Found live-testing the wizard retirement,
      // 2026-11-02.
      setWidgetRefetchCount((c) => c + 1);
    },
    [userId, supabase, session, sessionState, refreshSession]
  );

  // Close old task with details, then start new task
  const closeOldAndStartNew = useCallback(async () => {
    if (!liveSessionData || !userId) return;
    // Don't close the old task unless we actually have something to switch to —
    // otherwise the old task ends with nothing started, leaving a coverage gap.
    if (!breakPending && !pendingFormData) return;
    const logId = liveSessionData.id;

    // NOTE: we deliberately do NOT write end_time/duration_ms here.
    // Closing this row and starting the next one must be atomic (same
    // timestamp, back-to-back) or a real-world gap opens between them
    // (VA fills out the wizard, upload is slow, etc.) with no active task
    // during that window — that gap is exactly what caused the July 23
    // ari incident (rows 4605/4611, ~75.7 min lost). startTask() and
    // doStartBreak() below already close ALL open time_logs rows and
    // insert the new row using ONE shared now-timestamp, so the old row's
    // end_time and the new row's start_time land identically with zero
    // gap. If startTask()/doStartBreak() never fires (user abandons the
    // wizard) or throws, this row simply stays open and keeps accruing
    // time — fail-safe toward not losing time.
    const updatePayload: Record<string, unknown> = {};
    // Save both memo fields
    if (closeOldClientMemo.trim()) {
      updatePayload.client_memo = closeOldClientMemo.trim();
    }
    if (closeOldInternalMemo.trim()) {
      updatePayload.internal_memo = closeOldInternalMemo.trim();
    }
    // Fallback: also check old single-memo field
    if (closeOldMemoType === "client" && closeOldMemoText.trim()) {
      updatePayload.client_memo = closeOldMemoText.trim();
    } else if (closeOldMemoType === "internal" && closeOldMemoText.trim()) {
      updatePayload.internal_memo = closeOldMemoText.trim();
    }
    // Save progress status
    if (closeOldStatus) {
      updatePayload.progress = closeOldStatus.toLowerCase().replace(' ', '_');
    }
    // Save task rating if provided
    if (closeOldRating) {
      updatePayload.task_rating = closeOldRating;
    }
    if (closeOldRatingNote.trim()) {
      updatePayload.task_rating_note = closeOldRatingNote.trim();
    }

    if (Object.keys(updatePayload).length > 0) {
      await supabase.from("time_logs").update(updatePayload).eq("id", logId);

      // Update local state for the closed log (memos/status/rating only —
      // end_time/duration_ms are set later, atomically, inside
      // startTask()/doStartBreak() when the hand-off actually completes).
      setTimeLogs((prev) =>
        prev.map((log) =>
          log.id === logId
            ? { ...log, ...updatePayload } as TimeLog
            : log
        )
      );

      // The wizard is where a task's real specifics most often surface for
      // the first time — a recurring "Blog Content Planning" turns out to be,
      // specifically, this week's nutrition article. That detail belongs on
      // the task itself, not just this one log, so the task editor and the
      // calendar read the same thing going forward.
      if (typeof updatePayload.client_memo === "string") {
        void syncTaskDetailFromMemo(liveSessionData.assigned_task_id, updatePayload.client_memo);
      }
    }

    // Upload screenshot for old task if captured
    if (closeOldScreenshotBlob && userId) {
      const switchForm = new FormData();
      switchForm.append("file", closeOldScreenshotBlob, "screenshot.png");
      switchForm.append("userId", userId);
      switchForm.append("logId", String(logId));
      switchForm.append("screenshotType", "end");
      await fetch("/api/upload-screenshot", { method: "POST", body: switchForm });
    }

    // Clear the active task locally
    setActiveTask(null);

    // Reset close-old wizard state
    setCloseOldStep(null);
    setCloseOldScreenshotBlob(null);
    setCloseOldStatus("");
    setCloseOldMemoType("");
    setCloseOldMemoText("");
    setCloseOldClientMemo("");
    setCloseOldInternalMemo("");
    setCloseOldRating(null);
    setCloseOldRatingNote("");
    setShowCloseOldMemoGuide(false);
    setLiveSessionData(null);
    setShowLivePrompt(false);

    // If break is pending, start break instead of new task
    if (breakPending) {
      setBreakPending(false);
      await doStartBreak(closeOldStatus);
      return;
    }

    // Now start the new task if we have pending form data
    if (pendingFormData) {
      // startTask() will atomically close this (still-open) row and
      // insert the new one using a single shared timestamp.
      const formData = pendingFormData;
      setPendingFormData(null);
      await startTask(formData);
    }
  }, [liveSessionData, userId, supabase, closeOldScreenshotBlob, closeOldMemoType, closeOldMemoText, closeOldClientMemo, closeOldInternalMemo, closeOldStatus, closeOldRating, closeOldRatingNote, pendingFormData, startTask, breakPending, doStartBreak]);

  const captureCloseOldScreenshot = useCallback(async () => {
    setCloseOldCapturing(true);
    try {
      // Try persistent stream first
      const persistentBlob = await captureFrame();
      if (persistentBlob) {
        setCloseOldScreenshotBlob(persistentBlob);
        setCloseOldStep("details");
        return;
      }

      // Fallback: prompt user
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await new Promise<void>((resolve) => {
        video.onloadedmetadata = () => { video.play(); resolve(); };
      });
      await new Promise((r) => requestAnimationFrame(r));
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d")!.drawImage(video, 0, 0);
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      const fallbackBlob = await new Promise<Blob>((resolve) => {
        canvas.toBlob((b) => resolve(b!), "image/png");
      });
      setCloseOldScreenshotBlob(fallbackBlob);
      setCloseOldStep("details");
    } catch {
      // User cancelled
    } finally {
      setCloseOldCapturing(false);
    }
  }, [captureFrame]);

  const skipCloseOldScreenshot = useCallback(() => {
    setCloseOldScreenshotBlob(null);
    setCloseOldStep("details");
  }, []);

  // Handle the "Start New Task" from LiveSessionPrompt
  const handleStartNewFromLivePrompt = useCallback(() => {
    setShowLivePrompt(false);
    setCloseOldStep("screenshot");
  }, []);

  // Called from TaskEntryForm when Start Task is clicked
  const handleCheckAndStartTask = useCallback(
    async (formData: TaskFormData) => {
      // If we already have an active task locally, the dashboard knows about it.
      // The wizard (TaskEntryForm) handles closing it via the status/memo flow.
      // Just start the new task — stopCurrentTask is called inside startTask.
      if (activeTask) {
        await startTask(formData);
        return;
      }

      // No local active task yet — about to check the DB for orphaned live
      // sessions before startTask()'s own guard is reachable. Block a second
      // call from re-entering this window (see isCheckingLiveSessionRef above).
      if (isCheckingLiveSessionRef.current) return;
      isCheckingLiveSessionRef.current = true;
      try {
        // No local active task — check DB for orphaned live sessions
        // (different browser, disconnect, crash)
        const liveLog = await checkLiveSession();
        if (liveLog) {
          // Orphaned task found — show the rejoin/close prompt
          setLiveSessionData(liveLog);
          setCloseOldClientMemo(liveLog.client_memo || "");
          setCloseOldInternalMemo(liveLog.internal_memo || "");
          setPendingFormData(formData);
          setShowLivePrompt(true);
          return;
        }

        // No live session anywhere — proceed normally (first task)
        await startTask(formData);
      } finally {
        isCheckingLiveSessionRef.current = false;
      }
    },
    [checkLiveSession, startTask, activeTask]
  );

  // ─── Gap Fill Submit ──────────────────────────────────────
  const handleGapFillSubmit = useCallback(
    async (taskName: string, account: string, category: string) => {
      if (!userId || !profile || !gapFillStartTime) return;
      const now = new Date().toISOString();
      const durationMs = Math.max(0, new Date(now).getTime() - new Date(gapFillStartTime).getTime());
      const { error } = await supabase.from("time_logs").insert({
        user_id: userId,
        username: profile.username,
        full_name: profile.full_name,
        department: profile.department,
        position: profile.position,
        task_name: taskName,
        category,
        account: account || null,
        client_name: null,
        start_time: gapFillStartTime,
        end_time: now,
        duration_ms: durationMs,
        billable: isBillableCategory(category),
        billing_type: "hourly",
        is_manual: true,
        form_fill_ms: 0,
        session_date: getCorrectSessionDate(session, orgTimezone),
      });
      if (error) throw error;
      setTimeLogs((prev) => [
        {
          user_id: userId,
          username: profile.username,
          full_name: profile.full_name,
          task_name: taskName,
          category,
          account: account || null,
          start_time: gapFillStartTime,
          end_time: now,
          duration_ms: durationMs,
          billable: isBillableCategory(category),
          is_manual: true,
        } as unknown as TimeLog,
        ...prev,
      ]);
      setShowGapFillModal(false);
    },
    [userId, profile, gapFillStartTime, session, orgTimezone, supabase]
  );

  // ─── Assigned Task Play ───────────────────────────────────
  // When VA hits Play on an assigned task, trigger the close-old-task wizard
  // (if there's an active task) then start the new task. After the task
  // actually starts, the status is updated to in_progress via PATCH.

  const handlePlayAssignedTask = useCallback((task: VAAssignedTask) => {
    const detail = task.assigned_tasks;
    const isFixedPay = detail.fixed_pay_task_id !== null;
    const formData: DashboardTaskFormData = {
      task_name: detail.task_name,
      category: "Task",
      account: detail.account || "",
      client_name: (detail.account && accountClientMap[detail.account]) || "",
      project: detail.project || "",
      client_memo: detail.task_detail || "",
      internal_memo: "",
      // A client-assigned task carries its org, so the time counts toward
      // that client (their Insights / Activity Log read time_logs by org).
      organization_id: detail.organization_id ?? null,
      _skipClockIn: isFixedPay,
      ...(isFixedPay
        ? {
            _isFixedTaskLog: true,
            billing_type: "fixed",
            task_rate: detail.fixed_pay_tasks?.rate ?? null,
            _assignedTaskId: task.assigned_tasks.id,
          }
        : {}),
    };

    if (!isFixedPay) {
      setPendingAssignedTaskId(task.assigned_tasks.id);
      pendingAssignedTaskIdRef.current = task.assigned_tasks.id;
    }

    // Starting a task while another is running just switches, silently — no
    // forced wizard, same as Stop already is. handleCheckAndStartTask already
    // routes an existing activeTask through startTask(), whose own close
    // sweep stops and correctly demotes whatever was running (Phase 1,
    // Toni's call, 2026-11-02). The old wizard-gate branch that used to run
    // here is gone; the wizard component itself stays for the unrelated
    // live-session-rejoin flow (handleStartNewFromLivePrompt), untouched.
    handleCheckAndStartTask(formData);
  }, [handleCheckAndStartTask, accountClientMap]);

  // ─── To-Do Play ─────────────────────────────────────────────
  // Same close-old-task-wizard-then-start flow as handlePlayAssignedTask —
  // playing a to-do is just switching tasks, same as any other task switch.
  // task_name/account/project/client_memo all stay identical to the parent
  // task (client_memo is the parent's own Client Detail, per Toni: to-dos
  // are internal-only and never feed the client memo/invoice) so Reports'
  // task-level rollup (grouped by task_name) sums a task's to-do time for
  // free. Only todo_label distinguishes which to-do a log belongs to, and
  // it rides in via pendingTodoLabelRef rather than formData, since the
  // wizard reuses client_memo/internal_memo for the OLD task's close-out.
  const handlePlayTodo = useCallback((task: VAAssignedTask, todo: TaskTodo) => {
    const detail = task.assigned_tasks;
    const formData: DashboardTaskFormData = {
      task_name: detail.task_name,
      category: "Task",
      account: detail.account || "",
      client_name: (detail.account && accountClientMap[detail.account]) || "",
      project: detail.project || "",
      client_memo: detail.task_detail || "",
      internal_memo: "",
      // A client-assigned task carries its org, so the time counts toward
      // that client (their Insights / Activity Log read time_logs by org).
      organization_id: detail.organization_id ?? null,
      _assignedTaskId: task.assigned_tasks.id,
    };

    setPendingAssignedTaskId(task.assigned_tasks.id);
    pendingAssignedTaskIdRef.current = task.assigned_tasks.id;
    pendingTodoLabelRef.current = todoLabel(todo.sort_order);

    // Same silent switch as handlePlayAssignedTask — no forced wizard
    // (Phase 1/2, Toni's call, 2026-11-02).
    handleCheckAndStartTask(formData);
  }, [handleCheckAndStartTask, accountClientMap]);

  // Submitting the assigned task the VA is currently clocked into closes its
  // timer right away, same as Stop — deliberately reversed from the earlier
  // design (which left the log open until the VA picked a next activity, so
  // the in-between time "counted" against the just-submitted task). That left
  // a real dead end: the "what's next" modal below has no way to dismiss
  // without picking something, and once submitted a task drops off Assigned
  // Tasks (no more Stop button reachable for it either) — so a VA who
  // reloaded or navigated away instead of picking a next activity was left
  // with an invisible timer running forever, silently blocking both new
  // Starts (the one-open-log guard) and Clock Out (confirmed live, two
  // independent reports, 2026-11-04). Closing it here means there's nothing
  // left to get stuck: the modal below is now just a convenience prompt, not
  // the only way out. AssignedTasksWidget calls this only when the submitted
  // task matches activeAssignedTaskId, i.e. it really is the one running
  // right now.
  const handleActiveTaskSubmitted = useCallback(() => {
    void stopCurrentTask();
    setNextActivityReason("submit");
    setShowNextActivityModal(true);
  }, [stopCurrentTask]);

  // ─── Notes modal ──────────────────────────────────────────

  const [showNotesModal, setShowNotesModal] = useState(false);
  const [notesContent, setNotesContent] = useState("");
  const [notesClientMemo, setNotesClientMemo] = useState("");

  const handleNotes = useCallback(() => {
    if (activeTask) {
      setNotesContent(activeTask.internal_memo || "");
      setNotesClientMemo(activeTask.client_memo || "");
      setShowNotesModal(true);
    }
  }, [activeTask]);

  const saveNotes = useCallback(async () => {
    if (!activeTask?.logId) return;
    const logId = parseInt(activeTask.logId, 10);

    const updatePayload: Record<string, string> = {};
    if (notesClientMemo.trim()) updatePayload.client_memo = notesClientMemo.trim();
    else updatePayload.client_memo = "";
    if (notesContent.trim()) updatePayload.internal_memo = notesContent.trim();
    else updatePayload.internal_memo = "";

    await supabase
      .from("time_logs")
      .update(updatePayload)
      .eq("id", logId);

    setActiveTask((prev) =>
      prev ? { ...prev, internal_memo: updatePayload.internal_memo, client_memo: updatePayload.client_memo } : prev
    );
    setTimeLogs((prev) =>
      prev.map((log) =>
        log.id === logId ? { ...log, internal_memo: updatePayload.internal_memo, client_memo: updatePayload.client_memo } : log
      )
    );
    setShowNotesModal(false);
    // This is the actual live path a VA uses to record a task's real
    // specifics while working it — often the first time they're known, for a
    // recurring task. Syncs onto the task itself so the task editor and the
    // calendar catch up, not just this one log.
    if (notesClientMemo.trim()) {
      void syncTaskDetailFromMemo(activeTask.assignedTaskId, notesClientMemo.trim());
    }
  }, [activeTask, notesContent, notesClientMemo, supabase]);

  // ─── Project Sidebar Handlers ─────────────────────────────

  const [sidebarClientMemo, setSidebarClientMemo] = useState("");
  const [sidebarInternalMemo, setSidebarInternalMemo] = useState("");

  const handleQuickAction = useCallback(
    (mapping: QuickActionMapping) => {
      window.dispatchEvent(
        new CustomEvent("minuteflow-prefill", {
          detail: mapping,
        })
      );
    },
    []
  );

  const handleQuickSwitchTask = useCallback(
    async (mapping: QuickActionMapping) => {
      // No on-hold detour here (Toni's call, 2026-11-05) — just startTask,
      // same as the Start button everywhere else. Its own close-all-open-logs
      // sweep already stops whatever's running (no demotion, no wizard),
      // so there's never a held task and never two running at once.
      await startTask({
        task_name: mapping.task_name,
        category: mapping.category,
        account: mapping.account,
        project: mapping.project || "",
        client_name: mapping.client_name || "",
        organization_id: mapping.organization_id || null,
        client_memo: "",
        internal_memo: "",
      });
    },
    [startTask]
  );

  // Sending a message in the Messages panel's General tab is the automatic
  // equivalent of clicking Quick Pick's "General Message" — same mapping,
  // same startTask (no on-hold, no wizard). Skipped if Communication time is
  // already running so a burst of replies doesn't spawn a fresh log per
  // message.
  //
  // Also skipped, silently, wherever startTask() would refuse to run a
  // timer on Windows web (windowsWebBlockedReason). Nobody clicked Start
  // here — they just sent a message — so startTask()'s "use the desktop
  // app" alert would be a false accusation (Toni hit it 2026-11-25). The
  // guard itself is untouched for every deliberate task start.
  const handleMessageActivity = useCallback(async () => {
    if (activeTaskRef.current?.category === "Communication") return;
    if (windowsWebBlockedReason(profile, isWindowsBrowser())) return;
    await startTask({
      task_name: "General Message",
      category: "Communication",
      account: "Virtual Concierge",
      project: "Supervision",
      client_name: "Toni Colina",
      client_memo: "",
      internal_memo: "",
      // Automatic, not a choice the VA made — no switch prompt mid-message.
      _noSwitchConfirm: true,
    } as DashboardTaskFormData);
  }, [startTask, profile]);

  const handleSidebarMemoSave = useCallback(async () => {
    if (!activeTask?.logId) return;
    if (!sidebarClientMemo.trim() && !sidebarInternalMemo.trim()) return;
    const logId = parseInt(activeTask.logId, 10);
    const updatePayload: Record<string, string> = {};
    if (sidebarClientMemo.trim()) updatePayload.client_memo = sidebarClientMemo.trim();
    if (sidebarInternalMemo.trim()) updatePayload.internal_memo = sidebarInternalMemo.trim();
    await supabase
      .from("time_logs")
      .update(updatePayload)
      .eq("id", logId);
    setActiveTask((prev) =>
      prev ? {
        ...prev,
        ...(sidebarClientMemo.trim() ? { client_memo: sidebarClientMemo.trim() } : {}),
        ...(sidebarInternalMemo.trim() ? { internal_memo: sidebarInternalMemo.trim() } : {}),
      } : prev
    );
    setTimeLogs((prev) =>
      prev.map((log) =>
        log.id === logId ? {
          ...log,
          ...(sidebarClientMemo.trim() ? { client_memo: sidebarClientMemo.trim() } : {}),
          ...(sidebarInternalMemo.trim() ? { internal_memo: sidebarInternalMemo.trim() } : {}),
        } : log
      )
    );
    // Entered while the task is actively being worked — the most common
    // moment a recurring task's real specifics become known — so it becomes
    // the task's own client detail, not just this log's.
    if (sidebarClientMemo.trim()) {
      void syncTaskDetailFromMemo(activeTask.assignedTaskId, sidebarClientMemo.trim());
    }
  }, [activeTask, sidebarClientMemo, sidebarInternalMemo, supabase]);

  // Sync sidebar memos with active task
  useEffect(() => {
    setSidebarClientMemo(activeTask?.client_memo || "");
    setSidebarInternalMemo(activeTask?.internal_memo || "");
  }, [activeTask?.logId, activeTask?.client_memo, activeTask?.internal_memo]);

  // ─── Summary stats ────────────────────────────────────────

  const todayStats = (() => {
    const { start, end } = getTodayBoundsInTimezone(orgTimezone);
    const todayLogs = timeLogs.filter((l) => {
      return l.start_time >= start && l.start_time <= end;
    });
    return {
      taskCount: todayLogs.length,
      totalMs: todayLogs.reduce((sum, l) => sum + l.duration_ms, 0),
    };
  })();

  // ─── Render ───────────────────────────────────────────────

  if (loading) {
    return (
      <div>
        <div className="animate-pulse">
          <div className="h-8 w-64 bg-parchment rounded mb-2" />
          <div className="h-4 w-96 bg-parchment rounded mb-7" />
          <div className="h-20 bg-parchment rounded-[14px] mb-6" />
          <div className="grid grid-cols-2 gap-5 mb-6">
            <div className="h-80 bg-parchment rounded-xl" />
            <div className="h-80 bg-parchment rounded-xl" />
          </div>
          <div className="h-96 bg-parchment rounded-xl" />
        </div>
      </div>
    );
  }

  const firstName = profile?.full_name?.split(" ")[0] || "there";

  return (
    <div>
      {/* When idle, the "Ready to Start" banner just duplicated the greeting
          below for no benefit — the Clock In action now lives inline in the
          greeting row instead. Once clocked in or on break, the full banner
          (live timer, Break/Clock Out) earns its own space again. */}
      {sessionState !== "idle" && <SessionBannerWrapper />}

      {/* Screen Share Alert — shown after 3 consecutive capture failures */}
      {showScreenShareAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-xl shadow-xl p-6 max-w-sm w-full mx-4 text-center">
            <div className="text-3xl mb-3">⚠️</div>
            <h2 className="font-serif text-lg font-bold text-espresso mb-2">Screenshots Stopped</h2>
            <p className="text-sm text-bark mb-4">
              Your screen share is not active. This can happen when you refresh the page or the browser stops sharing.
              Please re-share your screen so your activity can be tracked.
            </p>
            <button
              onClick={async () => {
                setShowScreenShareAlert(false);
                consecutiveCaptureFailuresRef.current = 0;
                const result = await requestStream();
                if (result === 'granted' && activeLogIdRef.current) {
                  // Restart capture schedule with the restored log ID
                  scheduleCaptureSequence(activeLogIdRef.current);
                }
              }}
              className="w-full bg-terracotta text-white rounded-lg py-2.5 text-sm font-medium hover:bg-terracotta/90 transition-colors"
            >
              Re-share My Screen
            </button>
            <button
              onClick={() => {
                setShowScreenShareAlert(false);
                consecutiveCaptureFailuresRef.current = 0;
              }}
              className="w-full mt-2 text-xs text-stone hover:text-bark transition-colors py-1"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Screen Share Disclaimer — shown before the share picker on first task */}
      {showScreenShareDisclaimer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-xl shadow-xl p-6 max-w-sm w-full mx-4 text-center">
            <div className="text-3xl mb-3">📷</div>
            <h2 className="font-serif text-lg font-bold text-espresso mb-2">Screen Capture Active</h2>
            <p className="text-sm text-bark mb-4">
              MinuteFlow will capture your entire screen while you are clocked in. Please be mindful of any personal items you may not want captured.
            </p>
            <button
              onClick={async () => {
                disclaimerShownRef.current = true;
                setShowScreenShareDisclaimer(false);
                // Request notification permission so we can alert them if screen share breaks
                if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
                  await Notification.requestPermission();
                }
                const result = await requestStream();
                if (result === 'granted') {
                  const logId = pendingCaptureLogIdRef.current;
                  if (logId) scheduleCaptureSequence(logId);
                }
              }}
              className="w-full bg-terracotta text-white rounded-lg py-2.5 text-sm font-medium hover:bg-terracotta/90 transition-colors"
            >
              Got It — Share My Screen
            </button>
          </div>
        </div>
      )}

      {/* Capture Drop Banner — sticky top bar when screen share stops mid-shift */}
      {showCaptureDropBanner && (
        <div className="fixed top-14 left-0 right-0 z-[60] flex items-center justify-between gap-3 bg-amber-500 px-4 py-2.5 shadow-md">
          <div className="flex items-center gap-2 text-sm font-medium text-white">
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <span>
              {bannerReason === 'screenshare'
                ? 'Your screen share stopped. Please reshare to continue tracking.'
                : captureBannerText(captureApp, bannerReason)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={async () => {
                const result = await requestStream();
                if (result === "granted") {
                  setShowCaptureDropBanner(false);
                  if (activeLogIdRef.current) scheduleCaptureSequence(activeLogIdRef.current);
                  if (captureAlertIdRef.current) {
                    fetch("/api/capture-alerts", {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ id: captureAlertIdRef.current, action: "reshared" }),
                    }).catch(console.error);
                  }
                }
              }}
              className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-amber-600 transition-colors hover:bg-amber-50"
            >
              Reshare Now
            </button>
            <button
              onClick={() => {
                setShowCaptureDropBanner(false);
                if (captureAlertIdRef.current) {
                  fetch("/api/capture-alerts", {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: captureAlertIdRef.current, action: "dismissed" }),
                  }).catch(console.error);
                }
              }}
              className="px-2 py-1 text-xs text-white/80 transition-colors hover:text-white"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* A client's team invite waiting on this person \u2014 renders nothing otherwise */}
      <OrgInviteBanner />

      {/* Greeting \u2014 doubles as the Clock In prompt when idle, instead of a separate banner */}
      <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-[26px] font-normal text-espresso mb-1">
            {getGreeting(orgTimezone)},{" "}
            <strong className="font-bold">{firstName}</strong>
          </h1>
          <p className="text-sm text-bark">
            {formatDateLong(orgTimezone)} &mdash;{" "}
            {todayStats.taskCount > 0
              ? `${todayStats.taskCount} task${todayStats.taskCount !== 1 ? "s" : ""} logged \u00B7 ${formatHoursMinutes(todayStats.totalMs)} tracked today`
              : "No tasks logged yet today"}
          </p>
        </div>
        {sessionState === "idle" && (
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <button
              onClick={clockIn}
              disabled={sessionActionPending}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-sage text-white text-[13px] font-semibold cursor-pointer transition-all hover:bg-[#5a8a60] hover:-translate-y-px hover:shadow-[0_4px_12px_rgba(107,143,113,0.25)] disabled:opacity-60 disabled:cursor-not-allowed disabled:pointer-events-none"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21" /></svg>
              Clock In
            </button>
            <p className="text-[13px] italic text-stone">
              &ldquo;Let Every Minute Count With Purpose&rdquo;
            </p>
          </div>
        )}
      </div>

      {/* VA Performance Metrics — hidden on the dashboard until Ownership and
          Points have real data behind them instead of "coming soon"/"--"
          placeholders (Toni's call, 2026-11-06). Flip SHOW_PERFORMANCE_METRICS
          back to true once both are wired up; the admin Overview tab's own
          "Team Performance" card (same component, variant="compact") is
          untouched. */}
      {userId && SHOW_PERFORMANCE_METRICS && (
        <VAPerformanceMetrics
          vaIds={[userId]}
          orgTimezone={orgTimezone}
          variant="detail"
          isAdmin={hasBroadAdminAccess({ role })}
          teamMembers={teamMembers.filter((m) => m.profile.pay_rate_type === "hourly" && shownInFilters(m.profile)).map((m) => ({ id: m.profile.id, name: m.profile.full_name }))}
        />
      )}

      {/* Active Task Bar */}
      {activeTask && sessionState === "clocked-in" && (
        <ActiveTaskBar
          task={activeTask}
          startTime={activeTask.start_time}
          onScreenshot={desktopLive ? undefined : handleActiveTaskScreenshot}
          onNotes={handleNotes}
          onReshare={desktopLive ? undefined : handleReshare}
        />
      )}

      {/* Layout: Team (left) + Task Form (center) + Daily Planner + Projects/Assignments (right) */}
      {(() => {
        // ─── VA Visibility Rules ───────────────────────────────────
        const isVa = role === "va";
        const pos = normalizePosition(profile?.position) ?? "";
        const isProjectBased = pos === "Project Based";
        const isPerTask = pos === "Output Based";
        const isHourly = !isProjectBased && !isPerTask; // Full Time, Part Time, null
        const canSeeAvailable = isVa && !!profile?.can_see_available_tasks;
        // "manager" role is only ever granted alongside department "IT" (IT-admin
        // accounts that also do task work, e.g. Neil) — this carve-out lets them
        // claim/accept tasks the same as a VA without turning on full VA layout
        // (isVa alone still governs the grid/TeamSidebar/Quick Pick visibility).
        const canWorkTasks = isVa || (role === "manager" && profile?.department === "IT");

        // Grid: Log a Task/Assigned Tasks/Daily Budget are one tabbed box now
        // (TaskWidgetsTabs) — it takes the flexible middle column so it fills
        // whatever room is left between Team and Quick Pick's fixed widths,
        // instead of leaving dead space on the right at a fixed narrow width.
        // The Messages column takes roughly a fifth of the middle column back:
        // task rows are short and left a wide empty gutter, while a message
        // preview was truncating after a few words.
        // Messages is the left column for everyone, so a VA gets three columns
        // as well — it was stacked at the bottom of their right-hand rail,
        // under the task widgets, which is the last place anyone looks.
        const gridClass = isVa
          ? "grid-cols-1 md:grid-cols-[1fr_240px] lg:grid-cols-[300px_1fr_240px]"
          : "grid-cols-1 md:grid-cols-[1fr_280px] lg:grid-cols-[300px_1fr_280px]";

        // The Founder does not do tracked task work, so neither Quick Pick nor
        // the tasks up for grabs belong on their dashboard. Admins are still
        // staff and keep both.
        const isFounder = role === "founder";

        // Supervision and General Message both start a TRACKED message task, so
        // they only mean anything once a clock is running. Quick Pick holds
        // nothing else, so it appears exactly when they do — otherwise it is an
        // empty titled box.
        const showQuickPick = !isFounder && sessionState !== "idle";
        const showAvailableTasks = !isFounder && (canWorkTasks || hasBroadAdminAccess({ role }));

        return (
          <div className={`grid gap-5 mb-6 ${gridClass}`}>
            {/* Left: Messages, where conversation lives rather than buried under
                the task widgets on the right. */}
            {/* Suspense boundary: DashboardMessagePanel reads useSearchParams() to
                jump straight to a conversation from a "sent you a message"
                notification, which otherwise opts this page out of static
                rendering with a build error. */}
            {userId && (
              <Suspense fallback={null}>
                <DashboardMessagePanel currentUserId={userId} canModerate={hasModerationAccess(profile)} onCommunicationActivity={handleMessageActivity} />
              </Suspense>
            )}
            {/* Log a Task / Assigned Tasks / Daily Budget — one tabbed box instead of three stacked ones, sized to match Quick Pick's column. Assigned Tasks is the default view. */}
            {userId && (
              <TaskWidgetsTabs
                userId={userId}
                sessionState={sessionState}
                hasActiveTask={!!activeTask || sessionState === "clocked-in" || sessionState === "on-break"}
                onPlayAssignedTask={handlePlayAssignedTask}
                onPlayTodo={handlePlayTodo}
                onActiveTaskSubmitted={handleActiveTaskSubmitted}
                orgTimezone={orgTimezone}
                isAdmin={hasBroadAdminAccess({ role })}
                refetchCount={widgetRefetchCount}
                activeAssignedTaskId={activeTask?.assignedTaskId ?? null}
                activeTodoLabel={activeTask?.todoLabel ?? null}
                assignedKey={claimRefreshKey}
                claimRefreshKey={claimRefreshKey}
                onStartTask={handleCheckAndStartTask}
                onStopActiveTask={stopCurrentTask}
                role={role}
                activeTaskClientMemo={activeTask?.client_memo || ""}
                teamMembers={teamMembers.map((m) => m.profile)}
                clientOrgs={clientQuickPicks}
              />
            )}
            {/* Right column: Quick Pick, then the tasks up for grabs, then
                team monitoring underneath. */}
            <div className="space-y-5">
              {/* Quick Pick — only once clocked in, and never for the Founder */}
              {showQuickPick && (
                <ProjectSidebar
                  onQuickAction={handleQuickAction}
                  onQuickSwitchAction={handleQuickSwitchTask}
                  isAdmin={hasBroadAdminAccess({ role })}
                  clientQuickPicks={clientQuickPicks}
                  hideAgencyActions={clientOnlyVa}
                />
              )}
              {/* Tasks up for grabs, collapsed — admins are staff too, they
                  just are not usually shopping for one. */}
              {showAvailableTasks && (
                <AvailableTasksWidget
                  key={`avail-${claimRefreshKey}`}
                  onClaimed={() => setClaimRefreshKey((k) => k + 1)}
                  canSeeFixedPay={(isPerTask || canSeeAvailable) && !clientOnlyVa}
                  startCollapsed
                />
              )}
              {role !== "va" && (
                <TeamSidebar members={teamMembers} timeLogs={timeLogs} timezone={orgTimezone} />
              )}
            </div>
          </div>
        );
      })()}

      {/* Activity Log — VAs see only their own entries */}
      <ActivityLog
        logs={activityLogs}
        screenshots={screenshots}
        onAddScreenshot={captureScreenshot}
        role={role}
        currentUserId={userId || ""}
        profiles={teamMembers.map((m) => m.profile)}
        timezone={orgTimezone}
        onResumeTask={resumeOnHoldTask}
        onUpdateProgress={updateLogProgress}
        onRefresh={async () => {
          // Re-fetch logs after edit/create/correction
          const { data } = await supabase
            .from("time_logs")
            .select("*")
            .gte("start_time", activityLogFloorIso())
            .order("start_time", { ascending: false });
          if (data) setTimeLogs(data as TimeLog[]);
        }}
      />

      {userId && (
        <DashboardBoardView
          userId={userId}
          isAdmin={hasBroadAdminAccess({ role })}
          teamMembers={teamMembers.map((m) => m.profile)}
          orgTimezone={orgTimezone}
        />
      )}

      {/* ─── Live Session Prompt ─── */}
      {showLivePrompt && liveSessionData && (
        <LiveSessionPrompt
          liveSession={liveSessionData}
          onRejoin={() => rejoinTask(liveSessionData)}
          onStartNew={handleStartNewFromLivePrompt}
          onCancel={() => {
            setShowLivePrompt(false);
            setLiveSessionData(null);
            setPendingFormData(null);
          }}
        />
      )}

      {/* ─── Close Old Task: Screenshot Prompt ─── */}
      {closeOldStep === "screenshot" && liveSessionData && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-md mx-4">
            <div className="py-4 px-5 border-b border-parchment flex items-center justify-between">
              <h3 className="text-sm font-bold text-espresso">Close Previous Task</h3>
              <button
                onClick={() => {
                  setCloseOldStep(null);
                  setLiveSessionData(null);
                  setPendingFormData(null);
                  setPendingAssignedTaskId(null);
                  pendingAssignedTaskIdRef.current = null;
                  setWidgetRefetchCount((c) => c + 1);
                }}
                className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer"
              >
                &times;
              </button>
            </div>
            <div className="p-5 text-center">
              <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-cream flex items-center justify-center">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-terracotta">
                  <rect x="2" y="3" width="20" height="14" rx="2" />
                  <circle cx="12" cy="10" r="3" />
                  <path d="M5 21l3-3h8l3 3" />
                </svg>
              </div>
              <p className="text-sm text-espresso font-medium mb-1">Document your progress</p>
              <p className="text-xs text-bark mb-5">
                Take a screenshot before closing <strong>{liveSessionData.task_name}</strong>
              </p>
              <div className="flex gap-3">
                <button
                  onClick={skipCloseOldScreenshot}
                  className="flex-1 py-2.5 rounded-lg bg-parchment text-walnut border border-sand text-[13px] font-semibold cursor-pointer transition-all hover:bg-sand hover:text-espresso"
                >
                  Skip
                </button>
                <button
                  onClick={captureCloseOldScreenshot}
                  disabled={closeOldCapturing}
                  className="flex-1 py-2.5 rounded-lg bg-terracotta text-white text-[13px] font-semibold cursor-pointer transition-all hover:bg-[#a85840] disabled:opacity-50"
                >
                  {closeOldCapturing ? "Capturing..." : "Take Screenshot"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── Close Old Task: Status + Memo ─── */}
      {closeOldStep === "details" && liveSessionData && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-lg mx-4">
            <div className="py-4 px-5 border-b border-parchment flex items-center justify-between">
              <h3 className="text-sm font-bold text-espresso">
                Close: {liveSessionData.task_name}
              </h3>
              <button
                onClick={() => {
                  setCloseOldStep(null);
                  setLiveSessionData(null);
                  setPendingFormData(null);
                  setCloseOldScreenshotBlob(null);
                  setCloseOldStatus("");
                  setCloseOldMemoType("");
                  setCloseOldMemoText("");
                  setCloseOldClientMemo("");
                  setCloseOldInternalMemo("");
                  setBreakPending(false);
                  setPendingAssignedTaskId(null);
                  pendingAssignedTaskIdRef.current = null;
                  setWidgetRefetchCount((c) => c + 1);
                }}
                className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer"
              >
                &times;
              </button>
            </div>
            <div className="p-5">
              {/* Task Status */}
              <div className="mb-4">
                <p className="text-[11px] font-semibold text-walnut mb-2 tracking-wide">Task Status</p>
                <div className="flex gap-2">
                  {["In Progress", "Completed", "On Hold"].map((status) => (
                    <button
                      key={status}
                      onClick={() => setCloseOldStatus(status)}
                      className={`flex-1 py-2 rounded-lg text-xs font-semibold cursor-pointer transition-all ${
                        closeOldStatus === status
                          ? status === "Completed"
                            ? "bg-sage text-white border border-sage"
                            : status === "On Hold"
                            ? "bg-amber text-white border border-amber"
                            : "bg-terracotta text-white border border-terracotta"
                          : "border border-sand bg-white text-bark hover:border-terracotta"
                      }`}
                    >
                      {status}
                    </button>
                  ))}
                </div>
              </div>

              {/* Memos */}
              <div className="mb-3">
                <div className="flex items-center gap-2 mb-2">
                  <p className="text-[11px] font-semibold text-walnut tracking-wide">Client Memo <span className="text-stone font-normal">(at least one memo required)</span></p>
                  <button
                    type="button"
                    onClick={() => setShowCloseOldMemoGuide(!showCloseOldMemoGuide)}
                    className="text-[10px] w-4 h-4 rounded-full bg-slate-blue-soft text-slate-blue font-bold leading-none flex items-center justify-center cursor-pointer hover:bg-slate-blue hover:text-white transition-all flex-shrink-0"
                    title="Memo writing guide"
                  >
                    ?
                  </button>
                </div>
                {showCloseOldMemoGuide && (
                  <div className="mb-3 p-3 rounded-lg bg-parchment border border-sand text-[11px] text-walnut">
                    <p className="font-semibold mb-1.5 text-espresso">Client Memo Guide</p>
                    <p className="mb-2 italic text-[10px] text-walnut">Client Memo should answer: Who, What, Where, Why, Status.</p>
                    <div className="space-y-1">
                      <p><span className="font-semibold">1. Who:</span> Who</p>
                      <p><span className="font-semibold">2. What:</span> Event, task title, or specific item (e.g., Checking May payment, Early bird flyer)</p>
                      <p><span className="font-semibold">3. Where:</span> Platform or destination (e.g., Social media post, Email Marketing, CRM)</p>
                      <p><span className="font-semibold">4. Why:</span> Purpose (e.g., Start Production, Continue Production, Revise flyer)</p>
                      <p><span className="font-semibold">5. Status:</span> Done, Pause</p>
                    </div>
                  </div>
                )}
                <textarea
                  value={closeOldClientMemo}
                  onChange={(e) => setCloseOldClientMemo(limitToWords(e.target.value, CLIENT_MEMO_WORD_LIMIT))}
                  placeholder="Notes visible to the client..."
                  rows={3}
                  className="w-full py-2.5 px-[13px] border border-sand rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-terracotta focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)] placeholder:text-stone resize-none"
                />
                <p className="text-[10px] text-stone mt-1">
                  {Math.max(0, CLIENT_MEMO_WORD_LIMIT - countWords(closeOldClientMemo))} words remaining
                </p>
              </div>

              {/* Internal Memo */}
              <div className="mb-3">
                <p className="text-[11px] font-semibold text-walnut mb-2 tracking-wide">Internal Memo</p>
                <textarea
                  value={closeOldInternalMemo}
                  onChange={(e) => setCloseOldInternalMemo(e.target.value)}
                  placeholder="Internal notes (not visible to client)..."
                  rows={3}
                  className="w-full py-2.5 px-[13px] border border-sand rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-terracotta focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)] placeholder:text-stone resize-none"
                />
              </div>

              {/* Task Rating (optional) */}
              <div className="mb-3">
                <div className="flex items-center gap-1.5 mb-2">
                  <p className="text-[11px] font-semibold text-walnut tracking-wide">
                    Task Rating <span className="text-stone font-normal">(optional)</span>
                  </p>
                  <button
                    onClick={() => setShowCloseOldRatingGuide(!showCloseOldRatingGuide)}
                    className="w-4 h-4 rounded-full border border-bark text-bark text-[9px] font-bold leading-none flex items-center justify-center hover:bg-parchment cursor-pointer shrink-0"
                    title="What feedback are we looking for?"
                  >?</button>
                </div>
                {showCloseOldRatingGuide && (
                  <div className="mb-2 bg-parchment border border-sand rounded-lg p-3 text-[11px] text-bark">
                    <p className="font-semibold text-espresso mb-1.5">What feedback helps us improve:</p>
                    <ul className="space-y-1">
                      <li>• What&apos;s working well with this task</li>
                      <li>• What&apos;s not working or where the challenge is</li>
                      <li>• How it can be fixed or improved</li>
                      <li>• Area: <span className="text-walnut font-medium">instruction, communication, technical,</span> or <span className="text-walnut font-medium">resources</span></li>
                    </ul>
                  </div>
                )}
                <div className="flex gap-1.5 mb-2">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      onClick={() => setCloseOldRating(closeOldRating === star ? null : star)}
                      className={`flex-1 py-2 rounded-lg text-sm font-bold cursor-pointer transition-all ${
                        closeOldRating !== null && star <= closeOldRating
                          ? "bg-amber text-white border border-amber"
                          : "border border-sand bg-white text-stone hover:border-amber"
                      }`}
                    >
                      ★
                    </button>
                  ))}
                </div>
                {closeOldRating !== null && (
                  <div>
                    <textarea
                      value={closeOldRatingNote}
                      onChange={(e) => setCloseOldRatingNote(e.target.value)}
                      placeholder="Explain your rating (at least 5 words)..."
                      rows={2}
                      className="w-full py-2.5 px-[13px] border border-sand rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-amber focus:shadow-[0_0_0_3px_rgba(212,192,122,0.12)] placeholder:text-stone resize-none"
                    />
                    {closeOldRatingNote.trim().split(/\s+/).filter(Boolean).length > 0 &&
                      closeOldRatingNote.trim().split(/\s+/).filter(Boolean).length < 5 && (
                        <p className="text-[10px] text-terracotta mt-1">
                          Please write at least 5 words to explain your rating.
                        </p>
                      )}
                  </div>
                )}
              </div>

              <div className="flex gap-3 mt-4">
                <button
                  onClick={() => {
                    setCloseOldStep(null);
                    setLiveSessionData(null);
                    setPendingFormData(null);
                    setCloseOldScreenshotBlob(null);
                    setCloseOldStatus("");
                    setCloseOldMemoType("");
                    setCloseOldMemoText("");
                    setCloseOldClientMemo("");
                    setCloseOldInternalMemo("");
                    setBreakPending(false);
                    setPendingAssignedTaskId(null);
                    pendingAssignedTaskIdRef.current = null;
                    setWidgetRefetchCount((c) => c + 1);
                  }}
                  className="flex-1 py-2.5 rounded-lg bg-parchment text-walnut border border-sand text-[13px] font-semibold cursor-pointer transition-all hover:bg-sand hover:text-espresso"
                >
                  Cancel
                </button>
                <button
                  onClick={closeOldAndStartNew}
                  disabled={
                    !closeOldStatus ||
                    (!closeOldClientMemo.trim() && !closeOldInternalMemo.trim()) ||
                    (closeOldRating !== null && closeOldRatingNote.trim().split(/\s+/).filter(Boolean).length < 5)
                  }
                  className="flex-1 py-2.5 rounded-lg bg-terracotta text-white text-[13px] font-semibold cursor-pointer transition-all hover:bg-[#a85840] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {breakPending ? "Close & Break" : "Close & Start New Task"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Notes Modal */}
      {showNotesModal && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-md mx-4">
            <div className="py-4 px-5 border-b border-parchment flex items-center justify-between">
              <h3 className="text-sm font-bold text-espresso">Task Notes</h3>
              <button
                onClick={() => setShowNotesModal(false)}
                className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer"
              >
                &times;
              </button>
            </div>
            <div className="p-5">
              <div className="mb-3">
                <label className="block text-[11px] font-semibold text-slate-blue mb-1">
                  Client Memo
                </label>
                <textarea
                  value={notesClientMemo}
                  onChange={(e) => setNotesClientMemo(limitToWords(e.target.value, CLIENT_MEMO_WORD_LIMIT))}
                  placeholder="Notes visible to the client..."
                  rows={3}
                  className="w-full py-2.5 px-[13px] border border-slate-blue/30 rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-slate-blue focus:shadow-[0_0_0_3px_rgba(100,116,139,0.08)] placeholder:text-stone resize-none"
                />
                <p className="text-[10px] text-stone mt-1">
                  {Math.max(0, CLIENT_MEMO_WORD_LIMIT - countWords(notesClientMemo))} words remaining
                </p>
              </div>
              <div className="mb-4">
                <label className="block text-[11px] font-semibold text-walnut mb-1">
                  Internal Memo
                </label>
                <textarea
                  value={notesContent}
                  onChange={(e) => setNotesContent(e.target.value)}
                  placeholder="Internal notes (not visible to client)..."
                  rows={3}
                  className="w-full py-2.5 px-[13px] border border-walnut/30 rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-walnut focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)] placeholder:text-stone resize-none"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setShowNotesModal(false)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-parchment text-walnut border border-sand text-[13px] font-semibold cursor-pointer transition-all hover:bg-sand hover:text-espresso"
                >
                  Cancel
                </button>
                <button
                  onClick={saveNotes}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-terracotta text-white text-[13px] font-semibold cursor-pointer transition-all hover:bg-[#a85840]"
                >
                  Save Notes
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── Clock Out gate (Phase 3, Toni's call, 2026-11-02) ─── */}
      {/* The copy below used to promise "Stop or Submit each one" with no
          actual button to do either — a VA who ended up here (confirmed
          live, 2026-11-04) had no way to resolve it short of guessing a
          workaround. Each row now has a real Stop, so this is never a dead
          end even if something else leaves a stray log open in the future. */}
      {clockOutBlockedTasks && clockOutBlockedTasks.length > 0 && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-lg mx-4">
            <div className="py-4 px-5 border-b border-parchment">
              <h3 className="text-sm font-bold text-espresso">
                Finish These Before Clocking Out
              </h3>
              <p className="mt-1 text-xs text-stone">
                {clockOutBlockedTasks.length === 1
                  ? "This task is still running:"
                  : `${clockOutBlockedTasks.length} tasks are still running:`}{" "}
                Stop each one, then try Clock Out again.
              </p>
            </div>
            <div className="p-5 space-y-2">
              {clockOutBlockedTasks.map((t) => (
                <div
                  key={t.logId}
                  className="flex items-center gap-2 py-2 px-3 rounded-lg border border-sand bg-cream/40"
                >
                  <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-amber-50 text-amber-500 border border-amber-200">
                    In Progress
                  </span>
                  <span className="text-[13px] font-semibold text-espresso flex-1 min-w-0 truncate">{t.task_name}</span>
                  <button
                    onClick={() => void stopBlockedTask(t)}
                    disabled={stoppingBlockedLogId === t.logId}
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-[#a85840] transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {stoppingBlockedLogId === t.logId ? "Stopping..." : "Stop"}
                  </button>
                </div>
              ))}
            </div>
            <div className="py-3 px-5 border-t border-parchment flex justify-end">
              <button
                onClick={() => setClockOutBlockedTasks(null)}
                className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── End of Day Review Modal ─── */}
      {showClockOutModal && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-lg mx-4">
            <div className="py-4 px-5 border-b border-parchment flex items-center justify-between">
              <h3 className="text-sm font-bold text-espresso">
                End of Day Review
              </h3>
              <button
                onClick={cancelClockOutModal}
                className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer"
              >
                &times;
              </button>
            </div>
            <div className="p-5">
              {/* Mood Rating */}
              <div className="mb-3">
                <p className="text-[11px] font-semibold text-walnut mb-2 tracking-wide">
                  How was your day? <span className="text-stone font-normal">(optional)</span>
                </p>
                <div className="flex gap-2">
                  {([
                    { value: 'bad' as const, emoji: "\uD83D\uDE1E", label: "Not great" },
                    { value: 'neutral' as const, emoji: "\uD83D\uDE10", label: "Okay" },
                    { value: 'good' as const, emoji: "\uD83D\uDE0A", label: "Great" },
                  ]).map((mood) => (
                    <button
                      key={mood.value}
                      onClick={() => setClockOutMood(clockOutMood === mood.value ? null : mood.value)}
                      className={`flex-1 flex flex-col items-center gap-1 py-2.5 rounded-lg text-xs font-semibold cursor-pointer transition-all ${
                        clockOutMood === mood.value
                          ? mood.value === 'good'
                            ? "bg-sage text-white border-2 border-sage"
                            : mood.value === 'bad'
                            ? "bg-terracotta text-white border-2 border-terracotta"
                            : "bg-amber text-white border-2 border-amber"
                          : "border border-sand bg-white text-bark hover:border-terracotta"
                      }`}
                    >
                      <span className="text-xl">{mood.emoji}</span>
                      <span className="text-[10px]">{mood.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Day Summary (optional) */}
              <div className="mb-3">
                <p className="text-[11px] font-semibold text-walnut mb-2 tracking-wide">
                  What did you get done today? <span className="text-stone font-normal">(optional)</span>
                </p>
                <textarea
                  value={clockOutSummary}
                  onChange={(e) => setClockOutSummary(e.target.value)}
                  placeholder="Summarize what you worked on today..."
                  rows={3}
                  className="w-full py-2.5 px-[13px] border border-sand rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-walnut focus:shadow-[0_0_0_3px_rgba(93,75,60,0.08)] placeholder:text-stone resize-none"
                />
              </div>

              {/* Day Rating (optional) */}
              <div className="mb-3">
                <div className="flex items-center gap-1.5 mb-2">
                  <p className="text-[11px] font-semibold text-walnut tracking-wide">
                    Day Rating <span className="text-stone font-normal">(optional)</span>
                  </p>
                  <button
                    onClick={() => setShowClockOutRatingGuide(!showClockOutRatingGuide)}
                    className="w-4 h-4 rounded-full border border-bark text-bark text-[9px] font-bold leading-none flex items-center justify-center hover:bg-parchment cursor-pointer shrink-0"
                    title="What feedback are we looking for?"
                  >?</button>
                </div>
                {showClockOutRatingGuide && (
                  <div className="mb-2 bg-parchment border border-sand rounded-lg p-3 text-[11px] text-bark">
                    <p className="font-semibold text-espresso mb-1.5">How was your overall day?</p>
                    <ul className="space-y-1">
                      <li>• What went well today</li>
                      <li>• What was challenging or frustrating</li>
                      <li>• What would have made today better</li>
                      <li>• Area: <span className="text-walnut font-medium">instruction, communication, technical,</span> or <span className="text-walnut font-medium">resources</span></li>
                    </ul>
                  </div>
                )}
                <div className="flex gap-1.5 mb-2">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      onClick={() => setClockOutRating(clockOutRating === star ? null : star)}
                      className={`flex-1 py-2 rounded-lg text-sm font-bold cursor-pointer transition-all ${
                        clockOutRating !== null && star <= clockOutRating
                          ? "bg-amber text-white border border-amber"
                          : "border border-sand bg-white text-stone hover:border-amber"
                      }`}
                    >
                      ★
                    </button>
                  ))}
                </div>
                {clockOutRating !== null && (
                  <div>
                    <textarea
                      value={clockOutRatingNote}
                      onChange={(e) => setClockOutRatingNote(e.target.value)}
                      placeholder="Explain your day rating (at least 5 words)..."
                      rows={2}
                      className="w-full py-2.5 px-[13px] border border-sand rounded-lg text-[13px] text-ink bg-white outline-none transition-all focus:border-amber focus:shadow-[0_0_0_3px_rgba(212,192,122,0.12)] placeholder:text-stone resize-none"
                    />
                    {clockOutRatingNote.trim().split(/\s+/).filter(Boolean).length > 0 &&
                      clockOutRatingNote.trim().split(/\s+/).filter(Boolean).length < 5 && (
                        <p className="text-[10px] text-terracotta mt-1">
                          Please write at least 5 words to explain your rating.
                        </p>
                      )}
                  </div>
                )}
              </div>

              {/* Submit */}
              <div className="flex gap-3 mt-4">
                <button
                  onClick={cancelClockOutModal}
                  className="flex-1 py-2.5 rounded-lg bg-parchment text-walnut border border-sand text-[13px] font-semibold cursor-pointer transition-all hover:bg-sand hover:text-espresso"
                >
                  Cancel
                </button>
                <button
                  onClick={submitDayReviewAndClockOut}
                  disabled={
                    clockingOut ||
                    (clockOutRating !== null && clockOutRatingNote.trim().split(/\s+/).filter(Boolean).length < 5)
                  }
                  className="flex-1 py-2.5 rounded-lg bg-sage text-white text-[13px] font-semibold cursor-pointer transition-all hover:bg-sage/90 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {clockingOut ? "Clocking out..." : "Clock Out"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* ─── Next Activity (convenience prompt, not a gate) ─── */}
      {/* Shown right after an activity wraps up with nothing to auto-continue
          into — a break ending with the old task Completed (In Progress / On
          Hold ones just auto-resume in endBreak, no modal), or submitting the
          task currently being worked (handleActiveTaskSubmitted). The
          just-submitted task's timer is already closed by the time this
          shows (Toni's call, 2026-11-04) — this is just a nudge toward
          picking what's next, not the only way to get past it, so it's
          dismissible: a VA who wants to clock out or just sit idle for a
          moment isn't forced through it. Same tab pattern as the dashboard's
          own Log an Activity / Assigned Tasks box. */}
      {showNextActivityModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4 py-8 overflow-y-auto">
          <div className="bg-white rounded-xl border border-sand shadow-xl w-full max-w-md my-auto">
            <div className="py-4 px-5 border-b border-parchment flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-espresso">
                  {nextActivityReason === "submit" ? "Task Submitted!" : "Welcome Back!"}
                </h3>
                <p className="text-xs text-bark mt-1">Log an activity to keep your time tracked.</p>
              </div>
              <button
                type="button"
                onClick={() => setShowNextActivityModal(false)}
                title="Not now"
                className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer shrink-0"
              >
                &times;
              </button>
            </div>
            <div className="flex border-b border-parchment">
              {(["log", "assigned"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setNextActivityTab(tab)}
                  className={`flex-1 px-2 py-2.5 text-[11px] font-semibold uppercase tracking-wide transition-colors cursor-pointer ${
                    nextActivityTab === tab
                      ? "text-terracotta border-b-2 border-terracotta bg-terracotta-soft/40"
                      : "text-stone hover:text-espresso border-b-2 border-transparent"
                  }`}
                >
                  {tab === "log" ? "Log an Activity" : "Assigned Task"}
                </button>
              ))}
            </div>
            <div className="p-4">
              {nextActivityTab === "log" ? (
                <TaskEntryForm
                  onStartTask={async (data) => {
                    setShowNextActivityModal(false);
                    await handleCheckAndStartTask(data);
                  }}
                  // activeTask is already null by now in both cases that get
                  // here (the just-submitted task's timer closes before this
                  // modal shows — see handleActiveTaskSubmitted — and a
                  // break-with-nothing-to-resume clears it the same way), so
                  // starting the next one never needs to close anything first.
                  hasActiveTask={!!activeTask}
                  activeTaskClientMemo={activeTask?.client_memo || ""}
                  role={role}
                  sessionState={sessionState}
                  clientOrgs={clientQuickPicks}
                  bare
                />
              ) : (
                userId && (
                  <AssignedTasksWidget
                    key={`post-break-assigned-${claimRefreshKey}`}
                    userId={userId}
                    sessionState={sessionState}
                    hasActiveTask={!!activeTask}
                    onPlayAssignedTask={(task) => {
                      setShowNextActivityModal(false);
                      handlePlayAssignedTask(task);
                    }}
                    onPlayTodo={(task, todo) => {
                      setShowNextActivityModal(false);
                      handlePlayTodo(task, todo);
                    }}
                    onStopActiveTask={stopCurrentTask}
                    orgTimezone={orgTimezone}
                    isAdmin={hasBroadAdminAccess({ role })}
                    refetchCount={widgetRefetchCount}
                    bare
                  />
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* ─── Message Notifications ─── */}
      {messages.length > 0 && (
        <div className="fixed bottom-3 left-3 right-3 z-50 flex max-h-[45dvh] flex-col gap-3 overflow-y-auto md:bottom-6 md:left-auto md:right-6 md:max-h-none md:max-w-sm md:overflow-visible">
          {messages.map((msg) => (
            <div
              key={msg.id}
              className="bg-white rounded-xl border border-sand shadow-lg p-4 animate-in slide-in-from-right"
            >
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-full bg-terracotta flex items-center justify-center shrink-0">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] font-semibold text-terracotta mb-0.5">
                    Message from {msg.senderName}
                  </div>
                  <div className="text-[13px] text-espresso leading-snug">
                    {msg.content}
                  </div>
                  <div className="text-[10px] text-stone mt-1">
                    {new Date(msg.created_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: orgTimezone })}
                  </div>
                </div>
                <button
                  onClick={() => dismissMessage(msg.id)}
                  className="text-bark hover:text-terracotta text-lg leading-none shrink-0 cursor-pointer"
                >
                  &times;
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── Gap Fill Modal (non-dismissable) ─────────────────── */}
      {showGapFillModal && gapFillStartTime && (
        <GapFillModal
          gapStart={gapFillStartTime}
          orgTimezone={orgTimezone}
          onSubmit={handleGapFillSubmit}
        />
      )}

      {/* ── Extension Install Popup ────────────────────────────── */}
      {showExtensionPopup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <div className="w-full max-w-lg rounded-xl border border-sand bg-white shadow-xl overflow-hidden">
            {/* Header */}
            <div className="px-6 pt-6 pb-4 border-b border-sand">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-bark mb-1">Setup Required</div>
              <h2 className="font-serif text-xl font-bold text-espresso">Install Screen Capture Extension</h2>
              <p className="mt-1 text-sm text-bark">You need to install the Chrome extension to capture screenshots automatically while you work.</p>
            </div>

            {/* Steps */}
            <div className="px-6 py-5 space-y-4 max-h-[60vh] overflow-y-auto">
              {[
                {
                  n: 1,
                  title: "Download the extension",
                  body: (
                    <span>
                      Click below to download the extension file.
                      <a
                        href="/api/download-extension"
                        className="ml-2 inline-flex items-center gap-1 rounded-md bg-terracotta px-3 py-1 text-xs font-semibold text-white hover:bg-terracotta/90"
                      >
                        ⬇ Download (.zip)
                      </a>
                    </span>
                  ),
                },
                {
                  n: 2,
                  title: "Extract the zip file",
                  body: (
                    <span>
                      <strong>Windows:</strong> Right-click the file → <strong>Extract All…</strong> → Extract.{" "}
                      <strong>Mac:</strong> Double-click to extract. You&apos;ll get a folder called{" "}
                      <code className="bg-parchment px-1.5 py-0.5 rounded text-terracotta text-[11px]">chrome-extension</code>.
                    </span>
                  ),
                },
                {
                  n: 3,
                  title: "Open Chrome Extensions",
                  body: (
                    <span>
                      In Chrome, type{" "}
                      <code className="bg-parchment px-1.5 py-0.5 rounded text-terracotta text-[11px]">chrome://extensions</code>{" "}
                      in the address bar. Turn on <strong>Developer mode</strong> (toggle in the top right).
                    </span>
                  ),
                },
                {
                  n: 4,
                  title: "Load the extension",
                  body: (
                    <span>
                      Click <strong>&ldquo;Load unpacked&rdquo;</strong> and select the{" "}
                      <code className="bg-parchment px-1.5 py-0.5 rounded text-terracotta text-[11px]">chrome-extension</code>{" "}
                      folder you extracted.
                    </span>
                  ),
                },
                {
                  n: 5,
                  title: "Sign in",
                  body: "Click the puzzle piece icon in Chrome's toolbar → click MinuteFlow → sign in with your MinuteFlow email and password.",
                },
              ].map(({ n, title, body }) => (
                <div key={n} className="flex gap-3">
                  <div className="w-7 h-7 rounded-full bg-terracotta text-white flex items-center justify-center text-xs font-bold shrink-0 mt-0.5">
                    {n}
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-espresso">{title}</p>
                    <p className="text-xs text-bark mt-0.5 leading-relaxed">{body}</p>
                  </div>
                </div>
              ))}

              <div className="rounded-lg bg-sage-soft border border-[#b5ceb8] p-3 text-xs text-espresso">
                <strong>What it does:</strong> Silently captures your active tab when you start or switch tasks. No bookmarks, personal tabs, or private info is ever captured.
              </div>
            </div>

            {/* Footer */}
            <div className="px-6 py-4 border-t border-sand flex gap-3">
              <a
                href="/install"
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 rounded-lg border border-sand bg-parchment px-4 py-2.5 text-[13px] font-semibold text-walnut hover:bg-sand text-center transition-colors"
              >
                Open Full Guide
              </a>
              <button
                onClick={async () => {
                  setShowExtensionPopup(false);
                  if (userId) {
                    await supabase
                      .from("profiles")
                      .update({ extension_popup_shown: true })
                      .eq("id", userId);
                  }
                }}
                className="flex-1 rounded-lg bg-terracotta px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-terracotta/90 transition-colors cursor-pointer"
              >
                Got it, I&apos;ll install it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
