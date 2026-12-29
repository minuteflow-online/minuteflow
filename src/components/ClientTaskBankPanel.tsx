"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/contexts/ToastProvider";

// A client's own task bank — their projects and the tasks they hand out often.
// Data: /api/client-admin/task-bank (this org only, no pay rates). Used when
// the client creates a task: pick one here instead of typing it out.

export type BankProject = { id: number; name: string };
export type BankTask = {
  id: number;
  project_id: number | null;
  task_name: string;
  details: string | null;
  category: string;
  planned_minutes: number | null;
};

const CATEGORIES = ["Task", "Communication", "Planning", "Collaboration"];
const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";
const LABEL = "text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1";
const BTN_PRIMARY = "px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50";
const BTN_SECONDARY = "px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors";

async function call(method: string, body: unknown): Promise<string | null> {
  const res = await fetch("/api/client-admin/task-bank", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) return null;
  const d = await res.json().catch(() => ({}));
  return d.error || "Could not save.";
}

function TaskForm({
  projects,
  initial,
  defaultProjectId,
  onDone,
}: {
  projects: BankProject[];
  initial?: BankTask;
  defaultProjectId: number | null;
  onDone: (saved: boolean) => void;
}) {
  const [name, setName] = useState(initial?.task_name ?? "");
  const [projectId, setProjectId] = useState<string>(String(initial?.project_id ?? defaultProjectId ?? ""));
  const [details, setDetails] = useState(initial?.details ?? "");
  const [category, setCategory] = useState(initial?.category ?? "Task");
  const [hours, setHours] = useState(initial?.planned_minutes ? String(initial.planned_minutes / 60) : "1");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { showToast } = useToast();

  const save = async () => {
    setSaving(true);
    setError("");
    const h = Number(hours);
    const err = await call(initial ? "PATCH" : "POST", {
      kind: "task",
      id: initial?.id,
      task_name: name,
      project_id: projectId || null,
      details,
      category,
      planned_minutes: Number.isFinite(h) && h > 0 ? Math.round(h * 60) : null,
    });
    setSaving(false);
    if (err) {
      setError(err);
      return;
    }
    showToast("success", initial ? "Task updated" : "Task added");
    onDone(true);
  };

  return (
    <div className="rounded-lg border border-sand bg-cream/40 p-3 space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <p className={LABEL}>Task</p>
          <input value={name} onChange={(e) => setName(e.target.value)} className={INPUT} placeholder="e.g. Schedule Instagram posts" />
        </div>
        <div>
          <p className={LABEL}>Project</p>
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className={INPUT}>
            <option value="">No project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <p className={LABEL}>Default instructions (optional)</p>
        <textarea rows={3} value={details} onChange={(e) => setDetails(e.target.value)} className={INPUT} />
      </div>
      <div className="grid grid-cols-2 gap-3 max-w-sm">
        <div>
          <p className={LABEL}>Category</p>
          <select value={category} onChange={(e) => setCategory(e.target.value)} className={INPUT}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <p className={LABEL}>Usual time (hours)</p>
          <input type="number" min="0.25" max="24" step="0.25" value={hours} onChange={(e) => setHours(e.target.value)} className={INPUT} />
        </div>
      </div>
      <div className="flex items-center gap-3">
        <button onClick={save} disabled={saving || !name.trim()} className={BTN_PRIMARY}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button onClick={() => onDone(false)} className={BTN_SECONDARY}>
          Cancel
        </button>
        {error && <p className="text-xs font-medium text-terracotta">{error}</p>}
      </div>
    </div>
  );
}

export default function ClientTaskBankPanel() {
  const [projects, setProjects] = useState<BankProject[] | null>(null);
  const [tasks, setTasks] = useState<BankTask[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [newProject, setNewProject] = useState("");
  const [projectError, setProjectError] = useState("");
  const [addingProject, setAddingProject] = useState(false);
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);
  const [taskForm, setTaskForm] = useState<{ projectId: number | null; task?: BankTask } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<number | null>(null);
  const [team, setTeam] = useState<{ id: string; full_name: string }[]>([]);
  const { showToast } = useToast();

  // Their own active VAs — the same list the client Team page reads.
  useEffect(() => {
    fetch("/api/organization-invites", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { members: [] }))
      .then((d: { members?: { status: string; va_id: string; profiles: { full_name: string | null } | null }[] }) => {
        setTeam(
          (d.members ?? [])
            .filter((m) => m.status === "active")
            .map((m) => ({ id: m.va_id, full_name: m.profiles?.full_name ?? "Unknown" }))
            .sort((a, b) => a.full_name.localeCompare(b.full_name))
        );
      })
      .catch(() => {});
  }, [reloadKey]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/task-bank", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { projects: [], tasks: [] }))
      .then((d: { projects?: BankProject[]; tasks?: BankTask[] }) => {
        if (cancelled) return;
        setProjects(d.projects ?? []);
        setTasks(d.tasks ?? []);
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const reload = () => setReloadKey((k) => k + 1);

  const addProject = async () => {
    if (addingProject) return;
    setProjectError("");
    setAddingProject(true);
    const err = await call("POST", { kind: "project", name: newProject });
    setAddingProject(false);
    if (err) {
      setProjectError(err);
      return;
    }
    setNewProject("");
    showToast("success", "Project added");
    reload();
  };

  const rename = async () => {
    if (!renaming) return;
    setProjectError("");
    const err = await call("PATCH", { kind: "project", id: renaming.id, name: renaming.name });
    if (err) {
      setProjectError(err);
      return;
    }
    setRenaming(null);
    showToast("success", "Project renamed");
    reload();
  };

  const remove = async (kind: "project" | "task", id: number) => {
    setConfirmDelete(null);
    const err = await call("DELETE", { kind, id }).catch(() => "Network error");
    if (err) showToast("error", `Couldn't delete that ${kind}: ${err}`);
    else showToast("success", kind === "project" ? "Project deleted" : "Task deleted");
    reload();
  };

  if (projects === null) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  const projectName = (id: number | null) => projects.find((p) => p.id === id)?.name ?? null;
  // Picking a project narrows the Tasks column to it — same as staff, where
  // the selected project drives what the other columns show.
  const shownTasks = selectedProject === null ? tasks : tasks.filter((t) => t.project_id === selectedProject);
  const categories = [...CATEGORIES, ...Array.from(new Set(tasks.map((t) => t.category))).filter((c) => !CATEGORIES.includes(c))];

  const taskRow = (t: BankTask) => {
    const key = `task-${t.id}`;
    if (taskForm?.task?.id === t.id) {
      return (
        <TaskForm
          key={key}
          projects={projects}
          initial={t}
          defaultProjectId={t.project_id}
          onDone={(saved) => {
            setTaskForm(null);
            if (saved) reload();
          }}
        />
      );
    }
    return (
      <div key={key} className="group flex items-start justify-between gap-2 py-1.5 px-2 rounded-lg border border-sand bg-white hover:bg-cream transition-colors">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-espresso leading-tight">{t.task_name}</p>
          <p className="mt-0.5 text-[10px] text-stone/80">
            {projectName(t.project_id) ?? "No project"}
            {t.planned_minutes ? ` · ${t.planned_minutes / 60}h` : ""}
            {t.details ? " · has instructions" : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {confirmDelete === key ? (
            <>
              <button onClick={() => remove("task", t.id)} className="px-2 py-0.5 rounded-lg bg-terracotta text-white text-[10px] font-semibold">
                Delete
              </button>
              <button onClick={() => setConfirmDelete(null)} className={BTN_SECONDARY}>
                Keep
              </button>
            </>
          ) : (
            <>
              <button onClick={() => setTaskForm({ projectId: t.project_id, task: t })} className="text-[10px] font-semibold text-stone hover:text-espresso">
                Edit
              </button>
              <button onClick={() => setConfirmDelete(key)} className="text-[10px] font-semibold text-stone hover:text-terracotta">
                Delete
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <p className="text-[12px] text-stone">
        Your projects and the tasks you hand out often. When you create a task, pick its project, then the task, instead of typing it out.
      </p>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        {/* ═══ COLUMN 1: Tasks, by category ═══ */}
        <div className="rounded-xl border border-sand bg-white p-3 space-y-2 max-h-[75vh] overflow-y-auto">
          <div className="flex items-center justify-between sticky top-0 bg-white pb-1 z-10">
            <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
              Tasks
              <span className="ml-1 text-stone font-normal normal-case">({shownTasks.length})</span>
            </h3>
            <button
              onClick={() => setTaskForm(taskForm && !taskForm.task ? null : { projectId: selectedProject })}
              className="text-[11px] font-semibold text-terracotta hover:text-terracotta/80 cursor-pointer"
            >
              + Task
            </button>
          </div>
          {selectedProject !== null && (
            <div className="flex items-center gap-2 rounded-lg bg-parchment px-2 py-1 text-[11px] text-walnut">
              <span className="truncate">Showing {projectName(selectedProject)}</span>
              <button onClick={() => setSelectedProject(null)} className="ml-auto text-stone hover:text-espresso">
                Show all
              </button>
            </div>
          )}
          {taskForm && !taskForm.task && (
            <TaskForm
              projects={projects}
              defaultProjectId={taskForm.projectId}
              onDone={(saved) => {
                setTaskForm(null);
                if (saved) reload();
              }}
            />
          )}
          {shownTasks.length === 0 && !taskForm && (
            <p className="text-[11px] text-stone text-center py-4">No tasks yet. Add the tasks you hand out often.</p>
          )}
          {categories.map((cat) => {
            const catTasks = shownTasks.filter((t) => t.category === cat);
            if (catTasks.length === 0) return null;
            return (
              <div key={cat} className="space-y-1">
                <p className="text-[11px] font-bold text-espresso uppercase tracking-wide">
                  {cat}
                  <span className="ml-1 text-stone font-normal normal-case">({catTasks.length})</span>
                </p>
                <div className="space-y-1 pl-2">{catTasks.map(taskRow)}</div>
              </div>
            );
          })}
        </div>

        {/* ═══ COLUMN 2: Projects ═══ */}
        <div className="rounded-xl border border-sand bg-white p-3 space-y-2 max-h-[75vh] overflow-y-auto">
          <div className="flex items-center justify-between sticky top-0 bg-white pb-1 z-10">
            <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
              Projects
              <span className="ml-1 text-stone font-normal normal-case">({projects.length})</span>
            </h3>
          </div>
          <div className="flex gap-2">
            <input
              value={newProject}
              onChange={(e) => setNewProject(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newProject.trim()) void addProject();
              }}
              disabled={addingProject}
              className={INPUT}
              placeholder="New project, e.g. Social Media"
            />
            <button onClick={addProject} disabled={addingProject || !newProject.trim()} className={`${BTN_PRIMARY} shrink-0`}>
              {addingProject ? "Adding…" : "Add"}
            </button>
          </div>
          {projectError && <p className="text-xs font-medium text-terracotta">{projectError}</p>}
          {projects.length === 0 && <p className="text-[11px] text-stone text-center py-4">No projects yet.</p>}
          <div className="space-y-1">
            {projects.map((project) => {
              const pkey = `project-${project.id}`;
              const count = tasks.filter((t) => t.project_id === project.id).length;
              const selected = selectedProject === project.id;
              if (renaming?.id === project.id) {
                return (
                  <div key={pkey} className="flex items-center gap-2">
                    <input value={renaming.name} onChange={(e) => setRenaming({ id: project.id, name: e.target.value })} className={INPUT} />
                    <button onClick={rename} className={BTN_PRIMARY}>
                      Save
                    </button>
                    <button onClick={() => setRenaming(null)} className={BTN_SECONDARY}>
                      Cancel
                    </button>
                  </div>
                );
              }
              return (
                <div
                  key={pkey}
                  className={`group rounded-lg border px-2.5 py-1.5 transition-colors ${selected ? "border-terracotta bg-terracotta-soft/40" : "border-sand bg-white hover:bg-cream"}`}
                >
                  <div className="flex items-center gap-2">
                    <button onClick={() => setSelectedProject(selected ? null : project.id)} className="min-w-0 flex-1 text-left">
                      <p className="truncate text-[12px] font-semibold text-espresso">{project.name}</p>
                      <p className="text-[10px] text-stone">{count} task{count === 1 ? "" : "s"}</p>
                    </button>
                    {confirmDelete === pkey ? null : (
                      <div className="flex items-center gap-1.5">
                        <button onClick={() => setRenaming({ id: project.id, name: project.name })} className="text-[10px] font-semibold text-stone hover:text-espresso">
                          Rename
                        </button>
                        <button onClick={() => setConfirmDelete(pkey)} className="text-[10px] font-semibold text-stone hover:text-terracotta">
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                  {confirmDelete === pkey && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-terracotta">Delete project? Its tasks stay, without a project.</span>
                      <button onClick={() => remove("project", project.id)} className="px-2 py-0.5 rounded-lg bg-terracotta text-white text-[10px] font-semibold">
                        Delete
                      </button>
                      <button onClick={() => setConfirmDelete(null)} className={BTN_SECONDARY}>
                        Keep
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* ═══ COLUMN 3: Team ═══ */}
        <div className="rounded-xl border border-sand bg-white p-3 space-y-2 max-h-[75vh] overflow-y-auto">
          <div className="flex items-center justify-between sticky top-0 bg-white pb-1 z-10">
            <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
              Team
              <span className="ml-1 text-stone font-normal normal-case">({team.length})</span>
            </h3>
          </div>
          {team.length === 0 ? (
            <p className="text-[11px] text-stone text-center py-4">No VAs on your team yet.</p>
          ) : (
            <div className="space-y-1">
              {team.map((va) => (
                <div key={va.id} className="rounded-lg border border-sand bg-white px-2.5 py-1.5">
                  <p className="truncate text-[12px] font-semibold text-espresso">{va.full_name}</p>
                </div>
              ))}
            </div>
          )}
          <p className="text-[10px] text-stone">Any VA here can be given any task from your list.</p>
        </div>
      </div>
    </div>
  );
}
