"use client";

import React, { useEffect, useMemo, useState } from "react";
import { PROJECT_STATUS_BY_VALUE } from "@/lib/projectStatus";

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
  status: string;
  account: string | null;
  project: string | null;
  projectId: string;
  dueDate: string | null;
  vaIds: string[];
}

interface Props {
  projects: SharedProject[];
  subtasks: SharedSubtask[];
  /** va_id → display name */
  people: Record<string, string>;
  initialFilters: Record<string, string>;
}

// Same badge classes as VAProjectsTab's STATUS_CLASSES.
const STATUS_CLASSES: Record<string, string> = {
  on_queue: "bg-stone/10 text-stone border-stone/20",
  pending: "bg-stone/10 text-stone border-stone/20",
  unassigned: "bg-stone/10 text-stone border-stone/20",
  open: "bg-stone/10 text-stone border-stone/20",
  in_progress: "bg-amber-50 text-amber-500 border-amber-200",
  submitted: "bg-sky-50 text-sky-600 border-sky-200",
  reviewing: "bg-violet-50 text-violet-600 border-violet-200",
  revision_needed: "bg-amber-50 text-amber-600 border-amber-200",
  approved: "bg-emerald-50 text-emerald-600 border-emerald-200",
  completed: "bg-sage-soft text-sage border-sage/20",
  paid: "bg-purple-50 text-purple-600 border-purple-200",
  cancelled: "bg-red-50 text-red-500 border-red-200",
};
const DONE_STATUSES = new Set(["approved", "completed", "paid"]);

const FILTER_KEYS = ["type", "obj", "account", "project", "va", "status", "q", "view", "archived"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
type Filters = Record<FilterKey, string>;

function label(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function fmtDate(d: string | null): string {
  if (!d) return "";
  const date = new Date(`${d.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? d : date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`shrink-0 text-[10px] font-semibold px-2 py-[2px] rounded-full border ${STATUS_CLASSES[status] ?? "bg-stone/10 text-stone border-stone/20"}`}>
      {label(status)}
    </span>
  );
}

function ProjectStatusBadge({ status }: { status: string }) {
  const s = PROJECT_STATUS_BY_VALUE.get(status);
  return (
    <span className={`shrink-0 text-[10px] font-semibold px-2 py-[2px] rounded-full border ${s?.cls ?? "bg-stone/10 text-stone border-stone/20"}`}>
      {s?.label ?? label(status)}
    </span>
  );
}

export default function SharedWorkView({ projects, subtasks, people, initialFilters }: Props) {
  const [filters, setFilters] = useState<Filters>(() => {
    const f = {} as Filters;
    for (const k of FILTER_KEYS) f[k] = initialFilters[k] ?? "";
    return f;
  });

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
  const anyFilter = FILTER_KEYS.some((k) => k !== "view" && filters[k]);

  const byId = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const childrenOf = useMemo(() => {
    const map = new Map<string, SharedProject[]>();
    for (const p of projects) {
      if (!p.parent_project_id || !byId.has(p.parent_project_id)) continue;
      const list = map.get(p.parent_project_id) ?? [];
      list.push(p);
      map.set(p.parent_project_id, list);
    }
    return map;
  }, [projects, byId]);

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
  const vaOptions = useMemo(() => Object.entries(people).sort((a, b) => a[1].localeCompare(b[1])), [people]);
  const statusOptions = useMemo(() => [...new Set(subtasks.map((t) => t.status))].sort(), [subtasks]);
  const sortedProjects = useMemo(() => [...projects].sort((a, b) => a.name.localeCompare(b.name)), [projects]);

  // ── Which objectives/operations are in scope ──
  const included = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) {
      if (filters.type && p.kind !== filters.type) continue;
      if (!filters.archived && (!p.is_active || p.status === "archived")) continue;
      if (filters.obj && !isDescendantOf(p.id, filters.obj)) continue;
      set.add(p.id);
    }
    return set;
  }, [projects, filters.type, filters.archived, filters.obj, isDescendantOf]);

  const subtaskFiltersActive = Boolean(filters.va || filters.project || filters.status || filters.q);

  const filteredSubtasks = useMemo(() => {
    const q = filters.q.trim().toLowerCase();
    return subtasks.filter((t) => {
      if (!included.has(t.projectId)) return false;
      if (filters.account && (t.account || effAccount(t.projectId)) !== filters.account) return false;
      if (filters.project && t.project !== filters.project) return false;
      if (filters.va && !t.vaIds.includes(filters.va)) return false;
      if (filters.status && t.status !== filters.status) return false;
      if (q && !t.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [subtasks, included, filters.account, filters.project, filters.va, filters.status, filters.q, effAccount]);

  const subtasksByProject = useMemo(() => {
    const map = new Map<string, SharedSubtask[]>();
    for (const t of filteredSubtasks) {
      const list = map.get(t.projectId) ?? [];
      list.push(t);
      map.set(t.projectId, list);
    }
    return map;
  }, [filteredSubtasks]);

  // A node shows when it has matching subtasks somewhere in its branch, or —
  // while no subtask-level filter is on — when it matches the account filter
  // itself (so empty objectives still list).
  const visible = useMemo(() => {
    const memo = new Map<string, boolean>();
    const check = (id: string, depth = 0): boolean => {
      if (memo.has(id)) return memo.get(id)!;
      let v = false;
      if (included.has(id)) {
        if ((subtasksByProject.get(id)?.length ?? 0) > 0) v = true;
        else if (depth < 20 && (childrenOf.get(id) ?? []).some((c) => check(c.id, depth + 1))) v = true;
        else if (!subtaskFiltersActive && (!filters.account || effAccount(id) === filters.account)) v = true;
      }
      memo.set(id, v);
      return v;
    };
    return check;
  }, [included, subtasksByProject, childrenOf, subtaskFiltersActive, filters.account, effAccount]);

  const branchSubtasks = (id: string, depth = 0): SharedSubtask[] => [
    ...(subtasksByProject.get(id) ?? []),
    ...(depth < 20 ? (childrenOf.get(id) ?? []).flatMap((c) => branchSubtasks(c.id, depth + 1)) : []),
  ];

  // Roots = visible nodes whose parent isn't itself in scope (so picking a
  // sub-objective in the filter makes it the top of the tree).
  const roots = (kind: "objective" | "operation") =>
    projects.filter(
      (p) => p.kind === kind && visible(p.id) && !(p.parent_project_id && included.has(p.parent_project_id) && byId.has(p.parent_project_id))
    );
  const objectiveRoots = roots("objective");
  const operationRoots = roots("operation");

  const assigneeNames = (t: SharedSubtask) => t.vaIds.map((id) => people[id] ?? "Unknown").join(", ");

  const renderSubtask = (t: SharedSubtask) => {
    const meta = [assigneeNames(t) || "Unassigned", t.account, t.project, t.dueDate ? `Due ${fmtDate(t.dueDate)}` : null].filter(Boolean);
    return (
      <div key={t.key} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[13px] font-semibold text-espresso leading-tight">{t.name}</span>
          <StatusBadge status={t.status} />
        </div>
        <div className="text-[11px] text-stone/80">{meta.join(" · ")}</div>
      </div>
    );
  };

  const renderNode = (p: SharedProject, depth: number): React.ReactNode => {
    const own = subtasksByProject.get(p.id) ?? [];
    const kids = (childrenOf.get(p.id) ?? []).filter((c) => visible(c.id));
    const all = branchSubtasks(p.id);
    const done = all.filter((t) => DONE_STATUSES.has(t.status)).length;
    const supports = p.kind === "operation" && p.linked_objective_id ? byId.get(p.linked_objective_id)?.name : null;
    const meta = [
      effAccount(p.id),
      p.target_date ? `Target ${fmtDate(p.target_date)}` : null,
      supports ? `Supports: ${supports}` : null,
      `${done}/${all.length} subtasks done`,
    ].filter(Boolean);

    return (
      <div key={p.id} className={depth === 0 ? "rounded-xl border border-sand bg-white p-4 space-y-3" : "ml-1 pl-3 border-l-2 border-sand space-y-2"}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className={depth === 0 ? "text-sm font-bold text-espresso" : "text-[13px] font-bold text-espresso"}>{p.name}</h3>
            <p className="text-[11px] text-stone/80 mt-0.5">{meta.join(" · ")}</p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {!p.is_active && <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-stone/10 text-stone border-stone/20">Inactive</span>}
            <ProjectStatusBadge status={p.status} />
          </div>
        </div>
        {own.length > 0 && (
          <div className="space-y-1.5">
            {own.map(renderSubtask)}
          </div>
        )}
        {own.length === 0 && kids.length === 0 && <p className="text-[11px] text-stone italic">No subtasks</p>}
        {kids.map((c) => renderNode(c, depth + 1))}
      </div>
    );
  };

  const selectCls = "rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white max-w-[200px]";
  const tabCls = (active: boolean) =>
    `rounded-md px-3 py-1.5 transition-colors ${active ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"}`;

  const flatRows = filteredSubtasks.filter((t) => visible(t.projectId));

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 space-y-5">
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">MinuteFlow</p>
          <h1 className="text-xl font-bold text-espresso">Objectives &amp; Operations</h1>
          <p className="text-[11px] text-stone mt-0.5">
            {objectiveRoots.length} objectives · {operationRoots.length} operations · {flatRows.length} subtasks shown
          </p>
        </div>
        <div className="inline-flex rounded-lg border border-sand bg-parchment/40 p-1 text-xs font-semibold">
          <button type="button" className={tabCls(filters.view !== "list")} onClick={() => set("view", "")}>
            By Objective
          </button>
          <button type="button" className={tabCls(filters.view === "list")} onClick={() => set("view", "list")}>
            All Subtasks
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Filters</h3>
          {anyFilter && (
            <button
              type="button"
              onClick={() => setFilters((prev) => ({ ...(Object.fromEntries(FILTER_KEYS.map((k) => [k, ""])) as Filters), view: prev.view }))}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
            >
              Clear filters
            </button>
          )}
        </div>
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
          <select value={filters.va} onChange={(e) => set("va", e.target.value)} className={selectCls} aria-label="VA">
            <option value="">All VAs</option>
            {vaOptions.map(([id, name]) => (
              <option key={id} value={id}>{name}</option>
            ))}
          </select>
          <select value={filters.status} onChange={(e) => set("status", e.target.value)} className={selectCls} aria-label="Status">
            <option value="">All statuses</option>
            {statusOptions.map((s) => (
              <option key={s} value={s}>{label(s)}</option>
            ))}
          </select>
          <input
            value={filters.q}
            onChange={(e) => set("q", e.target.value)}
            placeholder="Search subtasks…"
            className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white placeholder:text-stone w-44"
          />
          <label className="flex items-center gap-1.5 text-[11px] text-walnut">
            <input type="checkbox" checked={filters.archived === "1"} onChange={(e) => set("archived", e.target.checked ? "1" : "")} />
            Include inactive / archived
          </label>
        </div>
      </div>

      {filters.view === "list" ? (
        <div className="rounded-xl border border-sand bg-white overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr className="border-b border-sand bg-parchment/40">
                {["Subtask", "Objective / Operation", "Account", "Project", "Assigned", "Due", "Status"].map((h) => (
                  <th key={h} className="px-3 py-2 text-[10px] font-semibold text-walnut tracking-wide uppercase whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {flatRows.map((t) => {
                const p = byId.get(t.projectId);
                return (
                  <tr key={t.key} className="border-b border-sand last:border-0 hover:bg-cream transition-colors">
                    <td className="px-3 py-2 font-semibold text-espresso">{t.name}</td>
                    <td className="px-3 py-2 text-espresso">
                      {p?.name}
                      {p && <span className="ml-1 text-[10px] text-stone">({p.kind === "objective" ? "Objective" : "Operation"})</span>}
                    </td>
                    <td className="px-3 py-2 text-walnut">{t.account || effAccount(t.projectId) || "—"}</td>
                    <td className="px-3 py-2 text-walnut">{t.project || "—"}</td>
                    <td className="px-3 py-2 text-walnut">{assigneeNames(t) || "Unassigned"}</td>
                    <td className="px-3 py-2 text-walnut whitespace-nowrap">{fmtDate(t.dueDate) || "—"}</td>
                    <td className="px-3 py-2"><StatusBadge status={t.status} /></td>
                  </tr>
                );
              })}
              {flatRows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-xs text-stone">No subtasks match these filters.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="space-y-6">
          {filters.type !== "operation" && (
            <section className="space-y-3">
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Objectives ({objectiveRoots.length})</p>
              {objectiveRoots.map((p) => renderNode(p, 0))}
              {objectiveRoots.length === 0 && <p className="text-xs text-stone">No objectives match these filters.</p>}
            </section>
          )}
          {filters.type !== "objective" && (
            <section className="space-y-3">
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Operations ({operationRoots.length})</p>
              {operationRoots.map((p) => renderNode(p, 0))}
              {operationRoots.length === 0 && <p className="text-xs text-stone">No operations match these filters.</p>}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
