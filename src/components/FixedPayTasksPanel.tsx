"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import type { FixedPayTaskWithClaimer } from "@/types/database";
import { normalizePosition } from "@/types/database";
import TaskDetailsView from "@/components/TaskDetailsView";
import ColumnHeader from "@/components/table/ColumnHeader";
import ColumnVisibilityPicker from "@/components/table/ColumnVisibilityPicker";
import ToolbarFilterDropdown from "@/components/table/ToolbarFilterDropdown";
import TableRowDetailPanel from "@/components/table/TableRowDetailPanel";
import TaskEditor, { type TeamMemberOption } from "@/components/TaskEditor";
import { useColumnPrefs, type ColumnDef } from "@/components/table/useColumnPrefs";
import { useFilterPrefs } from "@/components/table/useFilterPrefs";
import { formatPayMoney, taskPayCurrency } from "@/lib/payroll";
import { setAssignedTaskStatus } from "@/lib/assignedTaskStatus";
import RevisionBadge from "@/components/RevisionBadge";
import { loadPayRate } from "@/lib/profilePayRate";

const VIEW_FILTER_PILLS: Array<{ value: "all" | "submitted" | "active" | "inactive" | "archived" | "trash"; label: string }> = [
  { value: "active", label: "Active" },
  { value: "submitted", label: "Submitted" },
  { value: "inactive", label: "Inactive" },
  { value: "archived", label: "Archived" },
  { value: "trash", label: "Trash" },
  { value: "all", label: "All" },
];

const STATUS_OPTIONS: Array<FixedPayTaskWithClaimer["status"]> = ["open", "pending", "on_queue", "in_progress", "submitted", "revision_needed", "completed", "cancelled"];
// Statuses the VA themselves may pick from the task panel — mirrors
// VA_EDITABLE_STATUSES on the server, which is the actual enforcement point.
const VA_STATUS_OPTIONS: Array<FixedPayTaskWithClaimer["status"]> = ["open", "pending", "on_queue", "in_progress", "submitted"];
// "reviewing"/"approved" are display-only here — they arrive from the
// assigned_tasks mirror status sync (see GET /api/fixed-pay-tasks), never
// from a direct edit, so they're in the label/class maps but deliberately
// left out of STATUS_OPTIONS/VA_STATUS_OPTIONS above.
//
// "paid" is also left out of STATUS_OPTIONS (kept in the label/class maps
// for any old row that still carries it) — payment is tracked on paid_at
// now, via the Mark Paid button, so it never overwrites this task's real
// review status. See handleTogglePaid.
const STATUS_LABELS: Record<FixedPayTaskWithClaimer["status"], string> = {
  open: "Open",
  pending: "Pending",
  on_queue: "Queue",
  in_progress: "In Progress",
  submitted: "Submit for Review",
  reviewing: "Reviewing",
  revision_needed: "Revision Needed",
  approved: "Approved",
  completed: "Completed",
  cancelled: "Cancelled",
  paid: "Paid",
};
const STATUS_CLASSES: Record<FixedPayTaskWithClaimer["status"], string> = {
  open: "bg-slate-blue-soft text-slate-blue",
  pending: "bg-parchment text-walnut",
  on_queue: "bg-stone/10 text-stone",
  in_progress: "bg-amber-100 text-amber-700",
  submitted: "bg-sky-50 text-sky-600",
  reviewing: "bg-violet-50 text-violet-600",
  revision_needed: "bg-amber-soft text-amber",
  approved: "bg-emerald-50 text-emerald-600",
  completed: "bg-sage-soft text-sage",
  cancelled: "bg-red-100 text-red-500",
  paid: "bg-plum-soft text-plum",
};

// Shown above the edit form when the server would refuse the save — the form
// used to open fully editable and only fail after Save Changes was clicked.
const REWORK_EDIT_HINT = "This task was sent back for revision, so it's locked for editing. Click Rework on your dashboard's Assigned Tasks to reopen it, then make your changes.";
const REVIEWED_EDIT_HINT = "This task has already been reviewed and can no longer be edited.";

type PanelMode = "create" | "edit" | "view" | null;
type ActiveFilter = "all" | "submitted" | "active" | "inactive" | "archived" | "trash";
type CreateMode = "hourly" | "fixed_pay";

type StoredFixedPayFilters = {
  activeFilter?: ActiveFilter;
  filterTaskNames?: string[];
  filterAccounts?: string[];
  filterCategories?: string[];
  filterStatuses?: FixedPayTaskWithClaimer["status"][];
  filterRates?: number[];
  filterStartDates?: string[];
  filterDueDates?: string[];
  filterClaimStates?: string[];
  filterPaidStates?: string[];
  filterCreatedFrom?: string;
  filterCreatedTo?: string;
  filterCreators?: string[];
  filterAssignedBy?: string[];
  filterVas?: string[];
  filterProjects?: string[];
};

/** A task's rate in its owner's currency (see taskPayCurrency); no currency = a bare number. */
function formatRate(rate: number | string | null | undefined, currency?: string | null) {
  const parsed = typeof rate === "number" ? rate : Number(rate ?? NaN);
  if (Number.isNaN(parsed)) return "—";
  return currency === undefined ? parsed.toFixed(2) : formatPayMoney(parsed, currency);
}

function formatTimestamp(value: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// start_date/due_date are plain dates (YYYY-MM-DD) — parse as UTC-noon so the
// displayed day never shifts backward in timezones behind UTC.
function formatDateOnly(value: string | null) {
  if (!value) return "—";
  const date = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const TABLE_COLUMNS: ColumnDef[] = [
  { key: "task_name", label: "Task Name", defaultWidth: 200 },
  { key: "account", label: "Account", defaultWidth: 140 },
  { key: "detail", label: "Client Detail", defaultWidth: 180 },
  { key: "category", label: "Category", defaultWidth: 140 },
  { key: "status", label: "Status", defaultWidth: 140 },
  { key: "rate", label: "Rate", defaultWidth: 90 },
  { key: "start_date", label: "Start Date", defaultWidth: 110 },
  { key: "due_date", label: "Due Date", defaultWidth: 110 },
  { key: "assigned_by", label: "Assigned By", defaultWidth: 130 },
  { key: "va", label: "VA", defaultWidth: 140 },
  { key: "claimed", label: "Claimed", defaultWidth: 130 },
  { key: "created", label: "Created", defaultWidth: 150 },
  { key: "active", label: "Active", defaultWidth: 90 },
  { key: "paid", label: "Paid", defaultWidth: 90 },
];

type FixedPayTasksPanelProps = {
  // Bumped by the parent (e.g. after a claim in AvailableTasksWidget) to refetch.
  refreshKey?: number;
};

export default function FixedPayTasksPanel({ refreshKey = 0 }: FixedPayTasksPanelProps) {
  const supabase = useMemo(() => createClient(), []);

  const [profileLoading, setProfileLoading] = useState(true);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [currentRole, setCurrentRole] = useState<string | null>(null);
  const [currentPosition, setCurrentPosition] = useState<string | null>(null);
  const [currentPayRateType, setCurrentPayRateType] = useState<string | null>(null);
  const [canSeeAvailableTasks, setCanSeeAvailableTasks] = useState(false);
  const [currentPayRate, setCurrentPayRate] = useState<number | null>(null);
  const [teamMembers, setTeamMembers] = useState<TeamMemberOption[]>([]);

  const [tasks, setTasks] = useState<FixedPayTaskWithClaimer[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("active");
  const [filterTaskNames, setFilterTaskNames] = useState<string[]>([]);
  const [filterAccounts, setFilterAccounts] = useState<string[]>([]);
  const [filterCategories, setFilterCategories] = useState<string[]>([]);
  const [filterStatuses, setFilterStatuses] = useState<FixedPayTaskWithClaimer["status"][]>([]);
  const [filterRates, setFilterRates] = useState<number[]>([]);
  const [filterStartDates, setFilterStartDates] = useState<string[]>([]);
  const [filterDueDates, setFilterDueDates] = useState<string[]>([]);
  const [filterClaimStates, setFilterClaimStates] = useState<string[]>([]);
  const [filterPaidStates, setFilterPaidStates] = useState<string[]>([]);
  const [filterCreatedFrom, setFilterCreatedFrom] = useState("");
  const [filterCreatedTo, setFilterCreatedTo] = useState("");
  const [filterCreators, setFilterCreators] = useState<string[]>([]);
  const [filterAssignedBy, setFilterAssignedBy] = useState<string[]>([]);
  const [filterVas, setFilterVas] = useState<string[]>([]);
  const [filterProjects, setFilterProjects] = useState<string[]>([]);
  const [panelMode, setPanelMode] = useState<PanelMode>(null);
  const [selectedTask, setSelectedTask] = useState<FixedPayTaskWithClaimer | null>(null);
  const [selectedTaskIds, setSelectedTaskIds] = useState<number[]>([]);
  const [createMode, setCreateMode] = useState<CreateMode>("fixed_pay");
  const [statusSaving, setStatusSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  const [tablePage, setTablePage] = useState(0);

  const headerSelectAllRef = useRef<HTMLInputElement | null>(null);

  const { widths: columnWidths, hidden: hiddenColumns, setColumnWidth, toggleColumnVisible } = useColumnPrefs(
    "fixed-pay-tasks-va",
    currentUserId,
    TABLE_COLUMNS
  );

  // Remember the filter selections across visits — same pattern as Timelog's
  // useFilterPrefs (localStorage instant, /api/table-prefs durable).
  const { ready: filterPrefsReady, stored: storedFilters, persist: persistFilters } = useFilterPrefs<StoredFixedPayFilters>(
    "fixed-pay-tasks-va",
    currentUserId
  );
  const filterPrefsAppliedRef = useRef(false);

  useEffect(() => {
    if (!filterPrefsReady || filterPrefsAppliedRef.current) return;
    filterPrefsAppliedRef.current = true;
    if (storedFilters) {
      if (storedFilters.activeFilter !== undefined) setActiveFilter(storedFilters.activeFilter);
      if (storedFilters.filterTaskNames !== undefined) setFilterTaskNames(storedFilters.filterTaskNames);
      if (storedFilters.filterAccounts !== undefined) setFilterAccounts(storedFilters.filterAccounts);
      if (storedFilters.filterCategories !== undefined) setFilterCategories(storedFilters.filterCategories);
      if (storedFilters.filterStatuses !== undefined) setFilterStatuses(storedFilters.filterStatuses);
      if (storedFilters.filterRates !== undefined) setFilterRates(storedFilters.filterRates);
      if (storedFilters.filterStartDates !== undefined) setFilterStartDates(storedFilters.filterStartDates);
      if (storedFilters.filterDueDates !== undefined) setFilterDueDates(storedFilters.filterDueDates);
      if (storedFilters.filterClaimStates !== undefined) setFilterClaimStates(storedFilters.filterClaimStates);
      if (storedFilters.filterPaidStates !== undefined) setFilterPaidStates(storedFilters.filterPaidStates);
      if (storedFilters.filterCreatedFrom !== undefined) setFilterCreatedFrom(storedFilters.filterCreatedFrom);
      if (storedFilters.filterCreatedTo !== undefined) setFilterCreatedTo(storedFilters.filterCreatedTo);
      if (storedFilters.filterCreators !== undefined) setFilterCreators(storedFilters.filterCreators);
      if (storedFilters.filterAssignedBy !== undefined) setFilterAssignedBy(storedFilters.filterAssignedBy);
      if (storedFilters.filterVas !== undefined) setFilterVas(storedFilters.filterVas);
      if (storedFilters.filterProjects !== undefined) setFilterProjects(storedFilters.filterProjects);
    }
  }, [filterPrefsReady, storedFilters]);

  useEffect(() => {
    if (!filterPrefsReady || !filterPrefsAppliedRef.current) return;
    persistFilters({
      activeFilter, filterTaskNames, filterAccounts, filterCategories, filterStatuses, filterRates,
      filterStartDates, filterDueDates, filterClaimStates, filterPaidStates, filterCreatedFrom, filterCreatedTo, filterCreators, filterAssignedBy, filterVas, filterProjects,
    });
  }, [
    filterPrefsReady, activeFilter, filterTaskNames, filterAccounts, filterCategories, filterStatuses, filterRates,
    filterStartDates, filterDueDates, filterClaimStates, filterPaidStates, filterCreatedFrom, filterCreatedTo, filterCreators, filterAssignedBy, filterVas, filterProjects, persistFilters,
  ]);

  // Same eligibility as the fixed-pay-tasks POST route: Output Based VAs, or hourly VAs
  // with the hybrid "Avail. Tasks" toggle on. Hybrid VAs additionally get the
  // hourly/fixed-pay create toggle.
  const isPerTaskVa = normalizePosition(currentPosition) === "Output Based" || currentPayRateType === "per_task";
  const isEligibleVa = currentRole === "va" && (isPerTaskVa || canSeeAvailableTasks);
  const isAdminOrManager = hasBroadAdminAccess({ role: currentRole });
  const canViewPage = isEligibleVa || isAdminOrManager;
  // Hybrid = labeled as an hourly VA (Part Time or Full Time position) with
  // the "Available Tasks" toggle on in Team management. Keyed on position,
  // not pay_rate_type, so it can't be thrown off by rate-field edge cases.
  const isHybrid =
    ["Part Time", "Full Time"].includes(normalizePosition(currentPosition) ?? "") && canSeeAvailableTasks;


  const fetchCurrentUser = useCallback(async () => {
    try {
      const { data } = await supabase.auth.getUser();
      if (!data.user) return;

      setCurrentUserId(data.user.id);

      const { data: profile } = await supabase
        .from("profiles")
        .select("role, position, pay_rate_type, can_see_available_tasks")
        .eq("id", data.user.id)
        .single();

      setCurrentRole(profile?.role ?? null);
      setCurrentPosition(profile?.position ?? null);
      setCurrentPayRateType(profile?.pay_rate_type ?? null);
      setCanSeeAvailableTasks(Boolean(profile?.can_see_available_tasks));
      // Own pay amount, from the private pay table.
      setCurrentPayRate(await loadPayRate(supabase, data.user.id));
    } catch {
      // leave the page in its access-denied state if the profile lookup fails
    } finally {
      setProfileLoading(false);
    }
  }, [supabase]);

  // Populates the "Assigned By" dropdown in TaskEditor. Without this the
  // panel passed teamMembers={[]}, so the select rendered with no <option>s
  // at all — the field just showed blank, even though assignedBy held a
  // real value (see TaskEditor's assignByOptions = teamMembers).
  const fetchTeamMembers = useCallback(async () => {
    try {
      const res = await fetch("/api/team-members", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { members?: TeamMemberOption[] };
      setTeamMembers(data.members ?? []);
    } catch {
      // leave it empty — the dropdown just stays blank, same as before
    }
  }, []);

  useEffect(() => {
    void fetchTeamMembers();
  }, [fetchTeamMembers]);

  const fetchTasks = useCallback(async () => {
    if (!currentUserId) return;
    setLoading(true);
    try {
      const res = await fetch("/api/fixed-pay-tasks", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { tasks?: FixedPayTaskWithClaimer[] } | FixedPayTaskWithClaimer[];
      const rows = Array.isArray(json) ? json : json.tasks ?? [];
      // The API already scopes VA responses to unclaimed + their own; admins/
      // managers get every task and should see all of them here too — only
      // narrow to "mine" for VAs.
      setTasks(
        isAdminOrManager
          ? rows
          : rows.filter((task) => task.claimed_by_me || task.claimed_by === currentUserId || task.created_by === currentUserId)
      );
    } catch {
      setTasks([]);
      setMessage({ type: "err", text: "Unable to load fixed pay tasks." });
    } finally {
      setLoading(false);
    }
  }, [currentUserId, isAdminOrManager]);

  useEffect(() => {
    void fetchCurrentUser();
  }, [fetchCurrentUser]);

  useEffect(() => {
    void fetchTasks();
  }, [fetchTasks, refreshKey]);

  const taskNameFilterOptions = useMemo(
    () => Array.from(new Set(tasks.map((task) => task.task_name).filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const accountFilterOptions = useMemo(
    () => Array.from(new Set(tasks.map((task) => task.account ?? "").filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const categoryFilterOptions = useMemo(
    () => Array.from(new Set(tasks.map((task) => task.category ?? "").filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const creatorFilterOptions = useMemo(
    () =>
      Array.from(
        new Set(tasks.map((task) => task.created_by_profile?.full_name || task.created_by_profile?.username || "").filter(Boolean))
      ).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const assignedByFilterOptions = useMemo(
    () =>
      Array.from(
        new Set(tasks.map((task) => task.assigned_by_profile?.full_name || task.assigned_by_profile?.username || "").filter(Boolean))
      ).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const vaFilterOptions = useMemo(
    () =>
      Array.from(
        new Set(tasks.map((task) => task.claimed_by_profile?.full_name || task.claimed_by_profile?.username || "").filter(Boolean))
      ).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );
  const projectFilterOptions = useMemo(
    () => Array.from(new Set(tasks.map((task) => task.projects?.name ?? "").filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [tasks]
  );

  const filterBaseTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (activeFilter !== "trash" && task.deleted_at) return false;
      if (activeFilter === "submitted" && task.status !== "submitted") return false;
      if (activeFilter === "active" && (!task.is_active || task.archived_at || task.deleted_at)) return false;
      if (activeFilter === "inactive" && (task.is_active || task.archived_at || task.deleted_at)) return false;
      if (activeFilter === "archived" && (!task.archived_at || task.deleted_at)) return false;
      if (activeFilter === "trash" && !task.deleted_at) return false;
      if (filterTaskNames.length > 0 && !filterTaskNames.includes(task.task_name ?? "")) return false;
      if (filterAccounts.length > 0 && !filterAccounts.includes(task.account ?? "")) return false;
      if (filterCategories.length > 0 && !filterCategories.includes(task.category ?? "")) return false;
      if (filterStatuses.length > 0 && !filterStatuses.includes(task.status)) return false;
      return true;
    });
  }, [activeFilter, filterAccounts, filterCategories, filterStatuses, filterTaskNames, tasks]);

  const rateFilterOptions = useMemo(
    () =>
      Array.from(new Set(filterBaseTasks.map((task) => Number(task.rate)).filter((rate) => Number.isFinite(rate)))).sort((a, b) => a - b),
    [filterBaseTasks]
  );

  const startDateFilterOptions = useMemo(
    () => Array.from(new Set(filterBaseTasks.map((task) => task.start_date).filter((v): v is string => Boolean(v)))).sort(),
    [filterBaseTasks]
  );
  const dueDateFilterOptions = useMemo(
    () => Array.from(new Set(filterBaseTasks.map((task) => task.due_date).filter((v): v is string => Boolean(v)))).sort(),
    [filterBaseTasks]
  );

  const filteredTasks = useMemo(() => {
    return filterBaseTasks.filter((task) => {
      if (filterRates.length > 0 && !filterRates.includes(Number(task.rate))) return false;
      if (filterStartDates.length > 0 && !filterStartDates.includes(task.start_date ?? "")) return false;
      if (filterDueDates.length > 0 && !filterDueDates.includes(task.due_date ?? "")) return false;
      if (filterClaimStates.length > 0) {
        const mine = task.claimed_by_me || task.claimed_by === currentUserId;
        const state = !task.claimed_by ? "unclaimed" : mine ? "mine" : "others";
        if (!filterClaimStates.includes(state)) return false;
      }
      if (filterPaidStates.length > 0 && !filterPaidStates.includes(task.paid_at ? "paid" : "unpaid")) return false;
      if (filterCreatedFrom || filterCreatedTo) {
        // Compare on the local calendar day, the same day the row displays.
        const created = task.created_at ? new Date(task.created_at) : null;
        if (!created) return false;
        const day = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, "0")}-${String(created.getDate()).padStart(2, "0")}`;
        if (filterCreatedFrom && day < filterCreatedFrom) return false;
        if (filterCreatedTo && day > filterCreatedTo) return false;
      }
      if (filterCreators.length > 0) {
        const creator = task.created_by_profile?.full_name || task.created_by_profile?.username || "";
        if (!filterCreators.includes(creator)) return false;
      }
      if (filterAssignedBy.length > 0) {
        const assignedByName = task.assigned_by_profile?.full_name || task.assigned_by_profile?.username || "";
        if (!filterAssignedBy.includes(assignedByName)) return false;
      }
      if (filterVas.length > 0) {
        const vaName = task.claimed_by_profile?.full_name || task.claimed_by_profile?.username || "";
        if (!filterVas.includes(vaName)) return false;
      }
      if (filterProjects.length > 0 && !filterProjects.includes(task.projects?.name ?? "")) return false;
      return true;
    });
  }, [filterBaseTasks, filterRates, filterStartDates, filterDueDates, filterClaimStates, filterPaidStates, filterCreatedFrom, filterCreatedTo, filterCreators, filterAssignedBy, filterVas, filterProjects, currentUserId]);

  // 10 per page, same pattern as VAProjectsTab's subtask list — the table's
  // own scrollbar (see the wrapping div below) handles a page's worth just
  // fine; this keeps a filter change or a big pool from rendering hundreds
  // of rows at once.
  const TASKS_PER_PAGE = 10;
  const totalPages = Math.max(1, Math.ceil(filteredTasks.length / TASKS_PER_PAGE));
  const currentTablePage = Math.min(tablePage, totalPages - 1);
  const pagedTasks = filteredTasks.slice(
    currentTablePage * TASKS_PER_PAGE,
    currentTablePage * TASKS_PER_PAGE + TASKS_PER_PAGE
  );

  // Back to page 1 whenever the filtered set changes — otherwise applying a
  // filter could strand the view on a now out-of-range page showing nothing.
  useEffect(() => {
    setTablePage(0);
  }, [filteredTasks]);

  const selectedTaskIdSet = useMemo(() => new Set(selectedTaskIds), [selectedTaskIds]);
  // "Visible" means this page, not every filtered task across every page —
  // otherwise checking the header box would silently select rows the VA
  // can't even see right now.
  const allVisibleSelected = pagedTasks.length > 0 && pagedTasks.every((task) => selectedTaskIdSet.has(task.id));
  const someVisibleSelected = pagedTasks.some((task) => selectedTaskIdSet.has(task.id)) && !allVisibleSelected;

  useEffect(() => {
    if (headerSelectAllRef.current) {
      headerSelectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const openCreatePanel = useCallback(() => {
    setPanelMode("create");
    setSelectedTask(null);
    // Non-hybrid fixed-pay VAs skip the toggle and land straight on the fixed-pay form.
    setCreateMode("fixed_pay");
    setMessage(null);
  }, []);

  const openViewPanel = useCallback((task: FixedPayTaskWithClaimer) => {
    setPanelMode("view");
    setSelectedTask(task);
    setMessage(null);
  }, []);

  const openEditPanel = useCallback((task: FixedPayTaskWithClaimer) => {
    setPanelMode("edit");
    setSelectedTask(task);
    setMessage(null);
  }, []);

  const closePanel = useCallback(() => {
    setPanelMode(null);
    setSelectedTask(null);
  }, []);

  const toggleTaskSelection = useCallback((taskId: number) => {
    setSelectedTaskIds((current) =>
      current.includes(taskId) ? current.filter((id) => id !== taskId) : [...current, taskId]
    );
  }, []);

  const toggleVisibleSelection = useCallback(() => {
    setSelectedTaskIds((current) => {
      const visibleIds = pagedTasks.map((task) => task.id);
      if (visibleIds.length === 0) return current;
      const visibleSet = new Set(visibleIds);
      const hasAllVisible = visibleIds.every((id) => current.includes(id));
      if (hasAllVisible) {
        return current.filter((id) => !visibleSet.has(id));
      }
      return Array.from(new Set([...current, ...visibleIds]));
    });
  }, [pagedTasks]);

  const handleStatusChange = useCallback(
    async (taskId: number, status: FixedPayTaskWithClaimer["status"]) => {
      setStatusSaving(true);
      setMessage(null);
      try {
        const res = await fetch(`/api/fixed-pay-tasks/${taskId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status }),
        });
        if (!res.ok) {
          let errorText = `HTTP ${res.status}`;
          try {
            const data = (await res.json()) as { error?: string };
            if (data.error) errorText = data.error;
          } catch {
            // ignore parse failures
          }
          throw new Error(errorText);
        }
        const { task } = (await res.json()) as { task: FixedPayTaskWithClaimer };
        setTasks((current) => current.map((t) => (t.id === taskId ? { ...t, ...task } : t)));
        setSelectedTask((current) => (current && current.id === taskId ? { ...current, ...task } : current));
      } catch (error) {
        setMessage({ type: "err", text: error instanceof Error ? error.message : "Unable to update status." });
      } finally {
        setStatusSaving(false);
      }
    },
    []
  );

  /**
   * Moves a task the VA owns back to On Queue after a revision — the
   * self-service replacement for the dashboard's old Rework button (removed
   * 2026-10-07, Toni's call). Deliberately NOT handleStatusChange: that PATCHes
   * fixed_pay_tasks and only mirrors assigned_tasks.status, never the
   * assigned_task_assignees row GET /api/fixed-pay-tasks actually reads back —
   * a VA using it to leave Revision Needed would look like it saved and then
   * silently reverted to Revision Needed on the next load. setAssignedTaskStatus
   * is the one path that writes the assignee row too (same one the dashboard's
   * Rework button used), so it's the only safe way to make this transition.
   */
  const handleRequeue = useCallback(
    async (task: FixedPayTaskWithClaimer) => {
      if (task.assigned_task_id == null || !currentUserId) return;
      setStatusSaving(true);
      setMessage(null);
      try {
        const ok = await setAssignedTaskStatus({
          assignedTaskId: task.assigned_task_id,
          status: "on_queue",
          vaId: currentUserId,
        });
        if (!ok) throw new Error("Unable to move this task back to the queue.");
        setTasks((current) => current.map((t) => (t.id === task.id ? { ...t, status: "on_queue" } : t)));
        setSelectedTask((current) => (current && current.id === task.id ? { ...current, status: "on_queue" } : current));
      } catch (error) {
        setMessage({ type: "err", text: error instanceof Error ? error.message : "Unable to update status." });
      } finally {
        setStatusSaving(false);
      }
    },
    [currentUserId]
  );

  // Marking paid is its own action, not a status value — it never touches
  // `status`, so a task paid while still under review keeps showing exactly
  // where it actually stands.
  const handleTogglePaid = useCallback(async (task: FixedPayTaskWithClaimer) => {
    const nextPaid = !task.paid_at;
    setStatusSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/fixed-pay-tasks/${task.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paid: nextPaid }),
      });
      if (!res.ok) {
        let errorText = `HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data.error) errorText = data.error;
        } catch {
          // ignore parse failures
        }
        throw new Error(errorText);
      }
      const { task: updated } = (await res.json()) as { task: FixedPayTaskWithClaimer };
      setTasks((current) => current.map((t) => (t.id === task.id ? { ...t, ...updated } : t)));
      setSelectedTask((current) => (current && current.id === task.id ? { ...current, ...updated } : current));
    } catch (error) {
      setMessage({ type: "err", text: error instanceof Error ? error.message : "Unable to update payment." });
    } finally {
      setStatusSaving(false);
    }
  }, []);

  const handleDelete = useCallback(
    async (taskId: number) => {
      if (!confirm("Delete this task? This can't be undone.")) return;
      setDeleting(true);
      setMessage(null);
      try {
        const res = await fetch(`/api/fixed-pay-tasks/${taskId}`, { method: "DELETE" });
        if (!res.ok) {
          let errorText = `HTTP ${res.status}`;
          try {
            const data = (await res.json()) as { error?: string };
            if (data.error) errorText = data.error;
          } catch {
            // ignore parse failures
          }
          throw new Error(errorText);
        }
        setTasks((current) => current.filter((t) => t.id !== taskId));
        setPanelMode(null);
        setSelectedTask(null);
      } catch (error) {
        setMessage({ type: "err", text: error instanceof Error ? error.message : "Unable to delete task." });
      } finally {
        setDeleting(false);
      }
    },
    []
  );

  // Unclaimed tasks (admin-created, sitting in the open pool, or handed back
  // via handleRevokeClaim) show up here for every eligible VA, but nothing in
  // this panel could ever claim one — canEditSelectedTask stays false and the
  // Edit button never renders, so a VA whose only path to a task is the open
  // pool had no way to actually start it. Reuses the same claim endpoint the
  // Dashboard's Available Tasks widget already calls.
  const handleGrab = useCallback(
    async (taskId: number) => {
      setGrabbing(true);
      setMessage(null);
      try {
        const res = await fetch(`/api/fixed-pay-tasks/${taskId}/grab`, { method: "POST" });
        if (!res.ok) {
          let errorText = `HTTP ${res.status}`;
          try {
            const data = (await res.json()) as { error?: string };
            if (data.error) errorText = data.error;
          } catch {
            // ignore parse failures
          }
          throw new Error(errorText);
        }
        const { task } = (await res.json()) as { task: FixedPayTaskWithClaimer };
        const claimed = { ...task, claimed_by_me: true };
        setTasks((current) => current.map((t) => (t.id === taskId ? { ...t, ...claimed } : t)));
        setSelectedTask(claimed);
        setPanelMode("edit");
        setMessage({ type: "ok", text: "Task claimed — fill it in below." });
      } catch (error) {
        setMessage({ type: "err", text: error instanceof Error ? error.message : "Unable to claim task." });
      } finally {
        setGrabbing(false);
      }
    },
    []
  );

  // TaskEditor's onSaved callback — lands on the details view instead of
  // closing, so the VA sees exactly what was saved instead of reopening it.
  const handleTaskSaved = useCallback(
    (task: { id: number; [key: string]: unknown }) => {
      // A time-based create (via the Task Type toggle) lands in
      // assigned_tasks, not this panel's fixed_pay_tasks list — there's
      // nothing here to select/view, just confirm and close.
      if (panelMode === "create" && createMode === "hourly") {
        setMessage({ type: "ok", text: "Task created — find it in My Tasks." });
        closePanel();
        return;
      }
      setPanelMode((prevMode) => {
        setMessage({ type: "ok", text: prevMode === "edit" ? "Task updated." : "Task created." });
        return "view";
      });
      setSelectedTask(task as unknown as FixedPayTaskWithClaimer);
      void fetchTasks();
    },
    [fetchTasks, panelMode, createMode, closePanel]
  );

  // Mirrors the server-side field-edit check in the PATCH route (FIELD_EDIT_STATUSES
  // there): a VA may only edit a task they claimed, and only before it's moved
  // into a payroll status. Admins/managers can edit any fixed-pay/output-based
  // task (the PATCH API already accepts their edits on any field/status via its
  // admin path). Revision Needed is included (unlike VA_STATUS_OPTIONS, which
  // gates the narrower status-only dropdown above) so a VA can actually fix
  // what a reviewer sent back — the date, the detail text, the attachment —
  // instead of only being able to flip the status (Toni's call, 2026-10-07).
  const canEditSelectedTask = Boolean(
    selectedTask &&
    (isAdminOrManager ||
      ((selectedTask.claimed_by_me || selectedTask.claimed_by === currentUserId) &&
        (VA_STATUS_OPTIONS.includes(selectedTask.status) || selectedTask.status === "revision_needed")))
  );

  // Mirrors the grab route's own eligibility check — an unclaimed, still-active
  // task any eligible VA can pick up. Admins/managers don't grab; they already
  // edit everything directly.
  const canGrabSelectedTask = Boolean(
    selectedTask &&
      !isAdminOrManager &&
      isEligibleVa &&
      !selectedTask.claimed_by &&
      selectedTask.is_active &&
      !selectedTask.archived_at &&
      !selectedTask.deleted_at
  );

  // Status lives in both panels. It used to be written inline in the view
  // branch only, so clicking Edit dropped it entirely and there was no way to
  // change status and any other field in one sitting.
  const renderStatusField = (task: FixedPayTaskWithClaimer) => (
              <>
                <div>
                  <label className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-stone">
                    Status
                    <RevisionBadge count={task.revision_count ?? 0} />
                  </label>
                  {isAdminOrManager ? (
                    /* Admins change status straight from the details panel.
                       It used to render a static badge for them, so the only
                       way to move a task on was to open the full edit form
                       — the server has always allowed the change. The current
                       status is added to the list when it is display-only
                       (approved, reviewing), or the select would have no
                       matching option and blank itself. */
                    <select
                      value={task.status}
                      disabled={statusSaving}
                      onChange={(event) => void handleStatusChange(task.id, event.target.value as FixedPayTaskWithClaimer["status"])}
                      className="w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-[12px] text-espresso outline-none transition-colors focus:border-terracotta disabled:opacity-50"
                    >
                      {(STATUS_OPTIONS.includes(task.status)
                        ? STATUS_OPTIONS
                        : [task.status, ...STATUS_OPTIONS]
                      ).map((status) => (
                        <option key={status} value={status}>
                          {STATUS_LABELS[status]}
                        </option>
                      ))}
                    </select>
                  ) : (task.claimed_by_me || task.claimed_by === currentUserId) &&
                  VA_STATUS_OPTIONS.includes(task.status) ? (
                    <select
                      value={task.status}
                      disabled={statusSaving}
                      onChange={(event) => void handleStatusChange(task.id, event.target.value as FixedPayTaskWithClaimer["status"])}
                      className="w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-[12px] text-espresso outline-none transition-colors focus:border-terracotta disabled:opacity-50"
                    >
                      {VA_STATUS_OPTIONS.map((status) => (
                        <option key={status} value={status}>
                          {STATUS_LABELS[status]}
                        </option>
                      ))}
                    </select>
                  ) : task.status === "revision_needed" && (task.claimed_by_me || task.claimed_by === currentUserId) ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_CLASSES[task.status]}`}>
                        {STATUS_LABELS[task.status]}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleRequeue(task)}
                        disabled={statusSaving}
                        className="rounded-full bg-terracotta px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#a85840] disabled:opacity-50"
                      >
                        {statusSaving ? "Moving..." : "Move to Queue"}
                      </button>
                    </div>
                  ) : (
                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_CLASSES[task.status]}`}>
                      {STATUS_LABELS[task.status]}
                    </span>
                  )}
                </div>
                {isAdminOrManager && (
                  <div className="mt-3">
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-stone">Payment</label>
                    {task.paid_at ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center rounded-full bg-plum-soft px-2.5 py-1 text-[11px] font-semibold text-plum">
                          Paid
                        </span>
                        <button
                          type="button"
                          disabled={statusSaving}
                          onClick={() => void handleTogglePaid(task)}
                          className="rounded-lg border border-stone px-2.5 py-1 text-[11px] font-semibold text-stone transition-colors hover:bg-stone/5 disabled:opacity-50"
                        >
                          Undo
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={statusSaving}
                        onClick={() => void handleTogglePaid(task)}
                        className="rounded-lg bg-sage px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-sage/90 disabled:opacity-50"
                      >
                        Mark Paid
                      </button>
                    )}
                    <p className="mt-1 text-[11px] text-stone/70">
                      Independent of Status above — paying this task won&apos;t change where it sits in review.
                    </p>
                  </div>
                )}
              </>
  );

  if (profileLoading) {
  return (
      <div className="space-y-2">
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-14 animate-pulse rounded-xl bg-parchment" />
        ))}
      </div>
    );
  }

  if (!canViewPage) {
    return (
      <div className="rounded-xl border border-dashed border-sand px-4 py-10 text-center text-sm text-stone">
        Output Based tasks are not enabled for your account.
      </div>
    );
  }

  return (
    <div>
      <div className="rounded-2xl border border-sand bg-white shadow-sm">
        <div className="border-b border-parchment px-5 py-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div>
              <h2 className="text-lg font-bold text-espresso">Output Based Tasks</h2>
              <p className="text-xs text-stone">Your output-based tasks and claims.</p>
            </div>

            <button
              type="button"
              onClick={openCreatePanel}
              className="cursor-pointer rounded-lg border border-terracotta bg-terracotta px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#a85840]"
            >
              New Task
            </button>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-sand bg-parchment/40 p-1 text-xs font-semibold">
              {VIEW_FILTER_PILLS.map((pill) => (
                <button
                  key={pill.value}
                  type="button"
                  onClick={() => setActiveFilter(pill.value)}
                  className={`rounded-md px-3 py-1.5 transition-colors ${
                    activeFilter === pill.value ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            {/* Same shortcut as the Time-based table's own Needs Revision
                button — sets filterStatuses the Status column's dropdown
                already drives, just surfaced where a VA will actually see it. */}
            {(() => {
              const revisionCount = tasks.filter((t) => t.status === "revision_needed").length;
              const isRevisionFilterActive =
                filterStatuses.length === 1 && filterStatuses[0] === "revision_needed";
              return (
                <button
                  type="button"
                  onClick={() => setFilterStatuses(isRevisionFilterActive ? [] : ["revision_needed"])}
                  className={`relative flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
                    isRevisionFilterActive
                      ? "border-terracotta bg-terracotta text-white"
                      : "border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100"
                  }`}
                  title="Show only tasks that need revision"
                >
                  {!isRevisionFilterActive && revisionCount > 0 && (
                    <span className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-terracotta" />
                  )}
                  Needs Revision
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                      isRevisionFilterActive ? "bg-white/20" : "bg-amber-200"
                    }`}
                  >
                    {revisionCount}
                  </span>
                </button>
              );
            })()}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-stone">Use the ▾ on a column heading to filter it.</p>
            <div className="flex items-center gap-2">
              {(filterTaskNames.length > 0 || filterAccounts.length > 0 || filterCategories.length > 0 || filterStatuses.length > 0 || filterRates.length > 0 || filterStartDates.length > 0 || filterDueDates.length > 0 || filterClaimStates.length > 0 || filterPaidStates.length > 0 || filterCreatedFrom || filterCreatedTo || filterCreators.length > 0 || filterAssignedBy.length > 0 || filterVas.length > 0 || filterProjects.length > 0 || activeFilter !== "all") && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveFilter("all");
                    setFilterTaskNames([]);
                    setFilterAccounts([]);
                    setFilterCategories([]);
                    setFilterStatuses([]);
                    setFilterRates([]);
                    setFilterStartDates([]);
                    setFilterDueDates([]);
                    setFilterClaimStates([]);
                    setFilterPaidStates([]);
                    setFilterCreatedFrom("");
                    setFilterCreatedTo("");
                    setFilterCreators([]);
                    setFilterAssignedBy([]);
                    setFilterVas([]);
                    setFilterProjects([]);
                  }}
                  className="cursor-pointer text-[12px] text-stone hover:text-terracotta hover:underline"
                >
                  Clear all filters
                </button>
              )}
              <ToolbarFilterDropdown label="Project" options={projectFilterOptions} selected={filterProjects} onChange={setFilterProjects} />
              <ColumnVisibilityPicker columns={TABLE_COLUMNS} hidden={hiddenColumns} onToggle={toggleColumnVisible} />
            </div>
          </div>
        </div>
        <div className="px-5 py-4">
          {!panelMode && message && (
            <div className={`mb-4 rounded-lg px-4 py-3 text-sm ${message.type === "ok" ? "bg-sage-soft text-sage" : "bg-red-50 text-red-700"}`}>
              {message.text}
            </div>
          )}

          <div className="mb-3 flex items-center gap-2 text-[11px] text-stone">
            <span className="rounded-full bg-parchment px-2 py-0.5 font-semibold text-walnut">{filteredTasks.length}</span>
            <span>task{filteredTasks.length === 1 ? "" : "s"}</span>
            {activeFilter !== "all" && (
              <span className="rounded-full bg-slate-blue-soft px-2 py-0.5 font-semibold text-slate-blue">
                filtered by {activeFilter === "submitted" ? "Submitted" : activeFilter === "active" ? "Active" : activeFilter === "inactive" ? "Inactive" : activeFilter === "archived" ? "Archived" : "Trash"}
              </span>
            )}
          </div>

          {selectedTaskIds.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sand bg-parchment/30 px-4 py-3">
              <div className="text-[13px] text-espresso">
                <span className="font-semibold">{selectedTaskIds.length}</span> selected
              </div>
              <button
                type="button"
                onClick={() => setSelectedTaskIds([])}
                className="text-[12px] text-stone hover:text-terracotta hover:underline"
              >
                Clear selection
              </button>
            </div>
          )}

          {loading ? (
            <div className="space-y-2">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-14 animate-pulse rounded-xl bg-parchment" />
              ))}
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-sand px-4 py-10 text-center text-sm text-stone">
              No Output Based tasks found.
            </div>
          ) : (
            <div className="max-h-[600px] overflow-auto rounded-xl border border-sand bg-white shadow-sm">
              <table className="w-full table-fixed">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-sand bg-parchment">
                    <th className="w-10 px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      <input
                        ref={headerSelectAllRef}
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleVisibleSelection}
                        className="h-4 w-4 rounded border-sand text-terracotta focus:ring-terracotta"
                        aria-label="Select all visible tasks"
                      />
                    </th>
                    {!hiddenColumns.has("task_name") && (
                      <ColumnHeader
                        label="Task Name"
                        width={columnWidths.task_name}
                        onResize={(w) => setColumnWidth("task_name", w)}
                        filterOptions={taskNameFilterOptions.map((v) => ({ value: v, label: v }))}
                        selected={filterTaskNames}
                        onFilterChange={setFilterTaskNames}
                      />
                    )}
                    {!hiddenColumns.has("account") && (
                      <ColumnHeader
                        label="Account"
                        width={columnWidths.account}
                        onResize={(w) => setColumnWidth("account", w)}
                        filterOptions={accountFilterOptions.map((v) => ({ value: v, label: v }))}
                        selected={filterAccounts}
                        onFilterChange={setFilterAccounts}
                      />
                    )}
                    {!hiddenColumns.has("detail") && (
                      <ColumnHeader label="Client Detail" width={columnWidths.detail} onResize={(w) => setColumnWidth("detail", w)} />
                    )}
                    {!hiddenColumns.has("category") && (
                      <ColumnHeader
                        label="Category"
                        width={columnWidths.category}
                        onResize={(w) => setColumnWidth("category", w)}
                        filterOptions={categoryFilterOptions.map((v) => ({ value: v, label: v }))}
                        selected={filterCategories}
                        onFilterChange={setFilterCategories}
                      />
                    )}
                    {!hiddenColumns.has("status") && (
                      <ColumnHeader
                        label="Status"
                        width={columnWidths.status}
                        onResize={(w) => setColumnWidth("status", w)}
                        filterOptions={STATUS_OPTIONS.map((s) => ({ value: s, label: STATUS_LABELS[s] }))}
                        selected={filterStatuses}
                        onFilterChange={setFilterStatuses}
                      />
                    )}
                    {!hiddenColumns.has("rate") && (
                      <ColumnHeader
                        label="Rate"
                        width={columnWidths.rate}
                        onResize={(w) => setColumnWidth("rate", w)}
                        filterOptions={rateFilterOptions.map((v) => ({ value: v, label: formatRate(v) }))}
                        selected={filterRates}
                        onFilterChange={setFilterRates}
                      />
                    )}
                    {!hiddenColumns.has("start_date") && (
                      <ColumnHeader
                        label="Start Date"
                        width={columnWidths.start_date}
                        onResize={(w) => setColumnWidth("start_date", w)}
                        filterOptions={startDateFilterOptions.map((v) => ({ value: v, label: formatDateOnly(v) }))}
                        selected={filterStartDates}
                        onFilterChange={setFilterStartDates}
                      />
                    )}
                    {!hiddenColumns.has("due_date") && (
                      <ColumnHeader
                        label="Due Date"
                        width={columnWidths.due_date}
                        onResize={(w) => setColumnWidth("due_date", w)}
                        filterOptions={dueDateFilterOptions.map((v) => ({ value: v, label: formatDateOnly(v) }))}
                        selected={filterDueDates}
                        onFilterChange={setFilterDueDates}
                      />
                    )}
                    {!hiddenColumns.has("assigned_by") && (
                      <ColumnHeader
                        label="Assigned By"
                        width={columnWidths.assigned_by}
                        onResize={(w) => setColumnWidth("assigned_by", w)}
                        filterOptions={assignedByFilterOptions.map((name) => ({ value: name, label: name }))}
                        selected={filterAssignedBy}
                        onFilterChange={setFilterAssignedBy}
                      />
                    )}
                    {!hiddenColumns.has("va") && (
                      <ColumnHeader
                        label="VA"
                        width={columnWidths.va}
                        onResize={(w) => setColumnWidth("va", w)}
                        filterOptions={vaFilterOptions.map((name) => ({ value: name, label: name }))}
                        selected={filterVas}
                        onFilterChange={setFilterVas}
                      />
                    )}
                    {!hiddenColumns.has("claimed") && (
                      <ColumnHeader
                        label="Claimed"
                        width={columnWidths.claimed}
                        onResize={(w) => setColumnWidth("claimed", w)}
                        filterOptions={[
                          { value: "mine", label: "You" },
                          { value: "others", label: "Claimed" },
                          { value: "unclaimed", label: "Unclaimed" },
                        ]}
                        selected={filterClaimStates}
                        onFilterChange={setFilterClaimStates}
                      />
                    )}
                    {!hiddenColumns.has("created") && (
                      <ColumnHeader
                        label="Created"
                        width={columnWidths.created}
                        onResize={(w) => setColumnWidth("created", w)}
                        isFiltered={Boolean(filterCreatedFrom || filterCreatedTo || filterCreators.length > 0)}
                        customFilter={(close) => (
                          <div className="space-y-3">
                            <div>
                              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">From</label>
                              <input
                                type="date"
                                value={filterCreatedFrom}
                                onChange={(e) => setFilterCreatedFrom(e.target.value)}
                                className="w-full rounded-lg border border-sand px-2.5 py-1.5 text-[13px] outline-none focus:border-terracotta"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">To</label>
                              <input
                                type="date"
                                value={filterCreatedTo}
                                onChange={(e) => setFilterCreatedTo(e.target.value)}
                                className="w-full rounded-lg border border-sand px-2.5 py-1.5 text-[13px] outline-none focus:border-terracotta"
                              />
                            </div>
                            <div className="border-t border-sand pt-2">
                              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">Created by</label>
                              <div className="max-h-48 overflow-y-auto">
                                {creatorFilterOptions.map((name) => (
                                  <label key={name} className="flex cursor-pointer items-center gap-2 py-1.5 font-normal normal-case hover:bg-parchment">
                                    <input
                                      type="checkbox"
                                      checked={filterCreators.includes(name)}
                                      onChange={(e) =>
                                        setFilterCreators(e.target.checked ? [...filterCreators, name] : filterCreators.filter((v) => v !== name))
                                      }
                                      className="accent-terracotta"
                                    />
                                    <span className="text-[13px] text-espresso">{name}</span>
                                  </label>
                                ))}
                              </div>
                            </div>
                            <div className="flex items-center justify-between border-t border-sand pt-2">
                              <button
                                type="button"
                                onClick={() => { setFilterCreatedFrom(""); setFilterCreatedTo(""); setFilterCreators([]); }}
                                className="cursor-pointer text-[11px] text-stone hover:underline"
                              >
                                Clear
                              </button>
                              <button type="button" onClick={close} className="cursor-pointer text-[11px] font-semibold text-terracotta hover:underline">
                                Done
                              </button>
                            </div>
                          </div>
                        )}
                      />
                    )}
                    {!hiddenColumns.has("active") && (
                      <ColumnHeader label="Active" width={columnWidths.active} onResize={(w) => setColumnWidth("active", w)} />
                    )}
                    {!hiddenColumns.has("paid") && (
                      <ColumnHeader
                        label="Paid"
                        width={columnWidths.paid}
                        onResize={(w) => setColumnWidth("paid", w)}
                        filterOptions={[
                          { value: "paid", label: "Paid" },
                          { value: "unpaid", label: "Unpaid" },
                        ]}
                        selected={filterPaidStates}
                        onFilterChange={setFilterPaidStates}
                      />
                    )}
                    <th className="px-3 py-2.5 w-32"></th>
                  </tr>
                </thead>
                <tbody>
                  {pagedTasks.map((task) => {
                    const isSelected = selectedTaskIdSet.has(task.id) || selectedTask?.id === task.id;
                    const claimedByMe = task.claimed_by_me || task.claimed_by === currentUserId;
                    const rowStateLabel = task.deleted_at ? "Trash" : task.archived_at ? "Archived" : task.is_active ? "On" : "Off";
                    const rowStateClass = task.deleted_at
                      ? "bg-red-100 text-red-600"
                      : task.archived_at
                        ? "bg-amber-100 text-amber-700"
                        : task.is_active
                          ? "bg-sage-soft text-sage"
                          : "bg-parchment text-stone";

                    return (
                      <tr
                        key={task.id}
                        className={`cursor-pointer border-b border-sand last:border-0 transition-colors hover:bg-parchment/30 ${
                          isSelected ? "bg-parchment/50" : ""
                        }`}
                        onClick={() => openViewPanel(task)}
                      >
                        <td className="w-10 px-3 py-3" onClick={(event) => event.stopPropagation()}>
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={selectedTaskIdSet.has(task.id)}
                              onChange={() => toggleTaskSelection(task.id)}
                              className="h-4 w-4 rounded border-sand text-terracotta focus:ring-terracotta"
                              aria-label={`Select ${task.task_name}`}
                            />
                            <button
                              type="button"
                              onClick={() => openViewPanel(task)}
                              className="flex h-6 w-6 items-center justify-center rounded text-stone transition-colors hover:bg-sand/50 hover:text-walnut"
                              aria-label={`Open ${task.task_name}`}
                            >
                              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M9 18l6-6-6-6" />
                              </svg>
                            </button>
                          </div>
                        </td>

                        {!hiddenColumns.has("task_name") && (
                          <td className="truncate px-3 py-3 text-[13px] font-medium text-walnut">{task.task_name}</td>
                        )}
                        {!hiddenColumns.has("account") && (
                          <td className="truncate px-3 py-3 text-[13px] text-walnut">{task.account || <span className="text-stone/60">—</span>}</td>
                        )}
                        {!hiddenColumns.has("detail") && (
                          <td className="truncate px-3 py-3 text-[13px] text-stone/70" title={task.task_detail ?? undefined}>
                            {task.task_detail || <span className="text-stone/30">—</span>}
                          </td>
                        )}
                        {!hiddenColumns.has("category") && (
                          <td className="truncate px-3 py-3 text-[13px] text-walnut">{task.category || <span className="text-stone/60">—</span>}</td>
                        )}
                        {!hiddenColumns.has("status") && (
                          /* Status is set from the row itself. Opening the
                             panel to move one task on is a lot of clicks when
                             the point of the table is working through a list.
                             stopPropagation because the row opens the details
                             panel on click. */
                          <td className="px-3 py-3 text-[13px] text-walnut" onClick={(event) => event.stopPropagation()}>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <RevisionBadge count={task.revision_count ?? 0} />
                              {isAdminOrManager ? (
                                <select
                                  value={task.status}
                                  disabled={statusSaving}
                                  onChange={(event) => void handleStatusChange(task.id, event.target.value as FixedPayTaskWithClaimer["status"])}
                                  className={`rounded-full border-0 px-2 py-0.5 text-[11px] font-semibold outline-none disabled:opacity-50 ${STATUS_CLASSES[task.status]}`}
                                >
                                  {(STATUS_OPTIONS.includes(task.status)
                                    ? STATUS_OPTIONS
                                    : [task.status, ...STATUS_OPTIONS]
                                  ).map((status) => (
                                    <option key={status} value={status}>
                                      {STATUS_LABELS[status]}
                                    </option>
                                  ))}
                                </select>
                              ) : task.status === "revision_needed" && (task.claimed_by_me || task.claimed_by === currentUserId) ? (
                                <>
                                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_CLASSES[task.status]}`}>
                                    {STATUS_LABELS[task.status]}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => void handleRequeue(task)}
                                    disabled={statusSaving}
                                    className="rounded-full bg-terracotta px-2 py-0.5 text-[10px] font-semibold text-white transition-colors hover:bg-[#a85840] disabled:opacity-50"
                                  >
                                    {statusSaving ? "Moving..." : "Move to Queue"}
                                  </button>
                                </>
                              ) : (
                                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_CLASSES[task.status]}`}>
                                  {STATUS_LABELS[task.status]}
                                </span>
                              )}
                            </div>
                          </td>
                        )}
                        {!hiddenColumns.has("rate") && (
                          <td className="px-3 py-3 text-[13px] font-medium text-walnut">{formatRate(task.rate, taskPayCurrency(task))}</td>
                        )}
                        {!hiddenColumns.has("start_date") && (
                          <td className="px-3 py-3 text-[13px] text-walnut">{formatDateOnly(task.start_date)}</td>
                        )}
                        {!hiddenColumns.has("due_date") && (
                          <td className="px-3 py-3 text-[13px] text-walnut">{formatDateOnly(task.due_date)}</td>
                        )}
                        {!hiddenColumns.has("assigned_by") && (
                          <td className="truncate px-3 py-3 text-[13px] text-walnut">
                            {task.assigned_by_profile?.full_name || task.assigned_by_profile?.username || <span className="text-stone/60">—</span>}
                          </td>
                        )}
                        {!hiddenColumns.has("va") && (
                          <td className="truncate px-3 py-3 text-[13px] text-walnut">
                            {task.claimed_by_profile?.full_name || task.claimed_by_profile?.username || <span className="text-stone/60">—</span>}
                          </td>
                        )}
                        {!hiddenColumns.has("claimed") && (
                          <td className="px-3 py-3 text-[13px] text-walnut">
                            <div className="space-y-0.5 truncate">
                              <div>{claimedByMe ? "You" : task.claimed_by ? "Claimed" : "—"}</div>
                              <div className="text-[10px] text-stone/70">{formatTimestamp(task.claimed_at)}</div>
                            </div>
                          </td>
                        )}
                        {!hiddenColumns.has("created") && (
                          <td className="px-3 py-3 text-[13px] text-walnut">
                            <div className="space-y-0.5 truncate">
                              <div className="truncate">{task.created_by_profile?.full_name || task.created_by_profile?.username || "—"}</div>
                              <div className="text-[10px] text-stone/70">{formatTimestamp(task.created_at)}</div>
                            </div>
                          </td>
                        )}
                        {!hiddenColumns.has("active") && (
                          <td className="px-3 py-3 text-[13px] text-walnut">
                            <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[10px] font-semibold ${rowStateClass}`}>
                              {rowStateLabel}
                            </span>
                          </td>
                        )}
                        {!hiddenColumns.has("paid") && (
                          <td className="px-3 py-3 text-[13px] text-walnut" onClick={(event) => event.stopPropagation()}>
                            {isAdminOrManager ? (
                              <button
                                type="button"
                                disabled={statusSaving}
                                onClick={() => void handleTogglePaid(task)}
                                title={task.paid_at ? `Paid ${task.paid_at.slice(0, 10)} — click to undo` : "Click to mark paid"}
                                className={`rounded-full px-2.5 py-1 text-[10px] font-semibold transition-colors disabled:opacity-50 ${
                                  task.paid_at ? "bg-plum-soft text-plum hover:bg-plum/20" : "bg-parchment text-stone hover:bg-sand"
                                }`}
                              >
                                {task.paid_at ? "Paid" : "Unpaid"}
                              </button>
                            ) : (
                              <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[10px] font-semibold ${task.paid_at ? "bg-plum-soft text-plum" : "bg-parchment text-stone"}`}>
                                {task.paid_at ? "Paid" : "Unpaid"}
                              </span>
                            )}
                          </td>
                        )}
                        <td className="px-3 py-3 text-right" onClick={(event) => event.stopPropagation()}>
                          <div className="flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => openViewPanel(task)}
                              className="rounded-lg border border-sand px-2.5 py-1 text-[11px] text-walnut transition-colors hover:border-walnut"
                            >
                              View
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditPanel(task)}
                              className="rounded-lg border border-sand px-2.5 py-1 text-[11px] text-walnut transition-colors hover:border-walnut"
                            >
                              Edit
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {totalPages > 1 && (
            <div className="flex items-center justify-between pt-2 text-[11px] text-bark">
              <button
                type="button"
                disabled={currentTablePage === 0}
                onClick={() => setTablePage(currentTablePage - 1)}
                className="px-2 py-0.5 rounded hover:bg-parchment disabled:opacity-40"
              >
                ‹ Prev
              </button>
              <span className="text-stone">{currentTablePage + 1} / {totalPages}</span>
              <button
                type="button"
                disabled={currentTablePage >= totalPages - 1}
                onClick={() => setTablePage(currentTablePage + 1)}
                className="px-2 py-0.5 rounded hover:bg-parchment disabled:opacity-40"
              >
                Next ›
              </button>
            </div>
          )}
        </div>
      </div>

      {panelMode && (
        <TableRowDetailPanel
          title={panelMode === "view" ? "Task Details" : panelMode === "edit" ? "Edit Task" : "New Task"}
          subtitle={
            panelMode === "view" && selectedTask
              ? `Task #${selectedTask.id}`
              : panelMode === "edit"
                ? "Update this task before it's reviewed."
                : "Create a task for the Output Based pool."
          }
          onClose={closePanel}
          footer={
            panelMode === "view" ? (
              <>
                <div className={`mb-3 rounded-lg px-4 py-3 text-sm ${message?.type === "ok" ? "bg-sage-soft text-sage" : message?.type === "err" ? "bg-red-50 text-red-700" : "hidden"}`}>
                  {message?.text}
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div>
                    {selectedTask && canEditSelectedTask && (
                      <button
                        type="button"
                        onClick={() => void handleDelete(selectedTask.id)}
                        disabled={deleting}
                        className="text-xs font-semibold text-terracotta hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {deleting ? "Deleting..." : "Delete"}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <button type="button" onClick={closePanel} className="text-xs text-stone hover:text-espresso">
                      Close
                    </button>
                    {selectedTask && canEditSelectedTask && (
                      <button
                        type="button"
                        onClick={() => openEditPanel(selectedTask)}
                        className="rounded-lg border border-sand bg-white px-5 py-2 text-[13px] font-semibold text-espresso transition-colors hover:bg-parchment"
                      >
                        Edit
                      </button>
                    )}
                    {selectedTask && canGrabSelectedTask && (
                      <button
                        type="button"
                        onClick={() => void handleGrab(selectedTask.id)}
                        disabled={grabbing}
                        className="rounded-lg bg-sage px-5 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-sage/90 disabled:opacity-50"
                      >
                        {grabbing ? "Claiming..." : "Grab This Task"}
                      </button>
                    )}
                  </div>
                </div>
              </>
            ) : null
          }
        >
              {(panelMode === "create" || panelMode === "edit") && (
                <>
                  {panelMode === "create" && isHybrid && (
                    <div>
                      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-stone">Task Type</label>
                      <div className="inline-flex rounded-lg border border-sand bg-parchment/40 p-1 text-xs font-semibold">
                        <button
                          type="button"
                          onClick={() => setCreateMode("hourly")}
                          className={`rounded-md px-3 py-1.5 transition-colors ${
                            createMode === "hourly" ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                          }`}
                        >
                          Time-based Task
                        </button>
                        <button
                          type="button"
                          onClick={() => setCreateMode("fixed_pay")}
                          className={`rounded-md px-3 py-1.5 transition-colors ${
                            createMode === "fixed_pay" ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                          }`}
                        >
                          Output Based Task
                        </button>
                      </div>
                    </div>
                  )}

                  {panelMode === "create" && isHybrid && createMode === "hourly" ? (
                    <TaskEditor
                      key="hourly"
                      mode="time_based"
                      currentUserId={currentUserId ?? ""}
                      isAdminOrManager={false}
                      teamMembers={teamMembers}
                      onCancel={closePanel}
                      onSaved={handleTaskSaved}
                    />
                  ) : (
                    <>
                    {panelMode === "edit" && selectedTask && !canEditSelectedTask && (
                      <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-600">
                        {selectedTask.status === "revision_needed" ? REWORK_EDIT_HINT : REVIEWED_EDIT_HINT}
                      </p>
                    )}
                    <TaskEditor
                      // Task id in the key — a shared key kept the previous
                      // task's form state and saved it onto the next one.
                      key={panelMode === "edit" ? `fixed_pay-${selectedTask?.id ?? "none"}` : "fixed_pay-create"}
                      mode="output_based"
                      editingTaskId={panelMode === "edit" ? selectedTask?.id ?? null : null}
                      initialTask={panelMode === "edit" ? (selectedTask as unknown as Record<string, unknown>) : null}
                      currentUserId={currentUserId ?? ""}
                      isAdminOrManager={isAdminOrManager}
                      teamMembers={teamMembers}
                      currentPayRate={currentPayRate ?? undefined}
                      readOnly={panelMode === "edit" && Boolean(selectedTask) && !canEditSelectedTask}
                      onCancel={closePanel}
                      onSaved={handleTaskSaved}
                    />
                    </>
                  )}
                  {panelMode === "edit" && selectedTask && renderStatusField(selectedTask)}
                </>
              )}

              {panelMode === "view" && selectedTask && (
                <>
                  <div className="flex rounded-lg border border-sand overflow-hidden text-[12px] font-semibold">
                    <button
                      type="button"
                      className="flex-1 px-3 py-1.5 bg-terracotta text-white transition-colors cursor-pointer"
                    >
                      Details
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditPanel(selectedTask)}
                      className="flex-1 px-3 py-1.5 bg-white text-stone hover:bg-cream transition-colors cursor-pointer"
                    >
                      Edit Task
                    </button>
                  </div>

                  <TaskDetailsView
                    people={teamMembers}
                    task={selectedTask as unknown as Parameters<typeof TaskDetailsView>[0]["task"]}
                    onEdit={() => openEditPanel(selectedTask)}
                  />

                  {renderStatusField(selectedTask)}

                  <div className="rounded-xl border border-sand bg-parchment/20 p-4">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-stone">Claimed</div>
                    <div className="text-[13px] text-espresso">
                      {selectedTask.claimed_by_me || selectedTask.claimed_by === currentUserId
                        ? "By you"
                        : selectedTask.claimed_by
                          ? "By another VA"
                          : "Unclaimed"}
                    </div>
                    <div className="text-[11px] text-stone">{formatTimestamp(selectedTask.claimed_at)}</div>
                  </div>

                  <div className="text-[11px] text-stone">
                    Created {formatTimestamp(selectedTask.created_at)}
                    {selectedTask.created_by_profile ? ` by ${selectedTask.created_by_profile.full_name || selectedTask.created_by_profile.username}` : ""}
                  </div>
                </>
              )}
        </TableRowDetailPanel>
      )}
    </div>
  );
}
