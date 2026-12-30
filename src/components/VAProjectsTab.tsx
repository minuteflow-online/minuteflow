"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import TaskEditor, { type TaskEditorHandle } from "@/components/TaskEditor";
import RecurringTemplatePanel from "@/components/RecurringTemplatePanel";
import TaskDetailsView from "@/components/TaskDetailsView";
import SubtaskBoardView from "@/components/SubtaskBoardView";
import ProjectMessageBoard from "@/components/ProjectMessageBoard";
import ProjectFiles from "@/components/ProjectFiles";
import ObjectiveOverview from "@/components/ObjectiveOverview";
import { useToast } from "@/contexts/ToastProvider";
import { assigneeNames as subtaskAssigneeNames } from "@/lib/subtaskDisplay";
import { boardStatus } from "@/lib/subtaskStatusColumns";
import { collapseRecurringSeries } from "@/lib/taskSchedule";
import { PROJECT_STATUS_OPTIONS, PROJECT_STATUS_BY_VALUE } from "@/lib/projectStatus";
import { formatDuration } from "@/lib/utils";
import ProjectNotesPanel from "@/components/ProjectNotesPanel";
import type { Profile, Project, ProjectKind, RecurringTaskTemplate } from "@/types/database";

interface VAProjectsTabProps {
  activeProfiles: (Pick<Profile, "id" | "full_name" | "username"> & { avatar_url?: string | null })[];
  currentUserId: string;
  isAdmin?: boolean;
  /** A client (employer) on their own org's objectives: picks assignees from
   *  their org's VAs like an admin, but only creates time-based subtasks and
   *  can't edit existing ones (the task edit API isn't open to clients). */
  isClient?: boolean;
  kind: ProjectKind;
}

/** An Output Based subtask — a fixed_pay_tasks row, not an assigned_tasks one. */
export interface OutputSubtaskRow {
  id: number;
  task_name: string;
  status: string;
  paid_manually?: boolean | null;
  rate: number | null;
  account?: string | null;
  project?: string | null;
  project_id?: string | null;
  category?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  due_date?: string | null;
  assigned_to?: string | null;
  created_at?: string | null;
}

export interface SubtaskRow {
  id: number;
  task_name: string;
  due_date: string | null;
  start_date?: string | null;
  created_at: string | null;
  status: string;
  paid_manually?: boolean | null;
  pay_type?: string | null;
  category?: string | null;
  project?: string | null;
  project_id?: string | null;
  task_detail?: string | null;
  task_notes?: string | null;
  instructions?: string | null;
  account?: string | null;
  assigned_by: string | null;
  created_by?: string | null;
  created_by_profile?: { id: string; full_name: string; username: string } | null;
  review_required?: boolean;
  recurring_template_id?: string | null;
  assigned_task_assignees: Array<{
    va_id: string;
    /** This assignee's own status. Returned by /api/assigned-tasks; the board uses it (see boardStatus). */
    status?: string | null;
    profiles?: { id: string; full_name: string; username: string } | null;
  }>;
}

interface AccountOption {
  id: number;
  name: string;
}


const STATUS_OPTIONS = [
  "unassigned", "pending", "on_queue", "in_progress", "submitted",
  "reviewing", "revision_needed", "approved", "completed", "paid", "cancelled",
];

// The statuses a VA may move a subtask to from the list, given where it is now.
// Before review they cycle on-queue → in progress → submitted; once a reviewer
// has approved it they can mark it Completed. The review stages between are the
// reviewer's, and finished/cancelled work is done — both return null (no control).
// Admins get the full STATUS_OPTIONS instead. Mirrors the server's own rule.
const VA_WORKING_STATUSES = ["on_queue", "in_progress", "submitted"];
function vaStatusOptionsFor(status: string): string[] | null {
  if (status === "approved") return ["approved", "completed"];
  if (["pending", "on_queue", "in_progress", "submitted", "revision_needed"].includes(status)) {
    const options = [status, ...VA_WORKING_STATUSES];
    // On Queue hasn't actually been started yet, so it can still go back to
    // Pending (which drops it off the dashboard — Toni's call, 2026-11-19).
    // In Progress/Submitted/Revision mean real work has happened, so Pending
    // stays out of reach for those.
    if (status === "pending" || status === "on_queue") options.push("pending");
    return Array.from(new Set(options));
  }
  return null;
}

function profileLabel(p: Pick<Profile, "id" | "full_name" | "username">): string {
  return p.full_name || p.username || p.id;
}

type MiniProfile = Pick<Profile, "id" | "full_name" | "username"> & { avatar_url?: string | null };

// Same profile-pic treatment the subtask rows use: the photo when there is one,
// otherwise initials on a coloured disc.
function Avatar({ profile, size = 22 }: { profile?: MiniProfile | null; size?: number }) {
  const name = profile ? profileLabel(profile) : "?";
  const initials =
    name.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase() || "?";
  const dim = { width: size, height: size };
  if (profile?.avatar_url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={profile.avatar_url} alt={name} title={name} style={dim} className="rounded-full object-cover border-2 border-white shadow-sm" />;
  }
  return (
    <span style={dim} title={name} className="inline-flex items-center justify-center rounded-full bg-slate-blue text-white text-[9px] font-bold border-2 border-white shadow-sm">
      {initials}
    </span>
  );
}

// The distinct people assigned across a set of subtasks, for the avatar cluster
// on a progress bar. Order is stable (first-seen) so the row doesn't reshuffle.
function involvedProfiles(rows: SubtaskRow[], people: MiniProfile[]): MiniProfile[] {
  const seen = new Set<string>();
  const out: MiniProfile[] = [];
  for (const st of rows) {
    for (const a of st.assigned_task_assignees ?? []) {
      if (a.va_id && !seen.has(a.va_id)) {
        seen.add(a.va_id);
        const p = people.find((pr) => pr.id === a.va_id);
        if (p) out.push(p);
      }
    }
  }
  return out;
}

// A row of overlapping avatars (caps the count, then "+N").
function AvatarCluster({ profiles, max = 6 }: { profiles: MiniProfile[]; max?: number }) {
  if (profiles.length === 0) return null;
  const shown = profiles.slice(0, max);
  const extra = profiles.length - shown.length;
  return (
    <span className="flex items-center -space-x-1.5">
      {shown.map((p) => <Avatar key={p.id} profile={p} />)}
      {extra > 0 && (
        <span className="inline-flex h-[22px] items-center justify-center rounded-full bg-stone/20 px-1.5 text-[9px] font-bold text-walnut border-2 border-white shadow-sm">
          +{extra}
        </span>
      )}
    </span>
  );
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
    return new Date(year, month - 1, day).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

const RECURRENCE_LABEL: Record<string, string> = {
  daily: "Daily",
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
  every_2_months: "Every 2 months",
  every_3_months: "Every 3 months",
};

const STATUS_CLASSES: Record<string, string> = {
  on_queue: "bg-stone/10 text-stone border-stone/20",
  pending: "bg-stone/10 text-stone border-stone/20",
  unassigned: "bg-stone/10 text-stone border-stone/20",
  in_progress: "bg-amber-50 text-amber-500 border-amber-200",
  submitted: "bg-sky-50 text-sky-600 border-sky-200",
  reviewing: "bg-violet-50 text-violet-600 border-violet-200",
  revision_needed: "bg-amber-50 text-amber-600 border-amber-200",
  approved: "bg-emerald-50 text-emerald-600 border-emerald-200",
  completed: "bg-sage-soft text-sage border-sage/20",
  paid: "bg-purple-50 text-purple-600 border-purple-200",
  cancelled: "bg-red-50 text-red-500 border-red-200",
};

// Paid set by hand (not by payroll) shows orange instead of the payroll purple,
// so a manually-marked payment is visibly distinct from one payroll generated.
const PAID_MANUAL_CLASS = "bg-orange-50 text-orange-600 border-orange-200";

function StatusBadge({ status, paidManually = false }: { status: string; paidManually?: boolean }) {
  const cls =
    status === "paid" && paidManually
      ? PAID_MANUAL_CLASS
      : STATUS_CLASSES[status] ?? "bg-stone/10 text-stone border-stone/20";
  return (
    <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${cls}`}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

const KIND_LABEL: Record<ProjectKind, string> = { objective: "Objective", operation: "Operation" };

// Order a flat project list parent→child and indent sub-items with a ↳ marker,
// so every objective/operation dropdown shows its hierarchy. Items whose parent
// isn't in the list are treated as roots.
function toHierOptions(list: Project[]): { id: string; label: string }[] {
  const ids = new Set(list.map((p) => p.id));
  const byParent = new Map<string, Project[]>();
  const roots: Project[] = [];
  for (const p of list) {
    const parent = p.parent_project_id && ids.has(p.parent_project_id) ? p.parent_project_id : null;
    if (parent) {
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent)!.push(p);
    } else {
      roots.push(p);
    }
  }
  const out: { id: string; label: string }[] = [];
  const walk = (nodes: Project[], depth: number) => {
    for (const p of nodes) {
      out.push({ id: p.id, label: depth === 0 ? p.name : `${"   ".repeat(depth)}↳ ${p.name}` });
      walk(byParent.get(p.id) ?? [], depth + 1);
    }
  };
  walk(roots, 0);
  return out;
}

// Project-level status (distinct from the Active/Inactive toggle and from
// subtask status) is PROJECT_STATUS_OPTIONS/PROJECT_STATUS_BY_VALUE, imported
// from @/lib/projectStatus — shared with ObjectiveOverview's tile badges.

// Statuses counted as "done" for the "Where They Are" completed/total figure.
const DONE_STATUSES = new Set(["completed", "approved", "paid"]);
const NOT_STARTED_STATUSES = new Set(["pending", "unassigned", "on_queue"]);
// The status to DISPLAY and COUNT for a subtask: the assignee's real status where it's
// unambiguous, since reviewer actions don't always update the task's own. The status
// dropdown and edit panel deliberately keep reading sub.status.
const shownStatus = (t: SubtaskRow) => boardStatus(t.status, t.assigned_task_assignees);
const easternToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

// Colour a subtask title by status/date — same scheme as the checklist:
// completed/approved green, past due red, delayed start pink, in-progress/
// submitted yellow, pending gray.
function listTitleColor(status: string, dueDate: string | null | undefined, startDate: string | null | undefined, today: string): string {
  if (status === "completed" || status === "paid" || status === "approved") return "text-sage";
  if (dueDate && dueDate < today && !DONE_STATUSES.has(status)) return "text-terracotta";
  if (startDate && startDate < today && NOT_STARTED_STATUSES.has(status)) return "text-clay-rose";
  if (status === "in_progress" || status === "submitted" || status === "reviewing") return "text-amber";
  if (NOT_STARTED_STATUSES.has(status)) return "text-stone";
  return "text-espresso";
}

export default function VAProjectsTab({ activeProfiles, currentUserId, isAdmin = false, isClient = false, kind }: VAProjectsTabProps) {
  const kindLabel = KIND_LABEL[kind];
  const { showToast } = useToast();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  // Which objectives have their linked-operations chips expanded. Collapsed by
  // default so the list stays calm — the wall of Op pills was overwhelming.
  const [expandedOpsIds, setExpandedOpsIds] = useState<Set<string>>(new Set());
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  // A linked Operation opened for read-only viewing from an Objective (edited at
  // its origin in the Operations tab).
  const [viewOperation, setViewOperation] = useState<Project | null>(null);
  const [viewOperationSubtasks, setViewOperationSubtasks] = useState<SubtaskRow[]>([]);
  const [viewOperationSubtasksLoading, setViewOperationSubtasksLoading] = useState(false);
  const visibleViewOperationSubtasks = useMemo(
    () => collapseRecurringSeries(viewOperationSubtasks),
    [viewOperationSubtasks]
  );
  const [objectiveOptions, setObjectiveOptions] = useState<Project[]>([]);
  // Reverse of objectiveOptions: on the Objective tab, the Operations that link
  // to each objective (read-only here — edited at their origin in Operations).
  const [linkedOperations, setLinkedOperations] = useState<Project[]>([]);

  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  // Tracked time for the open objective and its sub-objectives (CoVAP manual,
  // Appendix B MF02/MF03) — from /api/projects/time-summary.
  const [timeSummary, setTimeSummary] = useState<{
    projectId: string;
    totalMs: number;
    byTask: { taskId: number; name: string; ms: number }[];
    byPerson: { userId: string; name: string; ms: number }[] | null;
  } | null>(null);
  const [showTimeBreakdown, setShowTimeBreakdown] = useState(false);
  // Direct link to one objective (MF01): ?id=<projectId> opens it. Applied once,
  // after the list first loads, so the URL sync below can't clear the id first.
  const deepLinkHandled = useRef(false);
  // Lighter default view (Figma reference, docs/objective-foundation-feature.md):
  // Objective Details form is hidden until requested, rather than shown by default.
  // Local/testing-only per Neil — not boss-approved as the permanent default yet.
  const [showDetails, setShowDetails] = useState(false);
  // Subtasks card collapsible too (open by default), matching the Details/Docs cards.
  const [showSubtasks, setShowSubtasks] = useState(true);
  // Search box under "New" that filters the left list by name (self or descendant).
  const [listSearch, setListSearch] = useState("");
  // Bumped after a subtask is created so the scoped dashboard re-fetches.
  const [dashboardRefresh, setDashboardRefresh] = useState(0);
  // Tab for the inside-a-project view (shared box with tabs).
  const [scopedTab, setScopedTab] = useState<"board" | "details" | "subtasks" | "todos" | "overview" | "docs">("board");
  // Landing overview (nothing selected) is also tab-based — one big box instead
  // of the 4-card grid, so each section gets room.
  const [landingTab, setLandingTab] = useState<"board" | "overview" | "docs" | "subtasks" | "todos" | "progress">("board");
  // Add-subtask mode — time-based (hourly) or output-based (fixed pay).
  const [addSubtaskMode, setAddSubtaskMode] = useState<"time_based" | "output_based">("time_based");
  // Per-VA "Where They Are" breakdown, collapsed by default — Overall Progress
  // above it already gives the at-a-glance number; this saves the vertical
  // space until someone actually wants the per-VA detail (per Toni).
  const [showVaProgress, setShowVaProgress] = useState(false);
  const [subtaskView, setSubtaskView] = useState<"list" | "board" | "checklist">("checklist");
  // Board View full screen. Esc backs out, the same way it would close a modal.
  const [boardExpanded, setBoardExpanded] = useState(false);
  useEffect(() => {
    if (!boardExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBoardExpanded(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [boardExpanded]);
  // "Add Subtask" form collapsed by default (Figma correction) — same
  // show-on-demand pattern as showDetails above.
  const [showAddSubtask, setShowAddSubtask] = useState(false);
  const [editName, setEditName] = useState("");
  const [editAccount, setEditAccount] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editDetails, setEditDetails] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editVaIds, setEditVaIds] = useState<string[]>([]);
  const [editTargetDate, setEditTargetDate] = useState("");
  const [editStartDate, setEditStartDate] = useState("");
  const [editProjectStatus, setEditProjectStatus] = useState("active");
  const [editLinkedObjectiveId, setEditLinkedObjectiveId] = useState("");
  const [editParentId, setEditParentId] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editNotice, setEditNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createAccount, setCreateAccount] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createDetails, setCreateDetails] = useState("");
  const [createNotes, setCreateNotes] = useState("");
  const [createVaIds, setCreateVaIds] = useState<string[]>([]);
  const [createParentId, setCreateParentId] = useState("");
  const [createTargetDate, setCreateTargetDate] = useState("");
  const [createStartDate, setCreateStartDate] = useState("");
  const [createProjectStatus, setCreateProjectStatus] = useState("active");
  const [createLinkedObjectiveId, setCreateLinkedObjectiveId] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<AccountOption[]>([]);

  const [subtasks, setSubtasks] = useState<SubtaskRow[]>([]);
  const [outputSubtasks, setOutputSubtasks] = useState<OutputSubtaskRow[]>([]);
  const [editingOutputId, setEditingOutputId] = useState<number | null>(null);
  const [viewingOutputId, setViewingOutputId] = useState<number | null>(null);
  const [deletingOutputId, setDeletingOutputId] = useState<number | null>(null);
  const [subtasksLoading, setSubtasksLoading] = useState(false);
  const [addFormKey, setAddFormKey] = useState(0);
  // Surfaced when a Board View drag's status update fails and gets rolled
  // back — otherwise a failed drag just silently snaps the card back with no
  // explanation, unlike the list-view edit form's editSubError.

  const [editingSubId, setEditingSubId] = useState<number | null>(null);
  const [deletingSubId, setDeletingSubId] = useState<number | null>(null);
  const [viewingSubId, setViewingSubId] = useState<number | null>(null);
  const [subtaskPage, setSubtaskPage] = useState(0);
  // List View filters: a single team member, or just my own subtasks.
  const [listMemberFilter, setListMemberFilter] = useState<string>("");
  // Off by default — cleared/neutral until clicked. Defaulting this on used
  // to leave anyone without a personal subtask here (an admin checking on
  // the team, most often) looking at "No subtasks match this filter" with
  // no visible indication why, since the toggle already read as active.
  const [listMyOnly, setListMyOnly] = useState(false);
  // List/Board View: one account at a time, "" for all.
  const [listAccountFilter, setListAccountFilter] = useState<string>("");
  // Batch-select subtasks in List View for one trash action.
  const [selectedForDelete, setSelectedForDelete] = useState<Set<number>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [editStatus, setEditStatus] = useState("pending");
  const [savingSub, setSavingSub] = useState(false);
  const [editSubError, setEditSubError] = useState<string | null>(null);
  const editTaskEditorRef = useRef<TaskEditorHandle | null>(null);

  // Recurring templates linked to the selected Operation — the "Recurring"
  // section below Subtasks. Objectives don't have this section (kind check
  // at render time); the fetch itself is harmless either way.
  const [recurringTemplates, setRecurringTemplates] = useState<RecurringTaskTemplate[]>([]);
  const [openTemplate, setOpenTemplate] = useState<RecurringTaskTemplate | null>(null);
  const [recurringLoading, setRecurringLoading] = useState(false);


  const fetchProjects = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/projects?mine=true&kind=${kind}`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setProjects(d.projects ?? []);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  // Open the objective named in ?id= once the list has loaded. An id this
  // person can't see isn't in their list, so it simply stays on the overview.
  useEffect(() => {
    if (deepLinkHandled.current || loading || projects.length === 0) return;
    deepLinkHandled.current = true;
    const id = new URLSearchParams(window.location.search).get("id");
    const match = id ? projects.find((p) => p.id === id) : undefined;
    if (match) setSelectedProject(match);
  }, [loading, projects]);

  // Keep ?id= in step with the open objective, so the address bar can be
  // copied or bookmarked. replaceState: no reload, no extra history entries.
  useEffect(() => {
    if (!deepLinkHandled.current) return;
    const url = new URL(window.location.href);
    if (selectedProject) url.searchParams.set("id", selectedProject.id);
    else url.searchParams.delete("id");
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url.href);
  }, [selectedProject]);

  const copyObjectiveLink = async (project: Project) => {
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set("id", project.id);
    try {
      await navigator.clipboard.writeText(url.href);
      showToast("success", "Link copied");
    } catch {
      showToast("error", "Couldn't copy the link");
    }
  };

  const fetchTimeSummary = useCallback(async (projectId: string) => {
    try {
      const res = await fetch(`/api/projects/time-summary?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setTimeSummary({ projectId, totalMs: d.totalMs ?? 0, byTask: d.byTask ?? [], byPerson: d.byPerson ?? null });
    } catch {
      // leave the card hidden if it fails
    }
  }, []);

  // Operations can optionally link to the Objective they serve
  useEffect(() => {
    if (kind !== "operation") return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/projects?mine=true&kind=objective", { cache: "no-store" });
        if (res.ok && !cancelled) {
          const d = await res.json();
          setObjectiveOptions(d.projects ?? []);
        }
      } catch {
        // leave empty
      }
    })();
    return () => { cancelled = true; };
  }, [kind]);

  // Objective tab: load the Operations that support these objectives, so each
  // objective can show its linked operations (read-only; edited in Operations).
  useEffect(() => {
    if (kind !== "objective") return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/projects?mine=true&kind=operation", { cache: "no-store" });
        if (res.ok && !cancelled) {
          const d = await res.json();
          setLinkedOperations(d.projects ?? []);
        }
      } catch {
        // leave empty
      }
    })();
    return () => { cancelled = true; };
  }, [kind]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, Project[]>();
    for (const p of projects) {
      const key = p.parent_project_id ?? "__root__";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    // Order within each level (parents among parents, children within a parent):
    // a manual drag order (sort_order) wins when set; otherwise by target date
    // ascending (undated last); created_at breaks remaining ties.
    const rank = (a: Project, b: Project) => {
      const sa = a.sort_order, sb = b.sort_order;
      if (sa != null && sb != null && sa !== sb) return sa - sb;
      if (sa != null && sb == null) return -1;
      if (sa == null && sb != null) return 1;
      const ta = a.target_date ?? "", tb = b.target_date ?? "";
      if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
      if (ta && !tb) return -1;
      if (!ta && tb) return 1;
      return (a.created_at ?? "") < (b.created_at ?? "") ? 1 : -1;
    };
    for (const list of map.values()) list.sort(rank);
    return map;
  }, [projects]);

  const rootProjects = childrenByParent.get("__root__") ?? [];

  // Every id nested under `id`, any depth. Same BFS shape nestableParentOptions
  // already walks below, pulled out so the Subtasks tab's List/Board views can
  // reuse it — those two fetch by project_id directly (see fetchSubtasks) and,
  // unlike the Checklist view, weren't including a branch's sub-objectives.
  const descendantsOf = useCallback(
    (id: string): string[] => {
      const acc: string[] = [];
      const queue = [id];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const child of childrenByParent.get(current) ?? []) {
          acc.push(child.id);
          queue.push(child.id);
        }
      }
      return acc;
    },
    [childrenByParent]
  );

  // Left-list search: keep a root if it or any descendant matches by name.
  const displayRoots = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    if (!q) return rootProjects;
    const matches = (p: Project): boolean =>
      p.name.toLowerCase().includes(q) || (childrenByParent.get(p.id) ?? []).some(matches);
    return rootProjects.filter(matches);
  }, [rootProjects, listSearch, childrenByParent]);

  // Candidates for "Nested Under" when editing an existing Objective: every
  // other Objective except itself and its own descendants — picking a
  // descendant as the new parent would create a loop in the tree.
  const nestableParentOptions = useMemo(() => {
    if (!selectedProject) return [];
    const descendantIds = new Set<string>();
    const queue = [selectedProject.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const child of childrenByParent.get(current) ?? []) {
        if (!descendantIds.has(child.id)) {
          descendantIds.add(child.id);
          queue.push(child.id);
        }
      }
    }
    return projects.filter((p) => p.id !== selectedProject.id && !descendantIds.has(p.id));
  }, [selectedProject, projects, childrenByParent]);

  // Drag-to-reorder top-level items. Reorders the visible root list, then
  // persists the new order (sets sort_order = index), which wins over the
  // date sort until changed again.
  const handleReorderSiblings = async (draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    const dragged = projects.find((p) => p.id === draggedId);
    const target = projects.find((p) => p.id === targetId);
    if (!dragged || !target) return;
    // Only reorder within the same level (same parent) — dropping onto a node
    // in a different group is ignored.
    if ((dragged.parent_project_id ?? null) !== (target.parent_project_id ?? null)) return;
    const parentKey = dragged.parent_project_id ?? "__root__";
    const ids = (childrenByParent.get(parentKey) ?? []).map((p) => p.id);
    const from = ids.indexOf(draggedId);
    const to = ids.indexOf(targetId);
    if (from === -1 || to === -1) return;
    ids.splice(from, 1);
    ids.splice(to, 0, draggedId);
    const orderById = new Map(ids.map((id, idx) => [id, idx]));
    // Optimistic: renumber this sibling group so the list holds its order immediately.
    setProjects((prev) => prev.map((p) =>
      orderById.has(p.id) ? { ...p, sort_order: orderById.get(p.id)! } : p
    ));
    try {
      const res = await fetch("/api/projects/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) throw new Error();
    } catch {
      showToast("error", "Couldn't save the new order. Please try again.");
      void fetchProjects();
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleOps = (id: string) => {
    setExpandedOpsIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    if (!selectedProject) return;
    setEditName(selectedProject.name);
    setEditAccount(selectedProject.account ?? "");
    setEditDescription(selectedProject.description ?? "");
    setEditDetails(selectedProject.details ?? "");
    setEditNotes(selectedProject.notes ?? "");
    setEditTargetDate(selectedProject.target_date ?? "");
    setEditStartDate(selectedProject.start_date ?? "");
    setEditProjectStatus(selectedProject.status ?? "active");
    setEditLinkedObjectiveId(selectedProject.linked_objective_id ?? "");
    setEditParentId(selectedProject.parent_project_id ?? "");
    setEditVaIds([]);
    setEditNotice(null);
    setSubtasks([]);
    setOutputSubtasks([]);
    setEditingOutputId(null);
    setAddFormKey((k) => k + 1);
    setEditingSubId(null);
    setShowDetails(false);
    setShowVaProgress(false);
    setSubtaskView("checklist");
    setShowAddSubtask(false);
    setRecurringTemplates([]);
    setTimeSummary(null);
    setShowTimeBreakdown(false);
    void fetchTimeSummary(selectedProject.id);
    void fetchSubtasks(selectedProject.id);
    void fetchOutputSubtasks(selectedProject.id);
    void fetchVaAccess(selectedProject.id);
    void fetchRecurringForProject(selectedProject.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProject?.id]);

  // Trash, not a hard delete: the row keeps its history and can be restored
  // from the trash filter, same as every other task in the app. Someone adding
  // a subtask to the wrong Operation had no way to take it back off.
  const handleDeleteSubtask = useCallback(
    async (subtaskId: number, taskName: string) => {
      if (!confirm(`Move "${taskName}" to trash? You can restore it from the trash filter.`)) return;
      setDeletingSubId(subtaskId);
      try {
        const res = await fetch(`/api/assigned-tasks/${subtaskId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deleted_at: new Date().toISOString() }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setSubtasks((prev) => prev.filter((t) => t.id !== subtaskId));
        setEditingSubId(null);
        showToast("success", "Subtask moved to trash");
      } catch (error) {
        setEditSubError(error instanceof Error ? error.message : "Failed to delete this subtask.");
      } finally {
        setDeletingSubId(null);
      }
    },
    [showToast]
  );

  // Trash every selected subtask in one action (same soft-delete as the row).
  // Failed ones stay selected so the count reflects what's left to retry.
  const handleBatchDelete = useCallback(async () => {
    const ids = Array.from(selectedForDelete);
    if (ids.length === 0) return;
    if (!confirm(`Move ${ids.length} subtask${ids.length > 1 ? "s" : ""} to trash? You can restore them from the trash filter.`)) return;
    setBatchDeleting(true);
    const failed = new Set<number>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const res = await fetch(`/api/assigned-tasks/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deleted_at: new Date().toISOString() }),
          });
          if (!res.ok) failed.add(id);
        } catch {
          failed.add(id);
        }
      })
    );
    setSubtasks((prev) => prev.filter((t) => !ids.includes(t.id) || failed.has(t.id)));
    setSelectedForDelete(failed);
    if (failed.size > 0) setEditSubError(`${failed.size} subtask${failed.size > 1 ? "s" : ""} couldn't be moved to trash.`);
    const moved = ids.length - failed.size;
    if (moved > 0) showToast("success", `${moved} subtask${moved > 1 ? "s" : ""} moved to trash`);
    setBatchDeleting(false);
  }, [selectedForDelete, showToast]);

  const fetchVaAccess = useCallback(async (projectId: string) => {
    try {
      const res = await fetch(`/api/projects?projectId=${projectId}&vaAccess=true`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setEditVaIds(d.va_ids ?? []);
    } catch {
      // ignore
    }
  }, []);

  const handleDeleteOutputSubtask = useCallback(
    async (taskId: number, taskName: string) => {
      if (!confirm(`Move "${taskName}" to trash? You can restore it from the trash filter.`)) return;
      setDeletingOutputId(taskId);
      try {
        const res = await fetch(`/api/fixed-pay-tasks/${taskId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deleted_at: new Date().toISOString() }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setOutputSubtasks((prev) => prev.filter((t) => t.id !== taskId));
        setEditingOutputId(null);
        showToast("success", "Subtask moved to trash");
      } catch (error) {
        setEditSubError(error instanceof Error ? error.message : "Failed to delete this subtask.");
      } finally {
        setDeletingOutputId(null);
      }
    },
    [showToast]
  );

  // projectId null = every objective/operation of this kind (the landing
  // page's List/Board View, nothing selected) — otherwise that one project
  // plus its whole nested branch, same scope the Checklist view already uses.
  const fetchOutputSubtasks = useCallback(async (projectId: string | null) => {
    try {
      const ids = projectId ? [projectId, ...descendantsOf(projectId)] : projects.map((p) => p.id);
      if (ids.length === 0) { setOutputSubtasks([]); return; }
      const res = await fetch(`/api/fixed-pay-tasks?projectId=${ids.join(",")}&view=active`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setOutputSubtasks((d.tasks ?? []) as OutputSubtaskRow[]);
    } catch {
      // ignore — the ordinary subtasks still render
    }
  }, [descendantsOf, projects]);

  const fetchSubtasks = useCallback(async (projectId: string | null) => {
    setSubtasksLoading(true);
    try {
      // List/Board View for a branch, not just this one project — the
      // Checklist view already pulls this project's whole nested tree
      // (see ObjectiveOverview's dataScopeIds); these two views were only
      // ever passed the one id, so a sub-objective's own subtasks never
      // showed up under its parent.
      const ids = projectId ? [projectId, ...descendantsOf(projectId)] : projects.map((p) => p.id);
      if (ids.length === 0) { setSubtasks([]); return; }
      const res = await fetch(`/api/assigned-tasks?projectId=${ids.join(",")}`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setSubtasks(d.tasks ?? []);
    } catch {
      // ignore
    } finally {
      setSubtasksLoading(false);
    }
  }, [descendantsOf, projects]);

  // Landing page's own Subtasks and Progress tabs (nothing selected) — fetched
  // lazily, only once one is open, since it's an org-wide pull across every
  // objective/operation of this kind rather than one branch.
  useEffect(() => {
    if (selectedProject || (landingTab !== "subtasks" && landingTab !== "progress")) return;
    void fetchSubtasks(null);
    void fetchOutputSubtasks(null);
  }, [selectedProject, landingTab, fetchSubtasks, fetchOutputSubtasks]);

  // No ?mine=true here on purpose: the API's own rule already matches "VAs see
  // only what pertains to them, admins see all" — non-admins are filtered to
  // their own assigned_to_ids server-side regardless, admins get every
  // template on this Operation. See src/app/api/recurring-task-templates/route.ts.
  const fetchRecurringForProject = useCallback(async (projectId: string) => {
    setRecurringLoading(true);
    try {
      const res = await fetch(`/api/recurring-task-templates?projectId=${projectId}`, { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      setRecurringTemplates(d.templates ?? []);
    } catch {
      // ignore
    } finally {
      setRecurringLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const accountsRes = await fetch("/api/accounts", { cache: "no-store" });
        if (accountsRes.ok && !cancelled) {
          const data = await accountsRes.json();
          const nextAccounts = Array.isArray(data.accounts)
            ? data.accounts
                .map((account: AccountOption) => ({ id: account.id, name: account.name }))
                .filter((account: AccountOption) => Boolean(account.name?.trim()))
            : [];
          setAccounts(nextAccounts);
        }
      } catch {
        // leave dropdowns empty if fetch fails
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleSelectProject = (project: Project) => {
    setSelectedProject(project);
    setShowCreate(false);
  };

  const handleSaveEdit = async () => {
    if (!selectedProject) return;
    if (!editName.trim()) {
      setEditNotice({ type: "error", text: `${kindLabel} name is required.` });
      return;
    }
    setSavingEdit(true);
    setEditNotice(null);
    try {
      const res = await fetch(`/api/projects?id=${selectedProject.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          account: editAccount.trim() || null,
          details: editDetails.trim() || null,
          notes: editNotes.trim() || null,
          va_ids: editVaIds,
          start_date: editStartDate || null,
          status: editProjectStatus,
          ...(kind === "objective" ? { target_date: editTargetDate || null, parent_project_id: editParentId || null } : {}),
          ...(kind === "operation" ? { linked_objective_id: editLinkedObjectiveId || null } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setEditNotice({ type: "success", text: `${kindLabel} saved.` });
      setSelectedProject((prev) =>
        prev
          ? {
              ...prev,
              name: editName.trim(),
              account: editAccount.trim() || null,
              details: editDetails.trim() || null,
              notes: editNotes.trim() || null,
              start_date: editStartDate || null,
              status: editProjectStatus,
              target_date: kind === "objective" ? (editTargetDate || null) : prev.target_date,
              linked_objective_id: kind === "operation" ? (editLinkedObjectiveId || null) : prev.linked_objective_id,
              parent_project_id: kind === "objective" ? (editParentId || null) : prev.parent_project_id,
            }
          : prev
      );
      void fetchProjects();
    } catch (e) {
      setEditNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to save." });
    } finally {
      setSavingEdit(false);
    }
  };

  const handleToggleActive = async (project: Project) => {
    try {
      const res = await fetch(`/api/projects?id=${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_active: !project.is_active }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      if (selectedProject?.id === project.id) {
        setSelectedProject((prev) => prev ? { ...prev, is_active: !prev.is_active } : null);
      }
      showToast("success", `${kindLabel} ${project.is_active ? "deactivated" : "activated"}`);
      void fetchProjects();
    } catch (e) {
      setEditNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to update." });
    }
  };

  const handleDeleteProject = async (project: Project) => {
    if (!confirm(`Delete "${project.name}"? Subtasks will remain but will no longer be linked to it. It must have no sub-items nested under it.`)) return;
    try {
      const res = await fetch(`/api/projects?id=${project.id}`, { method: "DELETE" });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      if (selectedProject?.id === project.id) setSelectedProject(null);
      showToast("success", `${kindLabel} deleted`);
      void fetchProjects();
    } catch (e) {
      setEditNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to delete." });
    }
  };

  const handleCreateProject = async () => {
    if (!createName.trim()) {
      setCreateError(`${kindLabel} name is required.`);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createName.trim(),
          account: createAccount.trim() || null,
          description: createDescription.trim() || null,
          details: createDetails.trim() || null,
          notes: createNotes.trim() || null,
          va_ids: createVaIds,
          kind,
          parent_project_id: createParentId || null,
          start_date: createStartDate || null,
          status: createProjectStatus,
          ...(kind === "objective" ? { target_date: createTargetDate || null } : {}),
          ...(kind === "operation" ? { linked_objective_id: createLinkedObjectiveId || null } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setCreateName("");
      setCreateAccount("");
      setCreateDescription("");
      setCreateDetails("");
      setCreateNotes("");
      setCreateVaIds([]);
      setCreateParentId("");
      setCreateTargetDate("");
      setCreateStartDate("");
      setCreateProjectStatus("active");
      setCreateLinkedObjectiveId("");
      setShowCreate(false);
      showToast("success", `${kindLabel} created`);
      if (createParentId) setExpandedIds((prev) => new Set(prev).add(createParentId));
      void fetchProjects();
      if (d.project) setSelectedProject(d.project as Project);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : `Failed to create ${kindLabel.toLowerCase()}.`);
    } finally {
      setCreating(false);
    }
  };

  const handleSubtaskCreated = () => {
    setAddFormKey((k) => k + 1);
    void fetchSubtasks(selectedProject?.id ?? null);
  };

  const openSubtaskEdit = (sub: SubtaskRow) => {
    if (isClient) return;
    setEditingSubId(sub.id);
    setEditStatus(sub.status ?? "pending");
    setEditSubError(null);
  };

  const handleSaveSubEdit = async () => {
    if (!editingSubId) return;
    setSavingSub(true);
    setEditSubError(null);
    try {
      await editTaskEditorRef.current?.submit();

      const statusRes = await fetch(`/api/assigned-tasks/${editingSubId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: editStatus }),
      });
      if (!statusRes.ok) {
        const d = await statusRes.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${statusRes.status}`);
      }

      setEditingSubId(null);
      showToast("success", "Subtask updated");
      void fetchSubtasks(selectedProject?.id ?? null);
    } catch (e) {
      setEditSubError(e instanceof Error ? e.message : "Failed to save.");
    } finally {
      setSavingSub(false);
    }
  };

  // Board View drag: the one allowed move is Approved → Completed. Optimistic so
  // the card jumps columns at once; a failed PATCH refetches to undo it. The
  // dashboard bump re-pulls the checklist/other views so the change shows there.
  const handleMoveSubtaskStatus = useCallback(async (subtaskId: number, toStatus: string) => {
    // The server writes the new status to every assignee row too, and the board
    // places cards by assignee status — so the optimistic copy mirrors both, or
    // the card would sit in Approved until the next refetch.
    setSubtasks((prev) => prev.map((t) => (t.id === subtaskId
      ? {
          ...t,
          status: toStatus,
          assigned_task_assignees: (t.assigned_task_assignees ?? []).map((a) => ({ ...a, status: toStatus })),
        }
      : t)));
    try {
      const res = await fetch(`/api/assigned-tasks/${subtaskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: toStatus }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      setDashboardRefresh((k) => k + 1);
    } catch (e) {
      setEditSubError(e instanceof Error ? e.message : "Couldn't update status.");
      void fetchSubtasks(selectedProject?.id ?? null);
    }
  }, [fetchSubtasks, selectedProject?.id]);

  const handleDuplicateSubEdit = async () => {
    if (!editingSubId) return;
    setSavingSub(true);
    setEditSubError(null);
    try {
      await editTaskEditorRef.current?.duplicate();
      setEditingSubId(null);
      void fetchSubtasks(selectedProject?.id ?? null);
    } catch (e) {
      setEditSubError(e instanceof Error ? e.message : "Failed to duplicate.");
    } finally {
      setSavingSub(false);
    }
  };

  const handleConvertSubEdit = async (targetMode: "time_based" | "output_based") => {
    if (!editingSubId) return;
    setSavingSub(true);
    setEditSubError(null);
    try {
      await editTaskEditorRef.current?.convert(targetMode);
      setEditingSubId(null);
      void fetchSubtasks(selectedProject?.id ?? null);
    } catch (e) {
      setEditSubError(e instanceof Error ? e.message : "Failed to convert.");
    } finally {
      setSavingSub(false);
    }
  };

  // Board View drag-and-drop: dropping a card into a column updates the task's
  // status via the same PATCH endpoint the list-view edit form uses. Optimistic
  // (Board View no longer changes status by dragging — status moves through the
  // dashboard flow only — so there's no board status-change handler here.)

  const objectiveNameById = new Map(objectiveOptions.map((o) => [o.id, o.name]));
  // Group linked operations by the objective they support, for the reverse view.
  const operationsByObjective = useMemo(() => {
    const map = new Map<string, Project[]>();
    for (const op of linkedOperations) {
      if (!op.linked_objective_id) continue;
      const list = map.get(op.linked_objective_id) ?? [];
      list.push(op);
      map.set(op.linked_objective_id, list);
    }
    return map;
  }, [linkedOperations]);

  // Load the subtasks of the Operation opened in the read-only viewer.
  useEffect(() => {
    if (!viewOperation) { setViewOperationSubtasks([]); return; }
    let cancelled = false;
    setViewOperationSubtasksLoading(true);
    (async () => {
      try {
        const res = await fetch(`/api/assigned-tasks?projectId=${viewOperation.id}`, { cache: "no-store" });
        const d = await res.json().catch(() => ({}));
        if (!cancelled) setViewOperationSubtasks((d.tasks ?? []) as SubtaskRow[]);
      } catch {
        if (!cancelled) setViewOperationSubtasks([]);
      } finally {
        if (!cancelled) setViewOperationSubtasksLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [viewOperation]);

  const openCreateForm = (parentId: string) => {
    setShowCreate(true);
    setSelectedProject(null);
    setCreateName("");
    // Nesting under a parent that already has an Account set inherits it as
    // the default — still editable, just saves re-picking the same account
    // for every child of the same Objective. Top-level creates (parentId "")
    // stay blank, same as before.
    const parent = parentId ? projects.find((p) => p.id === parentId) : null;
    setCreateAccount(parent?.account ?? "");
    setCreateDescription("");
    setCreateDetails("");
    setCreateNotes("");
    setCreateVaIds([]);
    setCreateParentId(parentId);
    setCreateTargetDate("");
    setCreateStartDate("");
    setCreateProjectStatus("active");
    setCreateLinkedObjectiveId("");
    setCreateError(null);
  };

  // Every recurring series collapsed to its one actionable occurrence before
  // any of this gets counted — otherwise a monthly template pre-generated 60
  // days ahead reads as "60 subtasks, 0 completed" instead of the 1 real
  // thing there is to do right now. See collapseRecurringSeries.
  const visibleSubtasks = useMemo(() => collapseRecurringSeries(subtasks), [subtasks]);

  // Distinct assignees among the visible subtasks — options for the List View
  // member filter.
  const listMembers = useMemo(() => {
    const m = new Map<string, string>();
    for (const st of visibleSubtasks) {
      for (const a of st.assigned_task_assignees ?? []) {
        if (!m.has(a.va_id)) {
          const p = activeProfiles.find((pr) => pr.id === a.va_id);
          m.set(a.va_id, p?.full_name || p?.username || "?");
        }
      }
    }
    return [...m.entries()].sort((x, y) => x[1].localeCompare(y[1]));
  }, [visibleSubtasks, activeProfiles]);

  // Accounts present on this page's subtasks, for the account filter.
  const listAccounts = useMemo(() => {
    const names = new Set<string>();
    for (const st of visibleSubtasks) if (st.account) names.add(st.account);
    for (const t of outputSubtasks) if (t.account) names.add(t.account);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [visibleSubtasks, outputSubtasks]);

  const filteredListSubtasks = useMemo(() => {
    if (!listMyOnly && !listMemberFilter && !listAccountFilter) return visibleSubtasks;
    return visibleSubtasks.filter((st) => {
      const assignees = st.assigned_task_assignees ?? [];
      if (listMyOnly && !assignees.some((a) => a.va_id === currentUserId)) return false;
      if (listMemberFilter && !assignees.some((a) => a.va_id === listMemberFilter)) return false;
      if (listAccountFilter && st.account !== listAccountFilter) return false;
      return true;
    });
  }, [visibleSubtasks, listMyOnly, listMemberFilter, listAccountFilter, currentUserId]);

  // Output Based subtasks in List View used to ignore My Subtasks/member
  // filtering entirely — always showing every assignee's fixed-pay work
  // regardless of the toggle above it. Same rule as the time-based list:
  // one assignee per output task, so it's a plain equality check rather
  // than the array-of-assignees search above.
  const filteredOutputSubtasks = useMemo(() => {
    if (!listMyOnly && !listMemberFilter && !listAccountFilter) return outputSubtasks;
    return outputSubtasks.filter((task) => {
      if (listMyOnly && task.assigned_to !== currentUserId) return false;
      if (listMemberFilter && task.assigned_to !== listMemberFilter) return false;
      if (listAccountFilter && task.account !== listAccountFilter) return false;
      return true;
    });
  }, [outputSubtasks, listMyOnly, listMemberFilter, listAccountFilter, currentUserId]);

  // "Where they are" — per assigned VA, completed/total on the selected node's own
  // subtasks. Scoped to this node only (not nested sub-objectives): each sub-objective
  // is browsed as its own node with its own subtasks, so this already works per
  // sub-objective without needing to roll up the whole tree.
  const vaProgress = useMemo(() => {
    return editVaIds
      .map((vaId) => {
        const profile = activeProfiles.find((p) => p.id === vaId);
        const tasks = visibleSubtasks.filter(
          (t) => t.status !== "cancelled" && (t.assigned_task_assignees ?? []).some((a) => a.va_id === vaId)
        );
        const completed = tasks.filter((t) => DONE_STATUSES.has(shownStatus(t))).length;
        return { vaId, name: profile ? profileLabel(profile) : vaId, total: tasks.length, completed };
      })
      .filter((p) => p.total > 0);
  }, [editVaIds, activeProfiles, visibleSubtasks]);

  // Whole-project completion, alongside the per-VA breakdown above. Computed
  // straight off the subtask list itself rather than summed from vaProgress —
  // a subtask with more than one assignee would otherwise get counted once
  // per VA and inflate the total past the project's actual subtask count.
  const projectProgress = useMemo(() => {
    const tasks = visibleSubtasks.filter((t) => t.status !== "cancelled");
    const completed = tasks.filter((t) => DONE_STATUSES.has(shownStatus(t))).length;
    return { total: tasks.length, completed };
  }, [visibleSubtasks]);

  // For the landing "Progress" tab: each objective/operation's whole-subtree
  // completion + who's on it. Built off the org-wide subtask pull (fetched when
  // that tab opens), so it covers the parent plus every branch below it.
  const landingProgress = useMemo(() => {
    const m = new Map<string, { total: number; completed: number; people: MiniProfile[] }>();
    for (const p of projects) {
      const ids = new Set([p.id, ...descendantsOf(p.id)]);
      const rows = visibleSubtasks.filter(
        (t) => t.status !== "cancelled" && t.project_id != null && ids.has(t.project_id)
      );
      const completed = rows.filter((t) => DONE_STATUSES.has(shownStatus(t))).length;
      m.set(p.id, { total: rows.length, completed, people: involvedProfiles(rows, activeProfiles) });
    }
    return m;
  }, [projects, descendantsOf, visibleSubtasks, activeProfiles]);

  const renderNode = (project: Project, depth: number) => {
    const children = childrenByParent.get(project.id) ?? [];
    const isExpanded = expandedIds.has(project.id);
    return (
      <React.Fragment key={project.id}>
        <div
          onClick={() => handleSelectProject(project)}
          draggable
          onDragStart={(e) => { e.stopPropagation(); setDragId(project.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", project.id); }}
          onDragOver={(e) => { if (!dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (dragId !== project.id) setDragOverId(project.id); }}
          onDragLeave={() => setDragOverId((cur) => (cur === project.id ? null : cur))}
          onDrop={(e) => { e.preventDefault(); e.stopPropagation(); const dragged = dragId || e.dataTransfer.getData("text/plain"); if (dragged) void handleReorderSiblings(dragged, project.id); setDragId(null); setDragOverId(null); }}
          onDragEnd={() => { setDragId(null); setDragOverId(null); }}
          className={`flex flex-col gap-1 px-3 py-2.5 transition-colors cursor-grab active:cursor-grabbing ${
            selectedProject?.id === project.id ? "bg-parchment" : "hover:bg-cream"
          } ${dragOverId === project.id ? "border-t-2 border-terracotta" : ""} ${dragId === project.id ? "opacity-50" : ""}`}
          style={{ paddingLeft: 12 + depth * 16 }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 flex-1 min-w-0">
              {children.length > 0 ? (
                <button
                  onClick={(e) => { e.stopPropagation(); toggleExpand(project.id); }}
                  className="shrink-0 text-bark hover:text-espresso cursor-pointer text-[10px] w-3"
                >
                  {isExpanded ? "▼" : "▶"}
                </button>
              ) : (
                <span className="w-3 shrink-0" />
              )}
              <span className="text-[13px] font-semibold text-espresso leading-tight truncate">
                {project.name}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                title={`Add sub-${kindLabel.toLowerCase()}`}
                onClick={(e) => { e.stopPropagation(); openCreateForm(project.id); }}
                className="text-bark hover:text-espresso cursor-pointer text-[13px] leading-none px-1"
              >
                +
              </button>
              {project.status && project.status !== "active" && PROJECT_STATUS_BY_VALUE.has(project.status) && (
                <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${PROJECT_STATUS_BY_VALUE.get(project.status)!.cls}`}>
                  {PROJECT_STATUS_BY_VALUE.get(project.status)!.label}
                </span>
              )}
              <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${
                project.is_active
                  ? "bg-sage-soft text-sage border-sage/20"
                  : "bg-stone/10 text-stone border-stone/20"
              }`}>
                {project.is_active ? "Active" : "Inactive"}
              </span>
            </div>
          </div>
          {kind === "objective" && project.target_date && (
            <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-terracotta-soft text-terracotta border-terracotta/20 w-fit">
              Target: {formatDate(project.target_date)}
            </span>
          )}
          {kind === "operation" && project.linked_objective_id && (
            <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-plum-soft text-plum border-plum/20 w-fit">
              Supports: {objectiveNameById.get(project.linked_objective_id) ?? "Objective"}
            </span>
          )}
          {kind === "objective" && (operationsByObjective.get(project.id)?.length ?? 0) > 0 && (() => {
            const ops = operationsByObjective.get(project.id)!;
            const opsOpen = expandedOpsIds.has(project.id);
            return (
              <div className="flex flex-col gap-1">
                {/* Collapsed by default so the row stays calm; expand to see the
                    linked operations. */}
                <button
                  type="button"
                  draggable={false}
                  onClick={(e) => { e.stopPropagation(); toggleOps(project.id); }}
                  className="w-fit inline-flex items-center gap-1 text-[10px] font-semibold text-slate-blue hover:text-espresso transition-colors cursor-pointer"
                >
                  <span className="text-[8px] w-2">{opsOpen ? "▼" : "▶"}</span>
                  {ops.length} operation{ops.length === 1 ? "" : "s"}
                </button>
                {opsOpen && (
                  <div className="flex flex-wrap items-center gap-1 pl-3">
                    {ops.map((op) => (
                      <button
                        key={op.id}
                        type="button"
                        draggable={false}
                        onClick={(e) => { e.stopPropagation(); setViewOperation(op); }}
                        title="View operation details (read-only) — edit in Operations"
                        className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-slate-blue-soft text-slate-blue border-slate-blue/20 w-fit inline-flex items-center gap-1 hover:bg-slate-blue/20 transition-colors cursor-pointer"
                      >
                        <span className="opacity-60 uppercase tracking-wide text-[8px]">Op</span>
                        {op.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
          {project.description && (
            <p className="text-[11px] text-stone/80 truncate">{project.description}</p>
          )}
          <p className="text-[10px] text-stone/60">{formatDate(project.created_at)}</p>
        </div>
        {isExpanded && children.map((child) => renderNode(child, depth + 1))}
      </React.Fragment>
    );
  };

  // Subtasks card — shared between the normal detail layout (List View, narrow
  // column) and the Board View full-width takeover below, so the two never drift.
  // Recurring templates linked to this node. Objectives show it too now: a
  // template pointed at an Objective was being saved correctly and then never
  // shown anywhere, because only the Operation view ever fetched or rendered
  // this list.
  const renderRecurringCard = () => (
    <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Recurring</h3>
      </div>
      {recurringLoading ? (
        <p className="text-[12px] text-stone">Loading…</p>
      ) : recurringTemplates.length === 0 ? (
        <p className="text-[12px] text-stone/70">
          No recurring templates linked yet. Tick &ldquo;Save as a recurring template&rdquo; on a task
          here, or point a template at this {kind === "objective" ? "Objective" : "Operation"}.
        </p>
      ) : (
        <div className="space-y-1.5">
          {recurringTemplates.map((template) => (
            <button
              key={template.id}
              type="button"
              onClick={() => setOpenTemplate(template)}
              className="flex w-full flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white text-left transition-colors hover:bg-cream"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-[13px] font-semibold text-espresso leading-tight">
                  {template.title || template.task_name || "Untitled template"}
                </span>
                <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${
                  template.is_active
                    ? "bg-sage-soft text-sage border-sage/20"
                    : "bg-stone/10 text-stone border-stone/20"
                }`}>
                  {template.is_active ? "Active" : "Paused"}
                </span>
              </div>
              <div className="text-[11px] text-stone/80">
                {RECURRENCE_LABEL[template.recurrence_type] ?? template.recurrence_type} · Starts {formatDate(template.start_date)}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  // List/Board View filters — My Subtasks, member, account. One render shared
  // by both views so they can't drift.
  const renderListFilters = () =>
    visibleSubtasks.length > 0 && (
      <div className="flex flex-wrap items-center gap-2 px-1 pb-1">
        <button
          type="button"
          onClick={() => setListMyOnly((v) => !v)}
          className={`px-2 py-[3px] rounded-full text-[10px] font-semibold border transition-colors ${listMyOnly ? "bg-sage text-white border-sage" : "bg-white text-walnut border-sand hover:border-stone"}`}
        >
          My Subtasks
        </button>
        {listMembers.length > 0 && (
          <select
            value={listMemberFilter}
            onChange={(e) => setListMemberFilter(e.target.value)}
            className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
          >
            <option value="">All members</option>
            {listMembers.map(([id, name]) => (
              <option key={id} value={id}>{name}</option>
            ))}
          </select>
        )}
        {listAccounts.length > 0 && (
          <select
            value={listAccountFilter}
            onChange={(e) => setListAccountFilter(e.target.value)}
            className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
          >
            <option value="">All accounts</option>
            {listAccounts.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        )}
      </div>
    );

  // No early "if (!selectedProject) return null" — this same card renders on
  // the landing page too (nothing selected), scoped to every objective of
  // this kind instead of one branch. Every selectedProject reference below is
  // optional-chained for that reason.
  const renderSubtasksCard = () => {
    return (
      <div className="rounded-xl border border-sand bg-white p-5 shadow-sm space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setShowSubtasks((v) => !v)}
            className="flex items-center gap-2 cursor-pointer"
          >
            <span className="text-amber text-[10px] w-3 shrink-0">{showSubtasks ? "▼" : "▶"}</span>
            <h4 className="text-xs font-bold text-amber uppercase tracking-wide">Subtask Checklist</h4>
          </button>
          {showSubtasks && (
          <div className="flex items-center gap-2">
            {subtasksLoading && (
              <span className="text-[11px] text-stone">Loading...</span>
            )}
            {/* One uniform button row: same shape/size for every control. The
                Checklist toggle and Add Subtask share the amber accent (the
                "Subtask Checklist" theme); List/Board use the sage accent. */}
            <div className="flex items-center gap-1">
              {([
                ["checklist", "Checklist", "amber"],
                ["list", "List View", "sage"],
                ["board", "Board View", "sage"],
              ] as const).map(([v, label, accent]) => {
                const active = subtaskView === v;
                const cls = active
                  ? (accent === "amber" ? "bg-amber text-white" : "bg-sage text-white")
                  : (accent === "amber" ? "bg-amber-soft text-amber hover:bg-amber-soft/70" : "bg-stone/10 text-stone hover:bg-stone/20");
                return (
                  <button
                    key={v}
                    onClick={() => setSubtaskView(v)}
                    className={`px-3 py-1 rounded-lg text-[10px] font-semibold transition-colors ${cls}`}
                  >
                    {label}
                  </button>
                );
              })}
              {/* Add Subtask at the very end of the same row — amber, toggles
                  the create form at the bottom. */}
              <button
                onClick={() => setShowAddSubtask((v) => !v)}
                className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-amber text-white hover:bg-amber/90 transition-colors"
              >
                {showAddSubtask ? "Cancel" : "+ Add Subtask"}
              </button>
            </div>
          </div>
          )}
        </div>

        {showSubtasks && (
        <>
        {!subtasksLoading && subtaskView === "list" && visibleSubtasks.length === 0 && (
          <p className="text-[12px] text-stone/70">No subtasks yet. Add one below.</p>
        )}

        {/* Full screen: the board and its edit form move into one overlay, the
            form docked on the right so clicking a card doesn't open it out of
            sight behind the overlay. */}
        {subtaskView === "board" && (
        <div className={boardExpanded ? "fixed inset-0 z-50 flex gap-4 bg-cream p-6" : "space-y-3"}>
          <div className={boardExpanded ? "flex-1 min-w-0 overflow-auto space-y-2" : "space-y-2"}>
          {/* Above the columns in Board View (below them read as belonging to
              the next section) and inside the overlay, so filtering still
              works in full screen. */}
          {renderListFilters()}
          <SubtaskBoardView
            subtasks={filteredListSubtasks}
            editingSubId={editingSubId}
            onOpenEdit={openSubtaskEdit}
            formatDate={formatDate}
            StatusBadge={StatusBadge}
            activeProfiles={activeProfiles}
            onMoveStatus={handleMoveSubtaskStatus}
            currentUserId={currentUserId}
            canSetSitewide={isAdmin}
            expanded={boardExpanded}
            onToggleExpanded={() => setBoardExpanded((v) => !v)}
          />
          </div>

        {editingSubId != null && (() => {
          const sub = subtasks.find((s) => s.id === editingSubId);
          if (!sub) return null;
          return (
            <div className={`space-y-3 rounded-lg border border-sand bg-parchment p-3 ${boardExpanded ? "w-[440px] shrink-0 overflow-y-auto" : ""}`}>
              <TaskEditor
                // Sub id in the key — this is the one Board View edit
                // instance (a fixed JSX position, not one per card, unlike
                // the list-view edit form below), so without a key that
                // changes with the subtask, switching which card is being
                // edited (clicking a different one without cancelling first)
                // doesn't remount TaskEditor: its useState-seeded fields keep
                // the previous subtask's values while editingTaskId silently
                // moves to the new one, and Save would write the old data
                // onto the new subtask's id.
                key={`board-edit-${sub.id}`}
                ref={editTaskEditorRef}
                mode="time_based"
                editingTaskId={sub.id}
                initialTask={sub as unknown as Record<string, unknown>}
                currentUserId={currentUserId}
                isAdminOrManager={isAdmin}
                teamMembers={activeProfiles}
                // The row's OWN project, not the page's — List/Board View now
                // shows a whole branch (this objective + its sub-objectives),
                // so a card here can belong to a sub-objective. Locking every
                // edit to selectedProject.id would silently reassign a child
                // sub-objective's task to its parent on save.
                // Admins can move a task to a different Objective/Operation
                // from here — locking it would leave no way to do that short
                // of editing elsewhere. A VA stays locked to the row's own
                // project so a routine edit can't wander a task off it.
                lockedProjectId={isAdmin ? undefined : sub.project_id ?? selectedProject?.id}
                hideFooter
                onCancel={() => setEditingSubId(null)}
                onSaved={() => {}}
              />

              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-walnut">
                  Status
                </label>
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value)}
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-[12px] outline-none focus:border-terracotta bg-white"
                >
                  {STATUS_OPTIONS.map((s) => (
                    <option key={s} value={s}>{s.replace(/_/g, " ")}</option>
                  ))}
                </select>
              </div>

              {editSubError && (
                <p className="text-[11px] text-red-600">{editSubError}</p>
              )}

              <div className="flex items-center gap-2">
                <button
                  onClick={() => void handleSaveSubEdit()}
                  disabled={savingSub}
                  className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                >
                  {savingSub ? "Saving..." : "Save"}
                </button>
                <button
                  onClick={() => void handleDuplicateSubEdit()}
                  disabled={savingSub}
                  className="px-3 py-1 rounded-lg border border-sand text-[11px] font-semibold text-espresso hover:bg-parchment transition-colors disabled:opacity-50"
                >
                  Duplicate
                </button>
                {isAdmin && (
                  <button
                    onClick={() => void handleConvertSubEdit("output_based")}
                    disabled={savingSub}
                    className="px-3 py-1 rounded-lg border border-sand text-[11px] font-semibold text-espresso hover:bg-parchment transition-colors disabled:opacity-50"
                  >
                    Switch to Output Based
                  </button>
                )}
                <button
                  onClick={() => setEditingSubId(null)}
                  className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          );
        })()}
        </div>
        )}

        {subtaskView === "list" && renderListFilters()}
        {subtaskView === "list" && visibleSubtasks.length > 0 && (() => {
          const SIZE = 8;
          const pages = Math.max(1, Math.ceil(filteredListSubtasks.length / SIZE));
          const page = Math.min(subtaskPage, pages - 1);
          const slice = filteredListSubtasks.slice(page * SIZE, page * SIZE + SIZE);
          return (
          <>
          {filteredListSubtasks.length === 0 && filteredOutputSubtasks.length === 0 && (
            <p className="text-[12px] text-stone/70 px-1">No subtasks match this filter.</p>
          )}
          {(() => {
            const deletableOnPage = slice
              .filter((s) => isAdmin || (s.assigned_task_assignees ?? []).some((a) => a.va_id === currentUserId))
              .map((s) => s.id);
            if (deletableOnPage.length === 0) return null;
            const allSelected = deletableOnPage.every((id) => selectedForDelete.has(id));
            const selectedCount = selectedForDelete.size;
            return (
              <div className="flex flex-wrap items-center gap-2 px-1 pb-1.5">
                <label className="flex items-center gap-1.5 text-[11px] text-walnut cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={(e) =>
                      setSelectedForDelete((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) deletableOnPage.forEach((id) => next.add(id));
                        else deletableOnPage.forEach((id) => next.delete(id));
                        return next;
                      })
                    }
                    className="accent-sage"
                  />
                  Select page
                </label>
                {selectedCount > 0 && (
                  <>
                    <span className="text-[11px] text-stone">{selectedCount} selected</span>
                    <button
                      type="button"
                      onClick={handleBatchDelete}
                      disabled={batchDeleting}
                      className="px-2.5 py-1 rounded-lg text-[10px] font-semibold bg-terracotta-soft text-terracotta border border-terracotta/30 hover:bg-terracotta hover:text-white transition-colors disabled:opacity-50"
                    >
                      {batchDeleting ? "Moving…" : `Move ${selectedCount} to trash`}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedForDelete(new Set())}
                      className="px-2 py-1 rounded-lg text-[10px] font-semibold text-stone hover:text-espresso transition-colors"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
            );
          })()}
          <div className="space-y-1.5">
            {slice.map((sub) => {
              // Shared with SubtaskBoardView.tsx (src/lib/subtaskDisplay.ts) —
              // keep the two views in sync instead of drifting.
              const names = subtaskAssigneeNames(sub.assigned_task_assignees, activeProfiles);
              const isEditing = editingSubId === sub.id;
              const canEdit =
                isAdmin ||
                (sub.assigned_task_assignees ?? []).some((a) => a.va_id === currentUserId);
              const isViewing = viewingSubId === sub.id;

              return (
                <div key={sub.id} className="space-y-1">
                  <div className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-sand bg-white hover:bg-cream transition-colors">
                    {canEdit && (
                      <input
                        type="checkbox"
                        checked={selectedForDelete.has(sub.id)}
                        onChange={(e) =>
                          setSelectedForDelete((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(sub.id);
                            else next.delete(sub.id);
                            return next;
                          })
                        }
                        onClick={(e) => e.stopPropagation()}
                        className="accent-sage shrink-0"
                        aria-label="Select subtask"
                      />
                    )}
                    <StatusBadge status={shownStatus(sub)} paidManually={sub.paid_manually ?? false} />
                    <button
                      type="button"
                      onClick={() => setViewingSubId(isViewing ? null : sub.id)}
                      className="flex-1 min-w-0 text-left leading-tight"
                    >
                      {/* Title = client memo detail, coloured by status (✓ when completed). */}
                      <span className={`flex items-center gap-1 text-[13px] font-semibold truncate ${listTitleColor(shownStatus(sub), sub.due_date, sub.start_date, easternToday())}`}>
                        {DONE_STATUSES.has(shownStatus(sub)) && (shownStatus(sub) === "completed" || shownStatus(sub) === "paid") && (
                          <span className="shrink-0 text-sage" aria-label="Completed">✓</span>
                        )}
                        <span className="truncate">{sub.task_detail || sub.task_name}</span>
                      </span>
                      {/* Light: project · task title · objective · due. */}
                      <span className="block text-[10px] text-stone/70 truncate">
                        {[sub.account, sub.task_name, selectedProject?.name].filter(Boolean).join(" · ") || "—"}
                        {sub.due_date ? ` · Due ${formatDate(sub.due_date)}` : ""}
                      </span>
                    </button>
                    {names && (
                      <span className="text-[11px] text-walnut shrink-0 hidden sm:block">
                        {names}
                      </span>
                    )}
                    {/* Used to repeat the assignee's name a second time here
                        (the creator, which is almost always the same person as
                        `names` above) next to the created date — a recurring
                        task Shem made for himself read as "Shem Delgado Shem
                        Delgado". The due/start date is the thing worth a
                        second glance at a distance; the name already is one. */}
                    {(sub.due_date || sub.start_date || sub.created_at) && (
                      <span className="text-[11px] text-bark shrink-0 hidden lg:block">
                        {sub.due_date
                          ? `Due ${formatDate(sub.due_date)}`
                          : sub.start_date
                          ? `Starts ${formatDate(sub.start_date)}`
                          : formatDate(sub.created_at)}
                      </span>
                    )}
                    {sub.pay_type && (
                      <span className="text-[11px] text-walnut capitalize shrink-0 hidden lg:block">
                        {sub.pay_type.replace(/_/g, " ")}
                      </span>
                    )}
                    {/* Admins adjust status freely; a VA only within their lane:
                        on-queue→in-progress→submitted before review, and
                        approved→completed after (the review stages between, and
                        paid, are not theirs). Same rule the board's drag and the
                        server enforce. */}
                    {(() => {
                      const opts = isAdmin ? STATUS_OPTIONS : vaStatusOptionsFor(sub.status);
                      if (!canEdit || !opts || opts.length < 2) return null;
                      return (
                        <select
                          value={sub.status}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => { e.stopPropagation(); void handleMoveSubtaskStatus(sub.id, e.target.value); }}
                          className="shrink-0 rounded-lg border border-sand px-1.5 py-1 text-[10px] text-espresso outline-none bg-white capitalize"
                          aria-label="Change status"
                          title="Change status"
                        >
                          {opts.map((s) => (
                            <option key={s} value={s}>{s.replace(/_/g, " ")}</option>
                          ))}
                        </select>
                      );
                    })()}
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => setViewingSubId(isViewing ? null : sub.id)}
                        className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-stone/15 text-espresso hover:bg-stone/25 transition-colors"
                      >
                        {isViewing ? "Hide" : "View"}
                      </button>
                      {!isClient && (
                      <button
                        onClick={() => (isEditing ? setEditingSubId(null) : openSubtaskEdit(sub))}
                        className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-sage text-white hover:bg-sage/90 transition-colors"
                      >
                        {isEditing ? "Cancel" : "Edit"}
                      </button>
                      )}
                    </div>
                  </div>

                  {/* The one Details view the whole app uses. This was a
                      hand-written copy with its own shorter field list — no
                      Objective link, Start/End dates, duration, to-dos or
                      recurrence — which is exactly the drift the shared
                      component exists to prevent. Anything needing a profile
                      lookup is passed in; the rest it reads itself. */}
                  {isViewing && !isEditing && (
                    <div className="ml-3 rounded-lg border border-sand bg-white p-3">
                      <TaskDetailsView
                        task={sub as unknown as Parameters<typeof TaskDetailsView>[0]["task"]}
                        people={activeProfiles}
                        onEdit={isClient ? undefined : () => { setViewingSubId(null); openSubtaskEdit(sub); }}
                      />
                    </div>
                  )}

                  {/* Inline edit form */}
                  {isEditing && (
                    <div className="ml-3 space-y-3 rounded-lg border border-sand bg-parchment p-3">
                      <TaskEditor
                        ref={editTaskEditorRef}
                        mode="time_based"
                        editingTaskId={sub.id}
                        initialTask={sub as unknown as Record<string, unknown>}
                        currentUserId={currentUserId}
                        isAdminOrManager={isAdmin}
                        teamMembers={activeProfiles}
                        // Admins can move a task to a different Objective/Operation
                // from here — locking it would leave no way to do that short
                // of editing elsewhere. A VA stays locked to the row's own
                // project so a routine edit can't wander a task off it.
                lockedProjectId={isAdmin ? undefined : sub.project_id ?? selectedProject?.id}
                        hideFooter
                        onCancel={() => setEditingSubId(null)}
                        onSaved={() => {}}
                      />

                      <div>
                        <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-walnut">
                          Status
                        </label>
                        <select
                          value={editStatus}
                          onChange={(e) => setEditStatus(e.target.value)}
                          className="w-full rounded-lg border border-sand px-2 py-1.5 text-[12px] outline-none focus:border-terracotta bg-white"
                        >
                          {STATUS_OPTIONS.map((s) => (
                            <option key={s} value={s}>{s.replace(/_/g, " ")}</option>
                          ))}
                        </select>
                      </div>

                      {editSubError && (
                        <p className="text-[11px] text-red-600">{editSubError}</p>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          onClick={() => void handleSaveSubEdit()}
                          disabled={savingSub}
                          className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                        >
                          {savingSub ? "Saving..." : "Save"}
                        </button>
                        <button
                          onClick={() => void handleDuplicateSubEdit()}
                          disabled={savingSub}
                          className="px-3 py-1 rounded-lg border border-sand text-[11px] font-semibold text-espresso hover:bg-parchment transition-colors disabled:opacity-50"
                        >
                          Duplicate
                        </button>
                        {isAdmin && (
                          <button
                            onClick={() => void handleConvertSubEdit("output_based")}
                            disabled={savingSub}
                            className="px-3 py-1 rounded-lg border border-sand text-[11px] font-semibold text-espresso hover:bg-parchment transition-colors disabled:opacity-50"
                          >
                            Switch to Output Based
                          </button>
                        )}
                        <button
                          onClick={() => setEditingSubId(null)}
                          className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                        >
                          Cancel
                        </button>
                        <button
                          onClick={() => void handleDeleteSubtask(sub.id, sub.task_name)}
                          disabled={deletingSubId === sub.id}
                          className="ml-auto px-3 py-1 rounded-lg border border-red-200 text-[11px] font-semibold text-red-600 hover:border-red-400 transition-colors disabled:opacity-50"
                        >
                          {deletingSubId === sub.id ? "Deleting..." : "Delete"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-between pt-2 text-[11px] text-bark">
              <button disabled={page === 0} onClick={() => setSubtaskPage(page - 1)} className="px-2 py-0.5 rounded hover:bg-parchment disabled:opacity-40">‹ Prev</button>
              <span className="text-stone">{page + 1} / {pages}</span>
              <button disabled={page >= pages - 1} onClick={() => setSubtaskPage(page + 1)} className="px-2 py-0.5 rounded hover:bg-parchment disabled:opacity-40">Next ›</button>
            </div>
          )}
          </>
          );
        })()}

        {subtaskView === "list" && filteredOutputSubtasks.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Output Based</p>
            {filteredOutputSubtasks.map((task) => {
              const isEditing = editingOutputId === task.id;
              const isViewing = viewingOutputId === task.id;
              const canEdit = isAdmin || task.assigned_to === currentUserId;
              const who = activeProfiles.find((p) => p.id === task.assigned_to);
              return (
                <div key={task.id} className="space-y-1">
                  <div className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-sand bg-white hover:bg-cream transition-colors">
                    <StatusBadge status={task.status} paidManually={task.paid_manually ?? false} />
                    <span className="flex-1 text-[13px] font-semibold text-espresso leading-tight truncate">
                      {task.task_name}
                    </span>
                    {who && (
                      <span className="text-[11px] text-stone shrink-0 hidden sm:block">
                        {who.full_name || who.username}
                      </span>
                    )}
                    {task.account && (
                      <span className="text-[11px] text-stone shrink-0 hidden md:block">{task.account}</span>
                    )}
                    {task.start_date && (
                      <span className="text-[11px] text-stone shrink-0 hidden md:block">
                        Starts: {formatDate(task.start_date)}
                      </span>
                    )}
                    <span className="text-[11px] text-stone capitalize shrink-0 hidden lg:block">output based</span>
                    <button
                      onClick={() => setViewingOutputId(isViewing ? null : task.id)}
                      className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors shrink-0"
                    >
                      {isViewing ? "Hide" : "View"}
                    </button>
                    <button
                      onClick={() => setEditingOutputId(isEditing ? null : task.id)}
                      disabled={!canEdit}
                      title={canEdit ? undefined : "Only the person assigned to this can edit it."}
                      className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-stone/10"
                    >
                      {isEditing ? "Cancel" : "Edit"}
                    </button>
                  </div>

                  {/* Same shared view as everything else — written as its own
                      table here first, which is how it ended up missing the
                      objective link, notes, instructions and to-dos. */}
                  {isViewing && !isEditing && (
                    <div className="ml-3 rounded-lg border border-sand bg-white p-3">
                      <TaskDetailsView
                        task={task as unknown as Parameters<typeof TaskDetailsView>[0]["task"]}
                        people={activeProfiles}
                        onEdit={() => { setViewingOutputId(null); setEditingOutputId(task.id); }}
                      />
                    </div>
                  )}

                  {isEditing && (
                    <div className="ml-3 space-y-3 rounded-lg border border-sand bg-parchment p-3">
                      <TaskEditor
                        mode="output_based"
                        editingTaskId={task.id}
                        initialTask={task as unknown as Record<string, unknown>}
                        currentUserId={currentUserId}
                        isAdminOrManager={isAdmin}
                        teamMembers={activeProfiles}
                        lockedProjectId={isAdmin ? undefined : task.project_id ?? selectedProject?.id}
                        onCancel={() => setEditingOutputId(null)}
                        onSaved={() => {
                          setEditingOutputId(null);
                          void fetchOutputSubtasks(selectedProject?.id ?? null);
                        }}
                      />
                      <div className="flex">
                        <button
                          onClick={() => void handleDeleteOutputSubtask(task.id, task.task_name)}
                          disabled={deletingOutputId === task.id}
                          className="ml-auto px-3 py-1 rounded-lg border border-red-200 text-[11px] font-semibold text-red-600 hover:border-red-400 transition-colors disabled:opacity-50"
                        >
                          {deletingOutputId === task.id ? "Deleting..." : "Delete"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Checklist view — checkbox list for this project AND all its nested
            children, in the same window as List/Board. */}
        {subtaskView === "checklist" && (
          <ObjectiveOverview
            currentUserId={currentUserId}
            isAdmin={isAdmin}
            isClient={isClient}
            projects={projects}
            onSelect={handleSelectProject}
            scopeId={selectedProject?.id ?? null}
            kindLabel={kindLabel as "Objective" | "Operation"}
            refreshSignal={dashboardRefresh}
            showOnly="subtasks"
          />
        )}

        {/* Add Subtask — toggled by the "+ Add Subtask" button in the
            top-right button row; opens as a modal (same overlay pattern as
            the viewOperation modal above) instead of expanding inline at the
            bottom of the card, so it doesn't get buried under a long list.
            Landing (no selectedProject): TaskEditor gets no lockedProjectId,
            so it falls back to its own open project picker instead of one
            fixed objective — there's no single project to lock to here.
            Unlike viewOperation's read-only modal, this one has real data
            entry across six sections — a backdrop click used to discard it
            all instantly with no confirmation, which read as "the screen
            refreshed and lost my data" (Flordeliz, 2026-11-20). Only the ×
            or Cancel button closes this one now. */}
        {showAddSubtask && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4">
            <div
              className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-xl border border-sand bg-white p-5 shadow-lg space-y-3"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-bold text-espresso">Add Subtask</h3>
                <button
                  onClick={() => { setAddFormKey((k) => k + 1); setShowAddSubtask(false); }}
                  className="text-bark hover:text-espresso text-xl leading-none cursor-pointer shrink-0"
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
              {!isClient && (
              <div className="flex items-center gap-1 rounded-lg border border-sand bg-parchment/40 p-1 w-fit">
                {([["time_based", "Time-based"], ["output_based", "Output-based"]] as const).map(([m, label]) => (
                  <button key={m} type="button" onClick={() => setAddSubtaskMode(m)}
                    className={`rounded-md px-3 py-1 text-[11px] font-semibold transition-colors ${addSubtaskMode === m ? "bg-white text-espresso shadow-sm" : "text-walnut hover:text-espresso"}`}>
                    {label}
                  </button>
                ))}
              </div>
              )}
              <TaskEditor
                key={`end-${addFormKey}-${addSubtaskMode}`}
                mode={isClient ? "time_based" : addSubtaskMode}
                editingTaskId={null}
                initialTask={{ account: selectedProject?.account ?? null }}
                currentUserId={currentUserId}
                isAdminOrManager={isAdmin || isClient}
                teamMembers={activeProfiles}
                lockedProjectId={selectedProject?.id}
                onCancel={() => { setAddFormKey((k) => k + 1); setShowAddSubtask(false); }}
                onSaved={() => { handleSubtaskCreated(); showToast("success", "Subtask added"); setShowAddSubtask(false); setDashboardRefresh((k) => k + 1); }}
              />
            </div>
          </div>
        )}
        </>
        )}
      </div>
    );
  };

  // The full Add-Subtask form (TaskEditor), pulled out so the scoped dashboard
  // view can offer real subtask creation (category, assignee, detail, …) rather
  // than the dashboard's name-only quick-add.
  const renderAddSubtaskForm = () => {
    if (!selectedProject) return null;
    return (
      <div className="rounded-xl border border-sand bg-white p-4 shadow-sm space-y-3">
        <div className="flex items-center justify-between">
          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Add Subtask</p>
          <button
            onClick={() => setShowAddSubtask((v) => !v)}
            className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-sage text-white hover:bg-sage/90 transition-colors"
          >
            {showAddSubtask ? "Cancel" : "+ Add Subtask"}
          </button>
        </div>
        {showAddSubtask && (
          <>
            {!isClient && (
            <div className="flex items-center gap-1 rounded-lg border border-sand bg-parchment/40 p-1 w-fit">
              {([
                ["time_based", "Time-based"],
                ["output_based", "Output-based"],
              ] as const).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setAddSubtaskMode(m)}
                  className={`rounded-md px-3 py-1 text-[11px] font-semibold transition-colors ${
                    addSubtaskMode === m ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            )}
            <TaskEditor
              key={`${addFormKey}-${addSubtaskMode}`}
              mode={isClient ? "time_based" : addSubtaskMode}
              editingTaskId={null}
              initialTask={{ account: selectedProject.account ?? null }}
              currentUserId={currentUserId}
              isAdminOrManager={isAdmin || isClient}
              teamMembers={activeProfiles}
              lockedProjectId={selectedProject.id}
              onCancel={() => { setAddFormKey((k) => k + 1); setShowAddSubtask(false); }}
              onSaved={() => {
                if (addSubtaskMode === "output_based" && selectedProject) {
                  void fetchOutputSubtasks(selectedProject.id);
                } else {
                  handleSubtaskCreated();
                }
                showToast("success", "Subtask added");
                setShowAddSubtask(false);
                setDashboardRefresh((k) => k + 1);
              }}
            />
          </>
        )}
      </div>
    );
  };

  const templateEditor = openTemplate ? (
    <RecurringTemplatePanel
      key={openTemplate.id}
      template={openTemplate}
      currentUserId={currentUserId}
      teamMembers={activeProfiles.map((p) => ({
        id: p.id,
        full_name: p.full_name ?? "",
        username: p.username ?? "",
      }))}
      isAdminOrManager={isAdmin}
      onCancel={() => setOpenTemplate(null)}
      onSaved={() => {
        setOpenTemplate(null);
        if (selectedProject) void fetchRecurringForProject(selectedProject.id);
      }}
    />
  ) : null;

  // Linking a task to this Operation usually happens somewhere else — the
  // Assignment page, the calendar, another tab — so the subtask list is stale
  // the moment you come back to it. Refetch on return rather than making
  // someone reload the page to see work they just linked here.
  useEffect(() => {
    if (!selectedProject) return;
    const projectId = selectedProject.id;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      void fetchSubtasks(projectId);
      void fetchOutputSubtasks(projectId);
      void fetchRecurringForProject(projectId);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [selectedProject, fetchSubtasks, fetchOutputSubtasks, fetchRecurringForProject]);

  // Board View is a full-width takeover (Figma correction) — sidebar and the
  // Objective details/Where They Are panel hide entirely while it's active.
  const isBoardTakeover = Boolean(selectedProject) && !showCreate && subtaskView === "board";

  return (
    <div className="space-y-4">
      {templateEditor}
      {!isBoardTakeover && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div>
              <button
                type="button"
                onClick={() => { setSelectedProject(null); setShowCreate(false); }}
                title={`Back to the ${kindLabel.toLowerCase()} overview`}
                className="group inline-flex items-center gap-1.5 cursor-pointer"
              >
                <svg className="h-4 w-4 text-bark group-hover:text-terracotta transition-colors" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" />
                  <rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" />
                </svg>
                <span className="text-sm font-bold text-espresso group-hover:text-terracotta underline decoration-dotted decoration-stone/50 underline-offset-4 group-hover:decoration-terracotta transition-colors">
                  My {kindLabel}s
                </span>
              </button>
              <p className="text-xs text-stone">
                {kind === "objective"
                  ? "Nest goals and projects, then add subtasks assigned to VAs."
                  : "Recurring, day-to-day work — optionally linked to the Objective it supports."}
              </p>
            </div>
            <button
              onClick={() => openCreateForm("")}
              className="inline-flex items-center gap-2 rounded-lg bg-terracotta px-4 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840]"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              New {kindLabel}
            </button>
          </div>
          <input
            value={listSearch}
            onChange={(e) => setListSearch(e.target.value)}
            placeholder={`Search ${kindLabel.toLowerCase()}s…`}
            className="w-full max-w-xs rounded-lg border border-sand px-3 py-1.5 text-[12px] text-espresso outline-none focus:border-terracotta bg-white"
          />
        </div>
      )}

      {selectedProject && subtaskView === "board" && !showCreate ? (
        /* ── Board View full-width takeover (Figma correction): sidebar and the
             Objective details/Where They Are panel hide entirely; just a back
             button + the board at full width. ──────────────────────────────── */
        <div className="space-y-4">
          <button
            onClick={() => setSubtaskView("checklist")}
            className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-espresso hover:text-terracotta transition-colors cursor-pointer"
          >
            <span aria-hidden="true">←</span> {selectedProject.name}
          </button>
          {renderSubtasksCard()}
        </div>
      ) : (
      <div className="flex gap-4 items-start">
        {/* ── Left panel: project tree ─────────────────────────────────────────── */}
        <div className="w-72 shrink-0 space-y-2">
          {loading ? (
            <div className="rounded-xl border border-sand bg-white p-4 text-center text-xs text-stone">
              Loading {kindLabel.toLowerCase()}s...
            </div>
          ) : rootProjects.length === 0 && !showCreate ? (
            <div className="rounded-xl border border-sand bg-white p-6 text-center">
              <p className="text-sm font-medium text-espresso">No {kindLabel.toLowerCase()}s yet</p>
              <p className="mt-1 text-xs text-stone">Click &ldquo;New {kindLabel}&rdquo; to get started.</p>
            </div>
          ) : (
            <div className="rounded-xl border border-sand bg-white overflow-hidden shadow-sm divide-y divide-sand">
              {displayRoots.map((project) => renderNode(project, 0))}
            </div>
          )}
        </div>

        {/* ── Right panel ─────────────────────────────────────────────────────── */}
        <div className="flex-1 min-w-0">
          {/* Create project form */}
          {showCreate && (
            <div className="rounded-xl border border-sand bg-white p-5 shadow-sm space-y-4">
              <h4 className="text-[13px] font-bold text-espresso">New {kindLabel}</h4>
              {createParentId && (
                <p className="text-[11px] text-stone">
                  Nested under: <span className="font-semibold text-espresso">{projects.find((p) => p.id === createParentId)?.name}</span>{" "}
                  <button onClick={() => setCreateParentId("")} className="text-terracotta hover:underline cursor-pointer">
                    (make top-level)
                  </button>
                </p>
              )}

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  {kindLabel} Name
                </label>
                <input
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  placeholder={`${kindLabel} name`}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Start Date
                  </label>
                  <input
                    type="date"
                    value={createStartDate}
                    onChange={(e) => setCreateStartDate(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Status
                  </label>
                  <select
                    value={createProjectStatus}
                    onChange={(e) => setCreateProjectStatus(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  >
                    {PROJECT_STATUS_OPTIONS.map((s) => (
                      <option key={s.value} value={s.value}>{s.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {kind === "objective" && (
                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Target Date
                  </label>
                  <input
                    type="date"
                    value={createTargetDate}
                    onChange={(e) => setCreateTargetDate(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  />
                </div>
              )}

              {kind === "operation" && (
                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Supports Objective
                  </label>
                  <select
                    value={createLinkedObjectiveId}
                    onChange={(e) => setCreateLinkedObjectiveId(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  >
                    <option value="">— None —</option>
                    {toHierOptions(objectiveOptions).map((o) => (
                      <option key={o.id} value={o.id}>{o.label}</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  Account
                </label>
                <select
                  value={createAccount}
                  onChange={(e) => setCreateAccount(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                >
                  <option value="">Select account...</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.name}>
                      {account.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  Description
                </label>
                <textarea
                  value={createDescription}
                  onChange={(e) => setCreateDescription(e.target.value)}
                  placeholder="Optional description"
                  rows={3}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  Details
                </label>
                <textarea
                  value={createDetails}
                  onChange={(e) => setCreateDetails(e.target.value)}
                  placeholder="Optional details"
                  rows={4}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  Notes
                </label>
                <textarea
                  value={createNotes}
                  onChange={(e) => setCreateNotes(e.target.value)}
                  placeholder="Optional notes"
                  rows={4}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                  Assign VAs
                </label>
                <div className="flex flex-wrap gap-3 rounded-lg border border-sand bg-white px-3 py-2">
                  {activeProfiles.map((p) => (
                    <label key={p.id} className="flex items-center gap-1.5 text-[12px] text-espresso">
                      <input
                        type="checkbox"
                        checked={createVaIds.includes(p.id)}
                        onChange={(e) => {
                          setCreateVaIds((prev) =>
                            e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id)
                          );
                        }}
                      />
                      {profileLabel(p)}
                    </label>
                  ))}
                </div>
              </div>

              {createError && (
                <p className="text-[12px] text-red-600">{createError}</p>
              )}

              <div className="flex items-center gap-2">
                <button
                  onClick={() => void handleCreateProject()}
                  disabled={creating}
                  className="px-4 py-2 rounded-lg bg-sage text-white text-[13px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                >
                  {creating ? "Creating..." : `Create ${kindLabel}`}
                </button>
                <button
                  onClick={() => { setShowCreate(false); setCreateError(null); setCreateParentId(""); }}
                  className="px-4 py-2 rounded-lg text-[13px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Selected project detail */}
          {selectedProject && !showCreate && (
            <div className="space-y-4">
              {/* Where They Are card — always shown for a selected objective so
                  every one has an Overall Progress bar, even at 0 of 0. */}
              {(() => {
                const pct = projectProgress.total > 0
                  ? Math.round((projectProgress.completed / projectProgress.total) * 100)
                  : 0;
                const people = involvedProfiles(visibleSubtasks, activeProfiles);
                return (
                <div className="rounded-xl border border-sand bg-white p-5 shadow-sm space-y-3">
                  {/* Whole-project total — always visible, not part of the
                      collapsible section below. This is the number someone
                      wants at a glance; the per-VA breakdown is the detail
                      they open up only when they want it. */}
                    <div className={`space-y-1.5 ${vaProgress.length > 0 ? "pb-3 border-b border-sand" : ""}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-bold text-espresso">Overall Progress</span>
                        <span className="text-[11px] font-semibold text-walnut shrink-0">
                          {projectProgress.completed} of {projectProgress.total} completed · {pct}%
                        </span>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-parchment">
                        <div
                          className="h-full rounded-full bg-sage transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      {/* Who's on this objective — the same profile pics the
                          subtasks show, clustered under the bar. */}
                      {people.length > 0 && (
                        <div className="flex items-center gap-2 pt-0.5">
                          <AvatarCluster profiles={people} />
                          <span className="text-[10px] text-stone">{people.length === 1 ? "1 person" : `${people.length} people`}</span>
                        </div>
                      )}
                    </div>
                  {vaProgress.length > 0 && (<>

                  {/* Per-VA breakdown — collapsed by default to save space,
                      same chevron-toggle pattern as Assignment's Unassigned
                      Tasks section. */}
                  <button
                    type="button"
                    onClick={() => setShowVaProgress((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2"
                  >
                    <h4 className="text-xs font-bold text-espresso uppercase tracking-wide">Where They Are</h4>
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-sand text-bark transition-colors hover:bg-parchment">
                      <svg className={`h-3.5 w-3.5 transition-transform ${showVaProgress ? "rotate-180" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <path d="M6 9l6 6 6-6" />
                      </svg>
                    </span>
                  </button>

                  {showVaProgress && (
                    <div className="space-y-3">
                      {vaProgress.map(({ vaId, name, total, completed }) => {
                        const pct = Math.round((completed / total) * 100);
                        return (
                          <div key={vaId} className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12px] font-semibold text-espresso truncate">{name}</span>
                              <span className="text-[11px] text-walnut shrink-0">
                                {completed} of {total} completed · {pct}%
                              </span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-parchment">
                              <div className="h-full rounded-full bg-sage transition-all" style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  </>)}
                </div>
                );
              })()}

              {/* Breadcrumb — back to the overview and up the parent chain. */}
              {(() => {
                const projById = new Map(projects.map((p) => [p.id, p]));
                const chain: Project[] = [];
                let pid = selectedProject.parent_project_id;
                while (pid) { const p = projById.get(pid); if (!p) break; chain.unshift(p); pid = p.parent_project_id; }
                return (
                  <div className="flex items-center gap-1 text-[11px] text-bark flex-wrap">
                    <button type="button" onClick={() => { setSelectedProject(null); setShowCreate(false); }} className="font-semibold hover:text-espresso transition-colors">All {kindLabel}s</button>
                    {chain.map((a) => (
                      <React.Fragment key={a.id}>
                        <span aria-hidden>›</span>
                        <button type="button" onClick={() => handleSelectProject(a)} className="hover:text-espresso transition-colors truncate max-w-[160px]">{a.name}</button>
                      </React.Fragment>
                    ))}
                    <span aria-hidden>›</span>
                    <span className="text-espresso font-semibold truncate max-w-[200px]">{selectedProject.name}</span>
                  </div>
                );
              })()}

              {/* Objective name + lighter default view (Figma reference) — Details
                  form is opened on demand instead of shown by default. */}
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <h3 className="text-base font-bold text-espresso truncate">{selectedProject.name}</h3>
                <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border shrink-0 ${
                  selectedProject.is_active
                    ? "bg-sage-soft text-sage border-sage/20"
                    : "bg-stone/10 text-stone border-stone/20"
                }`}>
                  {selectedProject.is_active ? "Active" : "Inactive"}
                </span>
                {timeSummary?.projectId === selectedProject.id && (
                  <button
                    type="button"
                    onClick={() => setShowTimeBreakdown((v) => !v)}
                    className="text-[10px] font-semibold px-2 py-[2px] rounded-full border shrink-0 bg-slate-blue-soft text-slate-blue border-slate-blue/20 hover:bg-slate-blue/20 transition-colors"
                    title="Time tracked on this and its sub-items"
                  >
                    {timeSummary.totalMs > 0 ? `${formatDuration(timeSummary.totalMs)} logged` : "No time logged"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void copyObjectiveLink(selectedProject)}
                  className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors shrink-0"
                >
                  Copy link
                </button>
              </div>

              {showTimeBreakdown && timeSummary?.projectId === selectedProject.id && (
                <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Time logged</h3>
                    <span className="text-[11px] font-semibold text-espresso">{formatDuration(timeSummary.totalMs)}</span>
                  </div>
                  {timeSummary.byTask.length === 0 ? (
                    <p className="text-[11px] text-stone">No time tracked on this {kindLabel.toLowerCase()} yet.</p>
                  ) : (
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-1">
                        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">By task</p>
                        {timeSummary.byTask.map((t) => (
                          <div key={t.taskId} className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="text-espresso truncate">{t.name}</span>
                            <span className="text-bark shrink-0">{formatDuration(t.ms)}</span>
                          </div>
                        ))}
                      </div>
                      {timeSummary.byPerson && (
                        <div className="space-y-1">
                          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">By person</p>
                          {timeSummary.byPerson.map((p) => (
                            <div key={p.userId} className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="text-espresso truncate">{p.name}</span>
                              <span className="text-bark shrink-0">{formatDuration(p.ms)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Tabs — one shared box for everything inside a project. */}
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-sand bg-parchment/40 p-1">
                {([
                  ["board", "Message Board"],
                  ["details", `${kindLabel} Details`],
                  ["subtasks", "Subtasks"],
                  ["todos", "To-Do List"],
                  ["overview", `Sub-${kindLabel.toLowerCase()}s`],
                  ["docs", "Assets"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => { setScopedTab(key); if (key === "details") setShowDetails(false); }}
                    className={`rounded-md px-3 py-1.5 text-[12px] font-semibold transition-colors ${
                      scopedTab === key ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Details tab content */}
              <div className={scopedTab === "details" ? "rounded-xl border border-sand bg-white p-5 shadow-sm space-y-4 h-[560px] overflow-y-auto" : "hidden"}>
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-[13px] font-bold text-espresso">{kindLabel} Details</h4>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setShowDetails((v) => !v)}
                      className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-sage text-white hover:bg-sage/90 transition-colors"
                    >
                      {showDetails ? "View" : "Edit"}
                    </button>
                    <button
                      onClick={() => void handleToggleActive(selectedProject)}
                      className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                    >
                      {selectedProject.is_active ? "Deactivate" : "Activate"}
                    </button>
                    {isAdmin && (
                      <button
                        onClick={() => void handleDeleteProject(selectedProject)}
                        className="px-3 py-1 rounded-lg text-[11px] font-semibold border border-red-200 text-red-600 hover:border-red-400 transition-colors"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                {!showDetails && (
                  <div className="rounded-lg border border-sand overflow-hidden text-[12px]">
                    {([
                      ["Name", selectedProject.name],
                      ["Status", PROJECT_STATUS_BY_VALUE.get(selectedProject.status ?? "")?.label ?? selectedProject.status],
                      ["Active", selectedProject.is_active ? "Active" : "Inactive"],
                      ["Account", selectedProject.account],
                      ["Start Date", selectedProject.start_date ? formatDate(selectedProject.start_date) : null],
                      ...((kind === "objective" ? [
                        ["Target Date", selectedProject.target_date ? formatDate(selectedProject.target_date) : null],
                        ["Nested Under", selectedProject.parent_project_id ? (projects.find((p) => p.id === selectedProject.parent_project_id)?.name ?? null) : "Top-level"],
                      ] : []) as [string, string | null][]),
                      ...((kind === "operation" ? [
                        ["Supports Objective", selectedProject.linked_objective_id ? (objectiveNameById.get(selectedProject.linked_objective_id) ?? null) : null],
                      ] : []) as [string, string | null][]),
                      ["Description", selectedProject.description],
                      ["Details", selectedProject.details],
                      ["Notes", selectedProject.notes],
                      ["Staff Involved", editVaIds.length > 0 ? editVaIds.map((id) => { const p = activeProfiles.find((a) => a.id === id); return p ? profileLabel(p) : null; }).filter(Boolean).join(", ") : null],
                      ["Created", selectedProject.created_at ? formatDate(selectedProject.created_at) : null],
                    ] as [string, string | null | undefined][])
                      .map(([label, value]) => (
                        <div key={label} className="flex border-b border-sand/60 last:border-0">
                          <div className="w-32 shrink-0 bg-parchment/40 px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-walnut">{label}</div>
                          <div className={`flex-1 px-3 py-2 whitespace-pre-wrap ${value ? "text-espresso" : "text-stone/50"}`}>{value || "--"}</div>
                        </div>
                      ))}
                  </div>
                )}

                {/* Internal notes, each optionally shared with the client (MF05). */}
                {!showDetails && <ProjectNotesPanel projectId={selectedProject.id} isClient={isClient} />}

                {showDetails && (
                <>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    {kindLabel} Name
                  </label>
                  <input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      Start Date
                    </label>
                    <input
                      type="date"
                      value={editStartDate}
                      onChange={(e) => setEditStartDate(e.target.value)}
                      className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      Status
                    </label>
                    <select
                      value={editProjectStatus}
                      onChange={(e) => setEditProjectStatus(e.target.value)}
                      className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                    >
                      {PROJECT_STATUS_OPTIONS.map((s) => (
                        <option key={s.value} value={s.value}>{s.label}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {kind === "objective" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      Target Date
                    </label>
                    <input
                      type="date"
                      value={editTargetDate}
                      onChange={(e) => setEditTargetDate(e.target.value)}
                      className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                    />
                  </div>
                )}

                {kind === "objective" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      Nested Under
                    </label>
                    <select
                      value={editParentId}
                      onChange={(e) => setEditParentId(e.target.value)}
                      className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                    >
                      <option value="">— Top-level —</option>
                      {toHierOptions(nestableParentOptions).map((o) => (
                        <option key={o.id} value={o.id}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                )}

                {kind === "operation" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                      Supports Objective
                    </label>
                    <select
                      value={editLinkedObjectiveId}
                      onChange={(e) => setEditLinkedObjectiveId(e.target.value)}
                      className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                    >
                      <option value="">— None —</option>
                      {objectiveOptions.map((o) => (
                        <option key={o.id} value={o.id}>{o.name}</option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Account
                  </label>
                  <select
                    value={editAccount}
                    onChange={(e) => setEditAccount(e.target.value)}
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white"
                  >
                    <option value="">Select account...</option>
                    {accounts.map((account) => (
                      <option key={account.id} value={account.name}>
                        {account.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Description
                  </label>
                  <textarea
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    rows={3}
                    placeholder="Optional description"
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Details
                  </label>
                  <textarea
                    value={editDetails}
                    onChange={(e) => setEditDetails(e.target.value)}
                    rows={4}
                    placeholder="Optional details"
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Notes
                  </label>
                  <textarea
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    rows={4}
                    placeholder="Optional notes"
                    className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] outline-none focus:border-terracotta bg-white resize-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-walnut">
                    Assigned VAs
                  </label>
                  <div className="flex flex-wrap gap-3 rounded-lg border border-sand bg-white px-3 py-2">
                    {activeProfiles.map((p) => (
                      <label key={p.id} className="flex items-center gap-1.5 text-[12px] text-espresso">
                        <input
                          type="checkbox"
                          checked={editVaIds.includes(p.id)}
                          onChange={(e) => {
                            setEditVaIds((prev) =>
                              e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id)
                            );
                          }}
                        />
                        {profileLabel(p)}
                      </label>
                    ))}
                  </div>
                </div>

                {editNotice && (
                  <div className={`rounded-lg border px-3 py-2 text-[12px] ${
                    editNotice.type === "success"
                      ? "border-sage-soft bg-sage-soft text-sage"
                      : "border-red-200 bg-red-50 text-red-600"
                  }`}>
                    {editNotice.text}
                  </div>
                )}

                <button
                  onClick={() => void handleSaveEdit()}
                  disabled={savingEdit}
                  className="px-4 py-2 rounded-lg bg-sage text-white text-[13px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                >
                  {savingEdit ? "Saving..." : "Save Changes"}
                </button>
                </>
                )}
              </div>

              {/* Subtasks tab — the operation's OWN subtasks: the original card
                  with List View / Board View + Edit + Create. */}
              {scopedTab === "subtasks" && renderSubtasksCard()}

              {/* Message Board / Checklist / Sub-items / Docs via the dashboard.
                  The Checklist is the checkbox list (this project + all children)
                  in a fixed-height box with collapsed groups + pagination. */}
              <div className={(scopedTab === "board" || scopedTab === "overview" || scopedTab === "docs" || scopedTab === "todos") ? "" : "hidden"}>
                <ObjectiveOverview
            currentUserId={currentUserId}
            isAdmin={isAdmin}
            isClient={isClient}
                  projects={projects}
                  onSelect={handleSelectProject}
                  scopeId={selectedProject.id}
                  kindLabel={kindLabel as "Objective" | "Operation"}
                  refreshSignal={dashboardRefresh}
                  showOnly={scopedTab === "overview" ? "overview" : scopedTab === "docs" ? "docs" : scopedTab === "todos" ? "todos" : "board"}
                  onEditProject={(p) => { handleSelectProject(p); setScopedTab("details"); setShowDetails(true); }}
                />
              </div>
            </div>
          )}

          {/* Nothing selected: the dashboard overview, tab-based (one big box)
              rather than a 4-card grid so each section has room. */}
          {!selectedProject && !showCreate && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-sand bg-parchment/40 p-1">
                {([
                  ["board", "Message Board"],
                  ["overview", `${kindLabel} Overview`],
                  ["subtasks", "Subtasks"],
                  ["todos", "To-Do List"],
                  ["docs", "Assets"],
                  ["progress", "Progress"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setLandingTab(key)}
                    className={`rounded-md px-3 py-1.5 text-[12px] font-semibold transition-colors ${
                      landingTab === key ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {landingTab === "subtasks" ? (
                // Same Checklist/List View/Board View card the single-objective
                // page uses (renderSubtasksCard), scoped to every objective of
                // this kind instead of one branch — see fetchSubtasks/
                // fetchOutputSubtasks's null-projectId case above.
                renderSubtasksCard()
              ) : landingTab === "progress" ? (
                // Every objective/operation of this kind with its whole-subtree
                // progress bar + the people on it, all in one place.
                <div className="rounded-xl border border-sand bg-white p-5 shadow-sm space-y-4">
                  <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">All {kindLabel} Progress</h3>
                  {subtasksLoading ? (
                    <p className="text-[12px] text-stone">Loading…</p>
                  ) : projects.length === 0 ? (
                    <p className="text-[12px] text-walnut">No {kindLabel.toLowerCase()}s yet.</p>
                  ) : (
                    <div className="space-y-4">
                      {projects.map((p) => {
                        const pr = landingProgress.get(p.id) ?? { total: 0, completed: 0, people: [] as MiniProfile[] };
                        const pct = pr.total > 0 ? Math.round((pr.completed / pr.total) * 100) : 0;
                        return (
                          <div key={p.id} className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => handleSelectProject(p)}
                                className="min-w-0 flex-1 text-left text-[13px] font-semibold text-espresso hover:text-terracotta transition-colors truncate"
                              >
                                {p.name}
                              </button>
                              <span className="text-[11px] font-semibold text-walnut shrink-0">{pr.completed} of {pr.total} · {pct}%</span>
                            </div>
                            <div className="h-2.5 w-full overflow-hidden rounded-full bg-parchment">
                              <div className="h-full rounded-full bg-sage transition-all" style={{ width: `${pct}%` }} />
                            </div>
                            {pr.people.length > 0 && (
                              <div className="pt-0.5"><AvatarCluster profiles={pr.people} /></div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <ObjectiveOverview
                  currentUserId={currentUserId}
                  isAdmin={isAdmin}
                  isClient={isClient}
                  projects={projects}
                  onSelect={handleSelectProject}
                  kindLabel={kindLabel as "Objective" | "Operation"}
                  showOnly={landingTab}
                  onEditProject={(p) => { handleSelectProject(p); setScopedTab("details"); setShowDetails(true); }}
                />
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {viewOperation && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4"
          onClick={() => setViewOperation(null)}
        >
          <div
            className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-xl border border-sand bg-white p-5 shadow-lg space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-slate-blue-soft text-slate-blue border-slate-blue/20 shrink-0">
                  Operation
                </span>
                <h3 className="text-sm font-bold text-espresso">{viewOperation.name}</h3>
              </div>
              <button
                onClick={() => setViewOperation(null)}
                className="text-bark hover:text-espresso text-xl leading-none cursor-pointer shrink-0"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <p className="text-[11px] text-stone">Read-only — edit this operation in the Operations tab.</p>

            <div className="flex flex-wrap gap-1.5">
              {viewOperation.status && PROJECT_STATUS_BY_VALUE.has(viewOperation.status) && (
                <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${PROJECT_STATUS_BY_VALUE.get(viewOperation.status)!.cls}`}>
                  {PROJECT_STATUS_BY_VALUE.get(viewOperation.status)!.label}
                </span>
              )}
              {viewOperation.account && (
                <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-parchment text-walnut border-sand">
                  {viewOperation.account}
                </span>
              )}
              {viewOperation.start_date && (
                <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-parchment text-walnut border-sand">
                  Start: {formatDate(viewOperation.start_date)}
                </span>
              )}
              {viewOperation.target_date && (
                <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-terracotta-soft text-terracotta border-terracotta/20">
                  Target: {formatDate(viewOperation.target_date)}
                </span>
              )}
            </div>

            {[
              { label: "Description", value: viewOperation.description },
              { label: "Details", value: viewOperation.details },
              { label: "Notes", value: viewOperation.notes },
            ].some((f) => f.value) ? (
              [
                { label: "Description", value: viewOperation.description },
                { label: "Details", value: viewOperation.details },
                { label: "Notes", value: viewOperation.notes },
              ].map((f) => f.value && (
                <div key={f.label}>
                  <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-walnut">{f.label}</p>
                  <p className="text-[13px] text-espresso whitespace-pre-wrap">{f.value}</p>
                </div>
              ))
            ) : (
              <p className="text-[12px] text-stone italic">No details added to this operation yet.</p>
            )}

            <div className="border-t border-sand pt-3">
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-walnut">
                Subtasks{visibleViewOperationSubtasks.length > 0 ? ` (${visibleViewOperationSubtasks.length})` : ""}
              </p>
              {viewOperationSubtasksLoading ? (
                <p className="text-[12px] text-stone">Loading…</p>
              ) : visibleViewOperationSubtasks.length === 0 ? (
                <p className="text-[12px] text-stone italic">No subtasks.</p>
              ) : (
                <div className="space-y-1.5">
                  {visibleViewOperationSubtasks.map((st) => (
                    <div key={st.id} className="flex items-start justify-between gap-2 rounded-lg border border-sand bg-cream px-3 py-2">
                      <span className="text-[12px] text-espresso leading-tight">{st.task_name}</span>
                      <StatusBadge status={shownStatus(st)} paidManually={st.paid_manually ?? false} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
