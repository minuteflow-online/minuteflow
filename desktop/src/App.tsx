import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import LoginScreen from "./components/LoginScreen";
import ClockPanel, { type ClockState } from "./components/ClockPanel";
import TaskWidgetsTabs from "./components/TaskWidgetsTabs";
import TodoPanel from "./components/TodoPanel";
import MessageBoardPanel from "./components/MessageBoardPanel";
import NotificationBell from "./components/NotificationBell";
import SubmitWorkModal from "./components/SubmitWorkModal";
import * as auth from "./lib/db";
import * as clock from "./lib/clock";
import { fetchAssignedTasks, fetchAssignedTasksForVa, reorderAssignedTasks, setAssignedTaskStatus, todoLabel, type VAAssignedTask, type AssignedTaskStatus, type TaskTodo } from "./lib/tasks";
import { startAssignedTask } from "./lib/startTask";
import { captureAndUploadScreenshot } from "./lib/screenshot";
import { startAutoCapture } from "./lib/autoCapture";
import { startDesktopHeartbeat } from "./lib/desktopHeartbeat";
import { fetchTeamRoster, fetchTeamTimeLogs, type TeamRosterMember, type TeamTimeLog } from "./lib/team";
import TeamPanel from "./components/TeamPanel";
import ClockOutModal from "./components/ClockOutModal";
import QuickPickPanel from "./components/QuickPickPanel";
import {
  fetchClientQuickPick,
  fetchWorkContext,
  inPlace,
  switchWorkContext,
  type ClientQuickPick,
  type WorkContext,
} from "./lib/workContext";
import pkg from "../package.json";
import HeaderClock from "./components/HeaderClock";

// Desktop has no realtime channel (no supabase-js here), so this poll is the
// whole web -> desktop sync latency; 15s was noticeably laggy in testing. It's
// one single-row read per user.
const SESSION_POLL_MS = 5000;
const TASKS_POLL_MS = 30000;
const TEAM_POLL_MS = 30000;

function isOnBreak(activeTask: clock.ActiveTask | null): boolean {
  if (!activeTask) return false;
  return Boolean(activeTask.isBreak) || activeTask.category === "Personal";
}

export default function App() {
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [userId, setUserId] = useState<string | null>(null);
  const [profile, setProfile] = useState<clock.Profile | null>(null);
  const [orgTimezone, setOrgTimezone] = useState("UTC");

  const [sessionRow, setSessionRow] = useState<clock.SessionRow | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [showClockOutModal, setShowClockOutModal] = useState(false);

  const [tasks, setTasks] = useState<VAAssignedTask[]>([]);
  // "Working for" (client switcher). Shared with the web dashboard through
  // the sessions row, so it's re-read on the same poll as the task list.
  const [workCtx, setWorkCtx] = useState<WorkContext | null>(null);
  const [clientPick, setClientPick] = useState<ClientQuickPick | null>(null);
  const [switchingPlace, setSwitchingPlace] = useState(false);
  const [placeNotice, setPlaceNotice] = useState<string | null>(null);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [selectedTask, setSelectedTask] = useState<VAAssignedTask | null>(null);
  const [startingId, setStartingId] = useState<number | null>(null);
  const [stoppingId, setStoppingId] = useState<number | null>(null);
  const [playingTodoId, setPlayingTodoId] = useState<number | null>(null);
  const [submitTarget, setSubmitTarget] = useState<VAAssignedTask | null>(null);
  // Admin's "View as VA" (Toni's call, 2026-11-13), ported from web's
  // dashboard. Kept entirely separate from `tasks`/loadTasks above — that
  // flow is wired into every real action handler (Start/Stop/Submit/
  // reorder), which should always act on the admin's OWN tasks regardless of
  // who they're currently looking at.
  const [viewAsVaId, setViewAsVaId] = useState<string | null>(null);
  const [viewedTasks, setViewedTasks] = useState<VAAssignedTask[]>([]);
  const [viewedTasksLoading, setViewedTasksLoading] = useState(false);
  // The task that was active right before Break — held in local state the
  // same way the dashboard's preBreakTask is, so End Break can land straight
  // back on it with no prompt (Toni's call). See clock.ts's startBreak/
  // endBreak for why this can't just live on the session row instead.
  const [preBreakTask, setPreBreakTask] = useState<clock.ActiveTask | null>(null);

  const [captureStatus, setCaptureStatus] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [rightTab, setRightTab] = useState<"todo" | "messages" | "team">("todo");
  const [teamMembers, setTeamMembers] = useState<TeamRosterMember[]>([]);
  const [teamTimeLogs, setTeamTimeLogs] = useState<TeamTimeLog[]>([]);
  const [teamLoading, setTeamLoading] = useState(true);
  const [dmRequest, setDmRequest] = useState<{ senderId: string; nonce: number } | null>(null);
  const [launchAtStartup, setLaunchAtStartupState] = useState(false);

  const userIdRef = useRef<string | null>(null);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  // Read by autoCapture's loop on every tick (see sessionRowRef effect below)
  // rather than closed over once — sessionRow updates far more often than
  // the 5-minute capture interval restarts, and a closure taken at effect-run
  // time would otherwise freeze on whatever task/break state happened to be
  // current when the VA signed in.
  const sessionRowRef = useRef<clock.SessionRow | null>(null);
  useEffect(() => {
    sessionRowRef.current = sessionRow;
  }, [sessionRow]);

  // Tells the server desktop is open, so the extension/web stand down
  // instead of capturing alongside it (Toni's call, 2026-11-16 — found
  // reviewing Admin screenshots that the extension was still covering a VA
  // who was on desktop). Same lifecycle as autoCapture below.
  useEffect(() => {
    if (!userId) return;
    return startDesktopHeartbeat(userId);
  }, [userId]);

  // Automatic screenshot every 5 minutes while clocked in — desktop's
  // equivalent of the Chrome extension's background capture loop (see
  // autoCapture.ts). Tied to userId alone (not sessionRow) so the interval
  // itself isn't torn down and recreated on every clock in/out/task switch —
  // each tick reads the live session state off the ref above instead.
  useEffect(() => {
    if (!userId) return;
    return startAutoCapture(() => {
      const row = sessionRowRef.current;
      if (!row?.clocked_in) return null;
      const task = row.active_task;
      return {
        userId,
        isOnBreak: isOnBreak(task),
        activeLogId: task?.logId ? Number(task.logId) : null,
      };
    });
  }, [userId]);

  const loadForUser = useCallback(async (uid: string) => {
    const [p, tz, s] = await Promise.all([
      clock.fetchProfile(uid),
      clock.fetchOrgTimezone(),
      clock.fetchSession(uid),
    ]);
    setProfile(p);
    setOrgTimezone(tz);
    setSessionRow(s);
  }, []);

  const loadTasks = useCallback(async (uid: string) => {
    setTasksLoading(true);
    // Not awaited with the tasks: a slow or failed read just leaves the last
    // known place (or none — then nothing is hidden).
    void fetchWorkContext().then((ctx) => {
      if (ctx) setWorkCtx(ctx);
    });
    try {
      const rows = await fetchAssignedTasks(uid);
      setTasks(rows);
      // Without this, a selected task's own object goes stale the moment a
      // poll refreshes `tasks` — same fix MessageBoardPanel's loadTopics
      // already uses for activeThread. Caught live: a brand-new task's
      // to-dos are added a moment after the task itself (TaskEditor posts
      // them one at a time after the create), so selecting it right away
      // could freeze on the zero-to-dos snapshot forever, even once the
      // to-dos existed server-side. `?? prev` leaves it alone when the
      // selected task isn't in this list for some other reason.
      setSelectedTask((prev) => (prev ? (rows.find((t) => t.id === prev.id) ?? prev) : prev));
    } catch {
      // Non-critical — leave the previous list showing rather than blank it.
    } finally {
      setTasksLoading(false);
    }
  }, []);

  // Initial auth check — restores a session saved from a previous run.
  useEffect(() => {
    (async () => {
      const session = await auth.ensureAuth();
      if (session) {
        setUserId(session.user.id);
        await Promise.all([loadForUser(session.user.id), loadTasks(session.user.id)]);
      }
      setCheckingAuth(false);
    })();
  }, [loadForUser, loadTasks]);

  // Poll session + tasks so a clock-in/task change made on the web app or the
  // extension shows up here too, same idea as the extension's own poll loop.
  useEffect(() => {
    if (!userId) return;
    // A failed poll used to be swallowed silently, leaving stale clock state on
    // screen with no hint anything was wrong; surface it, and clear on success.
    const pollSession = () => {
      clock
        .fetchSession(userId)
        .then((s) => {
          setSessionRow(s);
          setSyncError(null);
        })
        .catch((err) => {
          setSyncError(err instanceof Error ? err.message : "unknown error");
        });
    };
    const sessionTimer = setInterval(pollSession, SESSION_POLL_MS);
    const tasksTimer = setInterval(() => {
      loadTasks(userId);
    }, TASKS_POLL_MS);
    // Catch up right away when the window is brought back (it hides to tray,
    // where timers are slowed) instead of waiting out the next interval.
    const onFocus = () => pollSession();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(sessionTimer);
      clearInterval(tasksTimer);
      window.removeEventListener("focus", onFocus);
    };
  }, [userId, loadTasks]);

  // Fetches the selected VA's own tasks whenever the admin's "View as VA"
  // pick changes — separate from the poll above, since this isn't the
  // signed-in user's own data. Clearing the pick (back to "My View") just
  // drops the stale list rather than leaving it to flash on reselect.
  useEffect(() => {
    if (!viewAsVaId) {
      setViewedTasks([]);
      return;
    }
    let cancelled = false;
    setViewedTasksLoading(true);
    fetchAssignedTasksForVa(viewAsVaId)
      .then((rows) => {
        if (!cancelled) setViewedTasks(rows);
      })
      .finally(() => {
        if (!cancelled) setViewedTasksLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewAsVaId]);

  const loadTeam = useCallback(async () => {
    setTeamLoading(true);
    try {
      const [members, logs] = await Promise.all([fetchTeamRoster(), fetchTeamTimeLogs()]);
      setTeamMembers(members);
      setTeamTimeLogs(logs);
    } catch {
      // Non-critical — leave the previous list showing rather than blank it.
    } finally {
      setTeamLoading(false);
    }
  }, []);

  // Team roster — admin-only (role !== "va"), same gate web's dashboard uses
  // for TeamSidebar. Separate from the initial auth-check Promise.all since
  // profile.role isn't known until loadForUser resolves and sets state; this
  // fires once role becomes available (and again if it ever changes without
  // a re-login).
  useEffect(() => {
    if (!userId || !profile?.role || profile.role === "va") return;
    loadTeam();
    const timer = setInterval(loadTeam, TEAM_POLL_MS);
    return () => clearInterval(timer);
  }, [userId, profile?.role, loadTeam]);

  // Tells the main process whether to warn before quitting — see
  // electron/main.js's close handler. Also clears the flag on sign-out
  // (userId null), so a signed-out app never warns on a stale clocked-in
  // state it can no longer act on.
  useEffect(() => {
    window.mfDesktop.setClockedIn(Boolean(userId && sessionRow?.clocked_in));
  }, [userId, sessionRow?.clocked_in]);

  // Reads the OS's actual "run at login" registration on mount, rather than
  // assuming — it can be flipped from outside the app (Startup tab, System
  // Settings), and this is a login-independent OS setting, not per-account.
  useEffect(() => {
    window.mfDesktop.getLaunchAtStartup().then(setLaunchAtStartupState).catch(() => {});
  }, []);

  const handleToggleLaunchAtStartup = useCallback(async (enabled: boolean) => {
    const actual = await window.mfDesktop.setLaunchAtStartup(enabled);
    setLaunchAtStartupState(actual);
  }, []);

  const handleLogin = useCallback(
    async (email: string, password: string) => {
      const session = await auth.signIn(email, password);
      setUserId(session.user.id);
      await Promise.all([loadForUser(session.user.id), loadTasks(session.user.id)]);
    },
    [loadForUser, loadTasks]
  );

  const handleLogout = useCallback(async () => {
    await auth.signOut();
    setUserId(null);
    setProfile(null);
    setSessionRow(null);
    setTasks([]);
    setWorkCtx(null);
    setClientPick(null);
    setSelectedTask(null);
    setTeamMembers([]);
    setTeamTimeLogs([]);
    setPreBreakTask(null);
  }, []);

  // The client team picked in "Working for"; null when working for the agency.
  const place = workCtx?.current ?? null;
  const clientPlace = useMemo(
    () => (place?.id ? { id: place.id, name: place.name } : null),
    [place?.id, place?.name]
  );
  // Only the place picked now — same rule as the web's Assigned Tasks.
  const placeTasks = useMemo(() => tasks.filter((t) => inPlace(t.assigned_tasks.organization_id, place)), [tasks, place]);

  useEffect(() => {
    if (!userId || !clientPlace) {
      setClientPick(null);
      return;
    }
    let cancelled = false;
    void fetchClientQuickPick(userId, clientPlace.id).then((p) => {
      if (!cancelled) setClientPick(p);
    });
    return () => {
      cancelled = true;
    };
  }, [userId, clientPlace]);

  useEffect(() => {
    if (!placeNotice) return;
    const t = setTimeout(() => setPlaceNotice(null), 6000);
    return () => clearTimeout(t);
  }, [placeNotice]);

  const handleSwitchPlace = useCallback(
    async (value: string) => {
      if (!userId || !workCtx) return;
      const organizationId = value === "agency" ? null : value;
      if (organizationId === (workCtx.current?.id ?? null)) return;
      setSwitchingPlace(true);
      setPlaceNotice(null);
      try {
        const result = await switchWorkContext(organizationId);
        if (!result.ok) {
          setPlaceNotice(result.error);
          const fresh = await fetchWorkContext();
          if (fresh) setWorkCtx(fresh);
          return;
        }
        setWorkCtx(result.ctx);
        setSelectedTask(null);
        await loadTasks(userId);
      } finally {
        setSwitchingPlace(false);
      }
    },
    [userId, workCtx, loadTasks]
  );

  const handleClockIn = useCallback(async () => {
    if (!userId || !profile || actionPending) return;
    setActionPending(true);
    try {
      const result = await clock.clockIn(userId, profile, orgTimezone);
      if (!result.ok) {
        alert(result.error);
        return;
      }
      if (result.session) setSessionRow(result.session);
    } finally {
      setActionPending(false);
    }
  }, [userId, profile, orgTimezone, actionPending]);

  const performClockOut = useCallback(
    async (wizard?: clock.ClockOutWizardResult) => {
      if (!userId) return;
      setActionPending(true);
      try {
        // Close the running task with its memos first, like web's
        // handleCloseTaskAndClockOut, then clock out with mood/day rating.
        if (wizard && sessionRow?.active_task?.logId) {
          await clock.closeActiveTaskWithMemos(sessionRow.active_task, wizard.clientMemo, wizard.internalMemo);
        }
        const result = await clock.clockOut(userId, orgTimezone, profile, sessionRow, wizard);
        if (result.session) setSessionRow(result.session);
        setPreBreakTask(null);
        setShowClockOutModal(false);
      } catch (err) {
        alert(`Couldn't clock you out: ${err instanceof Error ? err.message : "unknown error"}. You are still clocked in — try again.`);
      } finally {
        setActionPending(false);
      }
    },
    [userId, profile, sessionRow, orgTimezone]
  );

  // Same rule as web: with a task running, Clock Out opens the "Close Active
  // Task" wizard (status + memo + mood/day rating); with nothing running it
  // clocks out straight away.
  // Silent now, same as web (Phase 2, Toni's call, 2026-11-02) — no forced
  // "close this task first" popup. Instead, a narrow Clock Out gate (Phase
  // 3): block only if a task genuinely has an open time_log right now, the
  // one signal that can't go stale the way assigned_task_assignees.status
  // can (web's own gate build caught that status drifting stuck on
  // "in_progress" with nothing actually running behind it — see
  // closeOpenLogs's comment). A plain alert, matching this app's existing
  // error-dialog convention, rather than porting web's own popup component.
  const handleClockOut = useCallback(async () => {
    if (!userId || actionPending) return;
    try {
      const openLogs = await auth.query<{ task_name: string }[]>("time_logs", {
        filters: `user_id=eq.${userId}&end_time=is.null&assigned_task_id=not.is.null&select=task_name`,
      });
      if (openLogs.length > 0) {
        const names = Array.from(new Set(openLogs.map((l) => l.task_name)));
        alert(
          `Finish these before clocking out:\n\n${names.map((n) => `• ${n}`).join("\n")}\n\nStop or Submit each one, then try Clock Out again.`
        );
        return;
      }
    } catch {
      // Best-effort check — if it fails, fall through to clocking out rather
      // than trapping the VA over a network hiccup on the gate itself.
    }
    await performClockOut();
  }, [userId, actionPending, performClockOut]);

  // Break: real close-and-reopen (unpaid Break log, previous task
  // snapshotted for End Break) — it used to only flip a display flag and
  // left the running task's log open and billable. Still no memo wizard.
  const handleStartBreak = useCallback(async () => {
    if (!userId || !profile || actionPending) return;
    setActionPending(true);
    try {
      const result = await clock.startBreak(userId, profile, sessionRow, orgTimezone);
      if (!result.ok) {
        alert(result.error);
        return;
      }
      setPreBreakTask(result.resumeTask ?? null);
      if (result.session) setSessionRow(result.session);
    } catch (err) {
      alert(`Couldn't start your break: ${err instanceof Error ? err.message : "unknown error"}.`);
    } finally {
      setActionPending(false);
    }
  }, [userId, profile, sessionRow, orgTimezone, actionPending]);

  const handleEndBreak = useCallback(async () => {
    if (!userId || !profile || actionPending) return;
    setActionPending(true);
    try {
      const result = await clock.endBreak(userId, profile, preBreakTask, sessionRow, orgTimezone);
      if (!result.ok) {
        alert(result.error);
        return;
      }
      if (result.session) setSessionRow(result.session);
      setPreBreakTask(null);
    } catch (err) {
      alert(`Couldn't end your break: ${err instanceof Error ? err.message : "unknown error"}.`);
    } finally {
      setActionPending(false);
    }
  }, [userId, profile, preBreakTask, sessionRow, orgTimezone, actionPending]);

  // Quick Pick: stop whatever's running and start the picked task in its
  // place — mirrors the dashboard's handleQuickSwitchTask. No on-hold detour
  // (Toni's call, 2026-11-05), no wizard: just a clean switch, same as Start.
  const handleQuickSwitch = useCallback(
    async (mapping: clock.QuickMessageMapping) => {
      if (!userId || !profile || actionPending) return;
      setActionPending(true);
      try {
        const result = await clock.startQuickSwitch(userId, profile, sessionRow, orgTimezone, mapping);
        if (!result.ok) {
          alert(result.error);
          return;
        }
        if (result.session) setSessionRow(result.session);
      } catch (err) {
        alert(`Couldn't start that: ${err instanceof Error ? err.message : "unknown error"}.`);
      } finally {
        setActionPending(false);
      }
    },
    [userId, profile, sessionRow, orgTimezone, actionPending]
  );

  // Log an Activity: starts a free-form task not tied to an assignment —
  // mirrors the dashboard's TaskEntryForm hourly submit path. `closeOld`
  // (from LogActivityPanel's own "Close Current Task" wizard) carries the
  // status/memos for whatever was running; its absence just closes it plain.
  const handleStartAdHoc = useCallback(
    async (input: clock.AdHocTaskInput, closeOld?: clock.CloseOldTaskInput) => {
      if (!userId || !profile || actionPending) return;
      setActionPending(true);
      try {
        const result = await clock.startAdHocTask(userId, profile, sessionRow, orgTimezone, input, closeOld);
        if (!result.ok) {
          alert(result.error);
          return;
        }
        if (result.session) setSessionRow(result.session);
        setSelectedTask(null);
      } catch (err) {
        alert(`Couldn't start that: ${err instanceof Error ? err.message : "unknown error"}.`);
      } finally {
        setActionPending(false);
      }
    },
    [userId, profile, sessionRow, orgTimezone, actionPending]
  );

  const handleStart =useCallback(
    async (task: VAAssignedTask) => {
      if (!userId || !profile || startingId != null) return;
      setStartingId(task.id);
      try {
        const result = await startAssignedTask(task, userId, profile, sessionRow, orgTimezone);
        if (!result.ok) {
          alert(result.error);
          return;
        }
        if (result.session) setSessionRow(result.session);
        setSelectedTask(task);
        await loadTasks(userId);
      } finally {
        setStartingId(null);
      }
    },
    [userId, profile, sessionRow, orgTimezone, startingId, loadTasks]
  );

  // Real Stop — only acts on the task that's actually the session's active
  // one right now, same gating web's Stop button uses (activeAssignedTaskId
  // === detail.id), rather than trusting the list's "in_progress" badge
  // alone — that badge can be stale (Phase 1/4, Toni's call, 2026-11-02; see
  // the Clock Out gate's own comment for why trusting status alone is risky).
  const handleStop = useCallback(
    async (task: VAAssignedTask) => {
      if (!userId || stoppingId != null) return;
      if (sessionRow?.active_task?.assignedTaskId !== task.assigned_tasks.id) {
        alert("That task isn't the one currently running — refresh to see its real status.");
        return;
      }
      setStoppingId(task.id);
      try {
        const result = await clock.stopCurrentTask(userId, sessionRow);
        if (!result.ok) {
          alert(result.error);
          return;
        }
        if (result.session) setSessionRow(result.session);
        await loadTasks(userId);
      } finally {
        setStoppingId(null);
      }
    },
    [userId, sessionRow, stoppingId, loadTasks]
  );

  // Play a specific to-do: mirrors the dashboard's handlePlayTodo. Always
  // closes whatever's open and starts a fresh log tagged with this to-do's
  // label (startAssignedTask's todoLabel param) — even if the same task is
  // already the active one, switching between to-dos still splits the time
  // into separate segments rather than silently merging them. No
  // task-switch wizard (same simplification as plain Start).
  const handlePlayTodo = useCallback(
    async (task: VAAssignedTask, todo: TaskTodo) => {
      if (!userId || !profile || playingTodoId != null) return;
      setPlayingTodoId(todo.id);
      try {
        const result = await startAssignedTask(task, userId, profile, sessionRow, orgTimezone, todoLabel(todo.sort_order));
        if (!result.ok) {
          alert(result.error);
          return;
        }
        if (result.session) setSessionRow(result.session);
        setSelectedTask(task);
        await loadTasks(userId);
      } finally {
        setPlayingTodoId(null);
      }
    },
    [userId, profile, sessionRow, orgTimezone, playingTodoId, loadTasks]
  );

  // Submit: mirrors AssignedTasksWidget's SubmitWorkModal wiring. The server
  // decides the resulting status (submitted, or auto-completed/approved for
  // logged categories / tasks that skip review) — the modal just reports it
  // back. No task-switch wizard here (same simplification as startTask.ts),
  // but if the submitted task is the one actively being clocked, its open log
  // still needs closing — otherwise time keeps ticking against a task
  // that's already turned in, the exact "submit to task" gap that wizard
  // exists to prevent on web.
  const handleSubmitted = useCallback(
    async (task: VAAssignedTask, status: AssignedTaskStatus) => {
      setSubmitTarget(null);
      await setAssignedTaskStatus({
        assignedTaskId: task.assigned_tasks.id,
        status,
        vaId: task.va_id,
      });
      if (userId && sessionRow?.active_task?.assignedTaskId === task.assigned_tasks.id) {
        await clock.closeOpenLogs(userId, new Date().toISOString(), orgTimezone);
        const s = await clock.fetchSession(userId);
        setSessionRow(s);
      }
      if (userId) await loadTasks(userId);
    },
    [userId, sessionRow, orgTimezone, loadTasks]
  );

  // Drag-to-reorder — mirrors AssignedTasksWidget's handleDrop/persistOrder.
  // App owns `tasks`, so the splice + optimistic update happens here; the
  // drag gesture itself (draggedId/dragOverId) is local UI state in
  // TasksPanel.
  const handleReorder = useCallback((source: VAAssignedTask, target: VAAssignedTask) => {
    setTasks((prev) => {
      const fromIndex = prev.findIndex((t) => t.id === source.id);
      const toIndex = prev.findIndex((t) => t.id === target.id);
      if (fromIndex === -1 || toIndex === -1) return prev;

      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);

      const orderedIds = next.filter((t) => t.va_id === userIdRef.current).map((t) => t.id);
      if (orderedIds.length > 0) void reorderAssignedTasks(orderedIds);

      return next;
    });
  }, []);

  // Clicking a DM notification (bell dropdown or the native toast) — switch
  // to Message Board and tell it which conversation to open. `nonce` so
  // clicking the same sender twice in a row still re-triggers the effect
  // that reads this in MessageBoardPanel.
  const handleOpenDm = useCallback((senderId: string) => {
    setRightTab("messages");
    setDmRequest({ senderId, nonce: Date.now() });
  }, []);

  const activeLogId = sessionRow?.active_task?.logId ? Number(sessionRow.active_task.logId) : null;

  const handleCapture = useCallback(async () => {
    if (!userId || !activeLogId || capturing) return;
    setCapturing(true);
    setCaptureStatus(null);
    try {
      const result = await captureAndUploadScreenshot({ userId, logId: activeLogId, screenshotType: "manual" });
      setCaptureStatus(result.ok ? "Captured — sent to Drive." : result.error || "Capture failed.");
    } finally {
      setCapturing(false);
      setTimeout(() => setCaptureStatus(null), 4000);
    }
  }, [userId, activeLogId, capturing]);

  if (checkingAuth) {
    return (
      <div className="flex h-full items-center justify-center bg-cream">
        <p className="text-sm text-stone">Loading…</p>
      </div>
    );
  }

  if (!userId) {
    return <LoginScreen onSubmit={handleLogin} />;
  }

  const clockState: ClockState = !sessionRow?.clocked_in
    ? "idle"
    : isOnBreak(sessionRow.active_task)
      ? "on-break"
      : "clocked-in";

  return (
    <div className="flex h-full flex-col bg-cream">
      {/* Top bar */}
      <div className="flex items-center justify-between border-b border-sand bg-white px-5 py-3 shrink-0">
        <div className="flex items-center gap-3">
          <div>
            <p className="text-sm font-bold text-espresso">
              MinuteFlow <span className="text-[10px] font-normal text-stone">v{pkg.version}</span>
            </p>
            <p className="text-[11px] text-stone">{profile?.full_name || "—"}</p>
          </div>
          {/* Today's date and the time in the org's timezone, same as the website. */}
          <div className="border-l border-sand pl-3">
            <HeaderClock timezone={orgTimezone} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <label
            className="flex items-center gap-1 text-[10px] text-stone cursor-pointer select-none"
            title="Automatically open MinuteFlow when you log in to this computer"
          >
            <input
              type="checkbox"
              className="accent-sage"
              checked={launchAtStartup}
              onChange={(e) => void handleToggleLaunchAtStartup(e.target.checked)}
            />
            Launch at startup
          </label>
          {/* "Working for" — only for someone with more than one place. Same
              control as the web's WorkContextSwitcher in TopNav. */}
          {workCtx?.canSwitch && workCtx.current && (
            <div className="flex items-center gap-1.5">
              <span className="whitespace-nowrap text-[10px] font-semibold uppercase tracking-wide text-walnut">
                Working for
              </span>
              <select
                value={workCtx.current.id ?? "agency"}
                disabled={switchingPlace || actionPending}
                onChange={(e) => void handleSwitchPlace(e.target.value)}
                title="You work in one place at a time. Tasks, time and screenshots go to the one picked here."
                className="max-w-[160px] rounded-lg border border-sand px-2 py-1 text-[11px] font-semibold text-espresso outline-none bg-white disabled:opacity-50"
              >
                {workCtx.options.map((o) => (
                  <option key={o.id ?? "agency"} value={o.id ?? "agency"}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <NotificationBell userId={userId} onOpenDm={handleOpenDm} />
          <button
            onClick={handleCapture}
            disabled={!activeLogId || capturing}
            title={activeLogId ? "Capture your entire screen and send it to Drive" : "Clock in to capture"}
            className="flex items-center gap-1.5 text-[11px] font-semibold py-1.5 px-3 rounded-lg bg-sage text-white hover:bg-sage/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <path d="M8 21h8" />
              <path d="M12 17v4" />
            </svg>
            {capturing ? "Capturing…" : "Capture Now"}
          </button>
          <button
            onClick={handleLogout}
            className="px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors cursor-pointer"
          >
            Sign Out
          </button>
        </div>
      </div>

      {syncError && (
        <div className="px-5 py-1.5 text-[11px] text-terracotta bg-terracotta-soft shrink-0">
          Can&apos;t reach MinuteFlow right now ({syncError}). What you see may be out of date — retrying automatically.
        </div>
      )}

      {placeNotice && (
        <div className="px-5 py-1.5 text-[11px] text-terracotta bg-terracotta-soft shrink-0">{placeNotice}</div>
      )}

      {captureStatus && (
        <div className="px-5 pt-2 text-[11px] text-walnut shrink-0">{captureStatus}</div>
      )}

      {/* Body — matches the wireframe: left column timer+tasks, right column to-do+description.
          Left column scales with the window instead of a fixed 450px: ~45%
          of the available width, floored at 360px (the main.js minWidth of
          810px floors out there too) and capped at 500px so a maximized
          window doesn't stretch the clock/task list wider than they need —
          the freed-up width goes to the right panel instead. */}
      <div className="flex flex-1 min-h-0 gap-4 p-4">
        <div className="flex w-[45%] min-w-[360px] max-w-[500px] shrink-0 flex-col gap-4 min-h-0">
          <div className="flex gap-4">
            <div className="flex-1 min-w-0">
              <ClockPanel
                state={clockState}
                clockInTime={sessionRow?.clock_in_time ?? null}
                awaySince={sessionRow?.active_task?.start_time ?? null}
                actionPending={actionPending}
                onClockIn={handleClockIn}
                onClockOut={handleClockOut}
                onStartBreak={handleStartBreak}
                onEndBreak={handleEndBreak}
              />
            </div>
            {/* Quick Pick — only once clocked in, same gate as web's dashboard */}
            {clockState !== "idle" && (
              <div className="flex-1 min-w-0">
                <QuickPickPanel
                  onQuickSwitch={handleQuickSwitch}
                  disabled={actionPending}
                  clientPlace={clientPlace}
                  clientPick={clientPick}
                />
              </div>
            )}
          </div>
          {/* What's actually running right now — an assigned task, a Log an
              Activity entry, or a Quick Pick message. Full width under both
              cards above (Toni's call), not squeezed into ClockPanel alone.
              Lifted from web's ActiveTaskBar.tsx (task name + "project ·
              account · client" details), minus its Screenshot/Notes buttons,
              which don't exist here. */}
          {clockState === "clocked-in" && sessionRow?.active_task?.task_name && (
            <div className="bg-cream border border-sand border-l-[3px] border-l-sage rounded-lg py-2 px-3">
              <span className="inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wide text-sage mb-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-amber animate-pulse" />
                Active
              </span>
              <div className="text-[13px] font-semibold text-espresso leading-tight truncate">
                {sessionRow.active_task.task_name}
              </div>
              {(() => {
                const details = [
                  sessionRow.active_task.project,
                  sessionRow.active_task.account,
                  sessionRow.active_task.client_name,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return details ? <div className="text-[11px] text-bark truncate">{details}</div> : null;
              })()}
            </div>
          )}
          <TaskWidgetsTabs
            tasks={viewAsVaId ? viewedTasks : placeTasks}
            loading={viewAsVaId ? viewedTasksLoading : tasksLoading}
            selectedId={selectedTask?.id ?? null}
            onSelect={setSelectedTask}
            startingId={startingId}
            onStart={handleStart}
            userId={userId}
            stoppingId={stoppingId}
            onStop={handleStop}
            activeAssignedTaskId={sessionRow?.active_task?.assignedTaskId ?? null}
            onSubmit={setSubmitTarget}
            onReorder={handleReorder}
            hasActiveTask={Boolean(sessionRow?.active_task?.logId && !isOnBreak(sessionRow.active_task))}
            actionPending={actionPending}
            onStartAdHoc={handleStartAdHoc}
            clientPlace={clientPlace}
            isAdmin={Boolean(profile?.role && profile.role !== "va")}
            teamMembers={teamMembers}
            viewAsVaId={viewAsVaId}
            onViewAsVaChange={setViewAsVaId}
          />
        </div>

        <div className="flex flex-1 min-h-0 flex-col gap-2">
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => setRightTab("todo")}
              className={`rounded-md px-3 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                rightTab === "todo"
                  ? "bg-terracotta-soft text-terracotta"
                  : "text-bark hover:bg-parchment hover:text-espresso"
              }`}
            >
              To-Do
            </button>
            <button
              onClick={() => setRightTab("messages")}
              className={`rounded-md px-3 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                rightTab === "messages"
                  ? "bg-terracotta-soft text-terracotta"
                  : "text-bark hover:bg-parchment hover:text-espresso"
              }`}
            >
              Message Board
            </button>
            {profile?.role && profile.role !== "va" && (
              <button
                onClick={() => setRightTab("team")}
                className={`rounded-md px-3 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                  rightTab === "team"
                    ? "bg-terracotta-soft text-terracotta"
                    : "text-bark hover:bg-parchment hover:text-espresso"
                }`}
              >
                Team
              </button>
            )}
          </div>
          {rightTab === "todo" ? (
            <TodoPanel
              task={selectedTask}
              onTodosChanged={() => {
                if (userId) loadTasks(userId);
              }}
              userId={userId}
              activeAssignedTaskId={sessionRow?.active_task?.assignedTaskId ?? null}
              activeTodoLabel={sessionRow?.active_task?.todoLabel ?? null}
              playingTodoId={playingTodoId}
              onPlayTodo={handlePlayTodo}
            />
          ) : rightTab === "messages" ? (
            <MessageBoardPanel userId={userId} openDmRequest={dmRequest} />
          ) : (
            <TeamPanel members={teamMembers} timeLogs={teamTimeLogs} loading={teamLoading} />
          )}
        </div>
      </div>

      {showClockOutModal && sessionRow?.active_task && (
        <ClockOutModal
          taskName={sessionRow.active_task.task_name}
          initialClientMemo={sessionRow.active_task.client_memo || ""}
          initialInternalMemo={sessionRow.active_task.internal_memo || ""}
          submitting={actionPending}
          onCancel={() => setShowClockOutModal(false)}
          onSubmit={(wizard) => void performClockOut(wizard)}
        />
      )}

      {submitTarget && (
        <SubmitWorkModal
          taskId={submitTarget.assigned_tasks.id}
          taskName={submitTarget.assigned_tasks.task_name}
          instructions={submitTarget.assigned_tasks.instructions}
          reviewRequired={submitTarget.assigned_tasks.review_required}
          onClose={() => setSubmitTarget(null)}
          onSubmitted={(status) => void handleSubmitted(submitTarget, status)}
        />
      )}
    </div>
  );
}
