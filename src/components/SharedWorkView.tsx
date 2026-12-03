"use client";

import { useEffect, useMemo, useState } from "react";
import { BOARD_COLUMNS, COLUMN_ACCENT_TEXT, columnForStatus } from "@/lib/subtaskStatusColumns";

// Read-only external copy of the in-app Subtask Checklist (VAProjectsTab +
// ObjectiveOverview + SubtaskBoardView): same Checklist / List View / Board
// View toggle, status chips, member dropdown, title colours and board
// columns — with every edit control left out. Class strings are lifted from
// those files; keep them in step if the in-app look changes.

export interface SharedProject {
  id: string;
  name: string;
  account: string | null;
  kind: "objective" | "operation";
  status: string;
  is_active: boolean;
  target_date: string | null;
  start_date: string | null;
  parent_project_id: string | null;
  linked_objective_id: string | null;
}

export interface SharedSubtask {
  key: string;
  name: string;
  /** Client detail — the in-app checklist's title, falling back to name. */
  detail: string | null;
  status: string;
  account: string | null;
  project: string | null;
  projectId: string;
  startDate: string | null;
  dueDate: string | null;
  recurring: boolean;
  vaIds: string[];
}

export interface SharedPerson {
  name: string;
  avatar: string | null;
}

interface Props {
  projects: SharedProject[];
  subtasks: SharedSubtask[];
  people: Record<string, SharedPerson>;
  initialFilters: Record<string, string>;
}

// ── Same values as VAProjectsTab / ObjectiveOverview ──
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
const DONE = new Set(["completed", "approved", "paid"]);
const TICKED = new Set(["completed", "paid"]);
const NOT_STARTED = new Set(["pending", "unassigned", "on_queue"]);

type SubFilter = "pending" | "in_progress" | "submitted" | "revision" | "approved" | "completed" | "past_due" | "delayed_start" | "unclaimed";
const SUB_FILTERS: { key: SubFilter; label: string }[] = [
  { key: "pending", label: "Pending" },
  { key: "in_progress", label: "In Progress" },
  { key: "submitted", label: "Submitted" },
  { key: "revision", label: "Revision" },
  { key: "approved", label: "Approved" },
  { key: "completed", label: "Completed" },
  { key: "past_due", label: "Past Due" },
  { key: "delayed_start", label: "Delayed Start" },
  { key: "unclaimed", label: "Unclaimed" },
];
const SUB_FILTER_KEYS = new Set<string>(SUB_FILTERS.map((f) => f.key));

function matchesSubFilter(t: SharedSubtask, f: SubFilter, today: string): boolean {
  const s = t.status;
  switch (f) {
    // Covers on queue / unassigned too — the not-yet-started statuses.
    case "pending": return NOT_STARTED.has(s);
    case "in_progress": return s === "in_progress";
    case "submitted": return s === "submitted";
    case "revision": return s === "revision_needed" || s === "reviewing";
    case "approved": return s === "approved";
    case "completed": return s === "completed";
    case "past_due": return Boolean(t.dueDate) && t.dueDate! < today && !DONE.has(s);
    case "delayed_start": return Boolean(t.startDate) && t.startDate! < today && NOT_STARTED.has(s);
    case "unclaimed": return t.vaIds.length === 0;
  }
}

function titleColor(t: SharedSubtask, today: string): string {
  const s = t.status;
  if (s === "completed" || s === "paid" || s === "approved") return "text-sage";
  if (t.dueDate && t.dueDate < today && !DONE.has(s)) return "text-terracotta";
  if (t.startDate && t.startDate < today && NOT_STARTED.has(s)) return "text-clay-rose";
  if (s === "in_progress" || s === "submitted" || s === "reviewing") return "text-amber";
  if (NOT_STARTED.has(s)) return "text-stone";
  return "text-espresso";
}

const easternToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function initialsOf(name: string) {
  return name.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
}

function Avatar({ person }: { person: SharedPerson }) {
  return person.avatar ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={person.avatar} alt={person.name} title={person.name} className="h-5 w-5 rounded-full object-cover border border-white" />
  ) : (
    <span title={person.name} className="h-5 w-5 rounded-full bg-slate-blue-soft text-slate-blue text-[9px] font-bold flex items-center justify-center border border-white">
      {initialsOf(person.name)}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`shrink-0 text-[10px] font-semibold px-2 py-[2px] rounded-full border ${STATUS_CLASSES[status] ?? "bg-stone/10 text-stone border-stone/20"}`}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

function RecurringIcon() {
  return (
    <span title="Recurring" className="shrink-0 text-slate-blue" aria-label="Recurring">
      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M17 2l4 4-4 4" /><path d="M3 11v-1a4 4 0 0 1 4-4h14" />
        <path d="M7 22l-4-4 4-4" /><path d="M21 13v1a4 4 0 0 1-4 4H3" />
      </svg>
    </span>
  );
}

const FILTER_KEYS = ["type", "obj", "account", "project", "q", "archived", "va", "st", "view"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
type Filters = Record<FilterKey, string>;
type View = "checklist" | "list" | "board";

export default function SharedWorkView({ projects, subtasks, people, initialFilters }: Props) {
  const [filters, setFilters] = useState<Filters>(() => {
    const f = {} as Filters;
    for (const k of FILTER_KEYS) f[k] = initialFilters[k] ?? "";
    return f;
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const today = easternToday();

  // Keep the URL in step with the filters, so a filtered view can be
  // bookmarked or passed on as-is.
  useEffect(() => {
    const url = new URL(window.location.href);
    for (const k of FILTER_KEYS) {
      if (filters[k]) url.searchParams.set(k, filters[k]);
      else url.searchParams.delete(k);
    }
    window.history.replaceState(null, "", url.toString());
  }, [filters]);

  const set = (k: FilterKey, v: string) => setFilters((prev) => ({ ...prev, [k]: v }));
  const view: View = filters.view === "list" || filters.view === "board" ? filters.view : "checklist";
  const subFilters = useMemo(
    () => new Set(filters.st.split(",").filter((s): s is SubFilter => SUB_FILTER_KEYS.has(s))),
    [filters.st]
  );
  const toggleSubFilter = (key: SubFilter) => {
    const next = new Set(subFilters);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    set("st", [...next].join(","));
  };
  const scopeFilterOn = Boolean(filters.type || filters.obj || filters.account || filters.project || filters.q || filters.archived);

  const byId = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const projectOrder = useMemo(() => new Map(projects.map((p, i) => [p.id, i])), [projects]);

  // A sub-objective with no account of its own belongs to its parent's.
  const effAccount = useMemo(() => {
    const cache = new Map<string, string | null>();
    const resolve = (id: string, depth = 0): string | null => {
      if (cache.has(id)) return cache.get(id)!;
      const p = byId.get(id);
      const acct = p ? p.account || (p.parent_project_id && depth < 20 ? resolve(p.parent_project_id, depth + 1) : null) : null;
      cache.set(id, acct);
      return acct;
    };
    return resolve;
  }, [byId]);

  const isDescendantOf = useMemo(() => {
    return (id: string, ancestor: string): boolean => {
      let cur: string | null = id;
      for (let i = 0; cur && i < 20; i++) {
        if (cur === ancestor) return true;
        cur = byId.get(cur)?.parent_project_id ?? null;
      }
      return false;
    };
  }, [byId]);

  // ── Filter option lists ──
  const accountOptions = useMemo(() => {
    const s = new Set<string>();
    for (const p of projects) if (p.account) s.add(p.account);
    for (const t of subtasks) if (t.account) s.add(t.account);
    return [...s].sort((a, b) => a.localeCompare(b));
  }, [projects, subtasks]);
  const projectTagOptions = useMemo(
    () => [...new Set(subtasks.map((t) => t.project).filter((p): p is string => Boolean(p)))].sort((a, b) => a.localeCompare(b)),
    [subtasks]
  );
  const sortedProjects = useMemo(() => [...projects].sort((a, b) => a.name.localeCompare(b.name)), [projects]);

  // Objectives/operations in scope.
  const included = useMemo(() => {
    const ids = new Set<string>();
    for (const p of projects) {
      if (filters.type && p.kind !== filters.type) continue;
      if (!filters.archived && (!p.is_active || p.status === "archived")) continue;
      if (filters.obj && !isDescendantOf(p.id, filters.obj)) continue;
      ids.add(p.id);
    }
    return ids;
  }, [projects, filters.type, filters.archived, filters.obj, isDescendantOf]);

  // Everything except the status chips and member — the member dropdown
  // offers whoever is on these subtasks.
  const scoped = useMemo(() => {
    const q = filters.q.trim().toLowerCase();
    return subtasks.filter((t) => {
      if (!included.has(t.projectId)) return false;
      if (filters.account && (t.account || effAccount(t.projectId)) !== filters.account) return false;
      if (filters.project && t.project !== filters.project) return false;
      if (q && !`${t.name} ${t.detail ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [subtasks, included, filters.account, filters.project, filters.q, effAccount]);

  const memberOptions = useMemo(() => {
    const ids = new Set(scoped.flatMap((t) => t.vaIds));
    return [...ids].filter((id) => people[id]).map((id) => [id, people[id].name] as const).sort((a, b) => a[1].localeCompare(b[1]));
  }, [scoped, people]);

  const shown = useMemo(
    () =>
      scoped.filter((t) => {
        if (filters.va && !t.vaIds.includes(filters.va)) return false;
        if (subFilters.size > 0 && ![...subFilters].some((f) => matchesSubFilter(t, f, today))) return false;
        return true;
      }),
    [scoped, filters.va, subFilters, today]
  );

  // Checklist groups — one per objective/sub-objective/operation, in the
  // same order the app lists them.
  const groups = useMemo(() => {
    const map = new Map<string, SharedSubtask[]>();
    for (const t of shown) {
      const list = map.get(t.projectId) ?? [];
      list.push(t);
      map.set(t.projectId, list);
    }
    return [...map.entries()].sort((a, b) => (projectOrder.get(a[0]) ?? 0) - (projectOrder.get(b[0]) ?? 0));
  }, [shown, projectOrder]);

  const toggleGroup = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const names = (t: SharedSubtask) => t.vaIds.map((id) => people[id]?.name ?? "Unknown").join(", ");
  const avatars = (t: SharedSubtask) => t.vaIds.map((id) => people[id]).filter((p): p is SharedPerson => Boolean(p));
  const contextLine = (t: SharedSubtask) =>
    `${[t.account || effAccount(t.projectId), t.name, byId.get(t.projectId)?.name].filter(Boolean).join(" · ") || "—"}${t.dueDate ? ` · Due ${formatDate(t.dueDate)}` : ""}`;

  const done = shown.filter((t) => DONE.has(t.status)).length;

  const selectCls = "rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white max-w-[220px]";

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 space-y-5">
      <div>
        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">MinuteFlow</p>
        <h1 className="text-xl font-bold text-espresso">Objectives &amp; Operations</h1>
        <p className="text-[11px] text-stone mt-0.5">
          {shown.length} subtasks · {done} done
        </p>
      </div>

      {/* Scope — which objectives/operations and which subtasks */}
      <div className="flex flex-wrap items-center gap-2">
        <select value={filters.type} onChange={(e) => set("type", e.target.value)} className={selectCls} aria-label="Type">
          <option value="">Objectives &amp; Operations</option>
          <option value="objective">Objectives only</option>
          <option value="operation">Operations only</option>
        </select>
        <select value={filters.obj} onChange={(e) => set("obj", e.target.value)} className={selectCls} aria-label="Objective or operation">
          <option value="">All objectives / operations</option>
          <optgroup label="Objectives">
            {sortedProjects.filter((p) => p.kind === "objective").map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </optgroup>
          <optgroup label="Operations">
            {sortedProjects.filter((p) => p.kind === "operation").map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </optgroup>
        </select>
        <select value={filters.account} onChange={(e) => set("account", e.target.value)} className={selectCls} aria-label="Account">
          <option value="">All accounts</option>
          {accountOptions.map((a) => (
            <option key={a} value={a}>{a}</option>
          ))}
        </select>
        <select value={filters.project} onChange={(e) => set("project", e.target.value)} className={selectCls} aria-label="Project">
          <option value="">All projects</option>
          {projectTagOptions.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
        <input
          value={filters.q}
          onChange={(e) => set("q", e.target.value)}
          placeholder="Search subtasks…"
          className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white placeholder:text-stone w-44"
        />
        <label className="flex items-center gap-1.5 text-[11px] text-walnut">
          <input type="checkbox" className="accent-sage" checked={filters.archived === "1"} onChange={(e) => set("archived", e.target.checked ? "1" : "")} />
          Include inactive / archived
        </label>
        {scopeFilterOn && (
          <button
            type="button"
            onClick={() => setFilters((prev) => ({ ...prev, type: "", obj: "", account: "", project: "", q: "", archived: "" }))}
            className="px-2 py-[3px] rounded-full text-[10px] font-semibold text-bark hover:text-espresso"
          >
            Clear
          </button>
        )}
      </div>

      {/* Subtask Checklist — header + view toggle as in VAProjectsTab */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h4 className="text-xs font-bold text-amber uppercase tracking-wide">Subtask Checklist</h4>
          <div className="flex items-center gap-1">
            {([
              ["checklist", "Checklist", "amber"],
              ["list", "List View", "sage"],
              ["board", "Board View", "sage"],
            ] as const).map(([v, label, accent]) => {
              const active = view === v;
              const cls = active
                ? accent === "amber" ? "bg-amber text-white" : "bg-sage text-white"
                : accent === "amber" ? "bg-amber-soft text-amber hover:bg-amber-soft/70" : "bg-stone/10 text-stone hover:bg-stone/20";
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() => set("view", v === "checklist" ? "" : v)}
                  className={`px-3 py-1 rounded-lg text-[10px] font-semibold transition-colors ${cls}`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-sand bg-white p-4 flex flex-col gap-3">
          {/* Title + status chips + member, as in ObjectiveOverview */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">All Subtasks</h3>
            <div className="flex flex-wrap items-center gap-1">
              {SUB_FILTERS.map(({ key, label }) => {
                const on = subFilters.has(key);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => toggleSubFilter(key)}
                    className={`px-2 py-[3px] rounded-full text-[10px] font-semibold border transition-colors ${
                      on ? "bg-sage text-white border-sage" : "bg-white text-walnut border-sand hover:border-stone"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
              {subFilters.size > 0 && (
                <button
                  type="button"
                  onClick={() => set("st", "")}
                  className="px-2 py-[3px] rounded-full text-[10px] font-semibold text-bark hover:text-espresso"
                >
                  Clear
                </button>
              )}
            </div>
            {memberOptions.length > 0 && (
              <select value={filters.va} onChange={(e) => set("va", e.target.value)} className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white">
                <option value="">All members</option>
                {memberOptions.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
            )}
          </div>

          {shown.length === 0 && view !== "board" ? (
            <p className="text-[12px] text-walnut">{subFilters.size > 0 || filters.va || scopeFilterOn ? "No subtasks match this filter." : "No subtasks yet."}</p>
          ) : view === "checklist" ? (
            <div className="max-h-[70vh] overflow-y-auto space-y-2">
              {groups.map(([pid, list]) => {
                const expanded = !collapsed.has(pid);
                return (
                  <div key={pid} className="rounded-lg border border-sand overflow-hidden">
                    <button
                      type="button"
                      onClick={() => toggleGroup(pid)}
                      className="w-full flex items-center justify-between gap-2 px-2 py-1.5 bg-parchment/50 hover:bg-parchment transition-colors"
                    >
                      <span className="flex items-center gap-1.5 min-w-0 text-[11px] font-bold uppercase tracking-wide text-espresso">
                        <span className="text-bark text-[9px] w-2 shrink-0">{expanded ? "▼" : "▶"}</span>
                        <span className="truncate">{byId.get(pid)?.name ?? "—"}</span>
                      </span>
                      <span className="text-[10px] text-stone shrink-0">{list.length}</span>
                    </button>
                    {expanded && (
                      <div className="p-1.5 divide-y divide-sand/50">
                        {list.map((t) => {
                          const ticked = TICKED.has(t.status);
                          const faces = avatars(t);
                          return (
                            <div key={t.key} className="flex items-center gap-2 py-1.5 px-2">
                              <input
                                type="checkbox"
                                checked={ticked}
                                readOnly
                                disabled
                                aria-label={ticked ? "Completed" : "Not completed"}
                                className="shrink-0 h-4 w-4 accent-sage ring-1 ring-inset ring-stone/40 rounded"
                              />
                              <span className="min-w-0 flex-1">
                                <span className={`flex items-center gap-1 text-[12px] font-semibold ${ticked ? "line-through decoration-stone/60" : ""} ${titleColor(t, today)}`}>
                                  {t.recurring && <RecurringIcon />}
                                  {ticked && <span className="shrink-0 text-sage" aria-label="Completed">✓</span>}
                                  <span className="truncate">{t.detail || t.name}</span>
                                </span>
                                <span className="block text-[10px] text-stone/70 truncate">{contextLine(t)}</span>
                              </span>
                              <StatusBadge status={t.status} />
                              {faces.length > 0 && (
                                <span className="flex -space-x-1.5 shrink-0">
                                  {faces.slice(0, 3).map((p, i) => <Avatar key={i} person={p} />)}
                                  {faces.length > 3 && <span className="text-[10px] text-stone self-center pl-1">+{faces.length - 3}</span>}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : view === "list" ? (
            <div className="space-y-1.5">
              {shown.map((t) => (
                <div key={t.key} className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-sand bg-white hover:bg-cream transition-colors">
                  <StatusBadge status={t.status} />
                  <div className="flex-1 min-w-0 leading-tight">
                    <span className={`flex items-center gap-1 text-[13px] font-semibold truncate ${titleColor(t, today)}`}>
                      {TICKED.has(t.status) && <span className="shrink-0 text-sage" aria-label="Completed">✓</span>}
                      <span className="truncate">{t.detail || t.name}</span>
                    </span>
                    <span className="block text-[10px] text-stone/70 truncate">{contextLine(t)}</span>
                  </div>
                  <span className="text-[11px] text-walnut shrink-0 hidden sm:block">{names(t) || "Unassigned"}</span>
                  {(t.dueDate || t.startDate) && (
                    <span className="text-[11px] text-bark shrink-0 hidden lg:block">
                      {t.dueDate ? `Due ${formatDate(t.dueDate)}` : `Starts ${formatDate(t.startDate)}`}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <div className="flex gap-3 min-w-max items-start">
                {BOARD_COLUMNS.map((col) => {
                  const cards = shown.filter((t) => columnForStatus(t.status)?.key === col.key);
                  return (
                    <div key={col.key} className="w-64 shrink-0 rounded-xl border border-sand bg-parchment p-2.5 space-y-2">
                      <div className="flex items-center justify-between px-0.5">
                        <p className={`text-[11px] font-semibold tracking-wide uppercase ${COLUMN_ACCENT_TEXT[col.key] ?? "text-walnut"}`}>{col.label}</p>
                        <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-stone/10 text-stone border border-stone/20">{cards.length}</span>
                      </div>
                      <div className="space-y-1.5 min-h-[40px] max-h-[65vh] overflow-y-auto">
                        {cards.length === 0 && <p className="text-[11px] text-stone/60 italic px-1 py-2">Nothing here</p>}
                        {cards.map((t) => {
                          const overdue = Boolean(t.dueDate) && t.dueDate! < today && !DONE.has(t.status);
                          return (
                            <div key={t.key} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                              <div className="flex items-start justify-between gap-2">
                                <span className="text-[13px] font-semibold text-espresso leading-tight line-clamp-3 whitespace-pre-wrap">{t.detail || t.name}</span>
                                <StatusBadge status={t.status} />
                              </div>
                              {t.detail && <div className="text-[11px] font-semibold text-walnut">{t.name}</div>}
                              <div className="text-[11px] text-stone/80">{names(t) || "Unassigned"}</div>
                              <div className="flex items-start justify-between gap-2 text-[11px] text-stone/80">
                                <span className="truncate">{byId.get(t.projectId)?.name}</span>
                                {t.dueDate && <span className={`shrink-0 ${overdue ? "font-semibold text-terracotta" : ""}`}>Due {formatDate(t.dueDate)}</span>}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
