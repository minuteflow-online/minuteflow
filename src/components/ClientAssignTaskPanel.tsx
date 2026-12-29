"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { BankProject, BankTask } from "@/components/ClientTaskBankPanel";
import { useToast } from "@/contexts/ToastProvider";

interface VaOption {
  id: string;
  full_name: string;
}

const CATEGORIES = ["Task", "Communication", "Planning", "Collaboration"];

export default function ClientAssignTaskPanel({
  onAssigned,
  startOpen = false,
  onClose,
}: {
  onAssigned?: () => void;
  /** Open the form straight away (e.g. from a "+ Create Task" button elsewhere). */
  startOpen?: boolean;
  /** Called when the form's × is pressed, for a host that controls visibility. */
  onClose?: () => void;
}) {
  const [vas, setVas] = useState<VaOption[]>([]);
  const [vasLoaded, setVasLoaded] = useState(false);
  const [open, setOpen] = useState(startOpen);
  const [vaId, setVaId] = useState("");
  const [taskName, setTaskName] = useState("");
  const [taskDetail, setTaskDetail] = useState("");
  const [category, setCategory] = useState("Task");
  const [dueDate, setDueDate] = useState("");
  // Time-based tasks need a planned duration (or a time slot) — without one
  // the VA's own task editor refuses to save any change to the task.
  const [plannedHours, setPlannedHours] = useState("1");
  // Whether a submission waits for the client's approval or closes on submit.
  const [reviewRequired, setReviewRequired] = useState(true);
  const [saving, setSaving] = useState(false);
  const { showToast } = useToast();
  const [error, setError] = useState("");
  // The client's own task bank (Admin → Projects & Tasks). Picking one fills
  // the form; the task then carries that project's name.
  const [bankProjects, setBankProjects] = useState<BankProject[]>([]);
  const [bankTasks, setBankTasks] = useState<BankTask[]>([]);
  const [bankPick, setBankPick] = useState("");
  const [projectName, setProjectName] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/client-admin/task-bank", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { projects: [], tasks: [] }))
      .then((d: { projects?: BankProject[]; tasks?: BankTask[] }) => {
        setBankProjects(d.projects ?? []);
        setBankTasks((d.tasks ?? []).filter((t) => (t as BankTask & { is_active?: boolean }).is_active !== false));
      })
      .catch(() => {});
  }, []);

  const pickFromBank = (id: string) => {
    setBankPick(id);
    const t = bankTasks.find((x) => String(x.id) === id);
    if (!t) {
      setProjectName(null);
      return;
    }
    setTaskName(t.task_name);
    setTaskDetail(t.details ?? "");
    setCategory(t.category);
    if (t.planned_minutes) setPlannedHours(String(t.planned_minutes / 60));
    setProjectName(bankProjects.find((p) => p.id === t.project_id)?.name ?? null);
  };

  useEffect(() => {
    fetch("/api/organization-invites")
      .then((r) => r.json())
      .then((data) => {
        interface MemberRow {
          status: "invited" | "active";
          va_id: string;
          profiles: { full_name: string } | null;
        }
        const active: VaOption[] = ((data.members ?? []) as MemberRow[])
          .filter((m) => m.status === "active")
          .map((m) => ({ id: m.va_id, full_name: m.profiles?.full_name ?? "Unknown" }));
        setVas(active);
        setVaId((current) => current || active[0]?.id || "");
      })
      .catch(() => {})
      .finally(() => setVasLoaded(true));
  }, []);

  const reset = () => {
    setBankPick("");
    setProjectName(null);
    setTaskName("");
    setTaskDetail("");
    setCategory("Task");
    setDueDate("");
    setPlannedHours("1");
    setReviewRequired(true);
    setError("");
  };

  const handleAssign = async () => {
    if (!vaId || !taskName.trim()) {
      setError("Pick a VA and enter a task name.");
      return;
    }
    const hours = Number(plannedHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
      setError("Enter the planned time in hours (for example 1 or 1.5).");
      return;
    }
    setSaving(true);
    setError("");
    // asClientAdmin: a co-admin from their own account assigns as this client (ignored for client logins).
    const res = await fetch("/api/assigned-tasks?asClientAdmin=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        va_ids: [vaId],
        task_name: taskName.trim(),
        task_detail: taskDetail.trim() || null,
        // From the task bank only; the server checks it's one of this client's projects.
        project: projectName,
        category,
        due_date: dueDate || null,
        // Starts today; the planned time is what puts it on the VA's
        // schedule, same as a duration-only task from staff.
        start_date: new Date().toLocaleDateString("en-CA"),
        planned_minutes: Math.round(hours * 60),
        review_required: reviewRequired,
        // A client names the VA directly — it's a firm assignment, not an
        // open-pool offer, so it lands straight in their Assigned Tasks
        // rather than the claimable pool "pending" would put it in.
        initial_status: "on_queue",
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error || "Couldn't assign the task.");
      return;
    }
    reset();
    setOpen(false);
    showToast("success", "Task assigned");
    onAssigned?.();
  };

  if (!vasLoaded) return null;

  if (vas.length === 0) {
    return (
      <div className="rounded-xl border border-sand bg-white p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-espresso">Add a VA first</p>
          <p className="mt-1 text-xs text-stone">
            A task needs a VA to do it. Invite one to your team, then come back to create the task.
          </p>
        </div>
        <Link
          href="?tab=team"
          className="shrink-0 px-3 py-1.5 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
        >
          Invite a VA
        </Link>
      </div>
    );
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="px-3 py-1.5 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
      >
        + Assign a Task
      </button>
    );
  }

  return (
    <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Assign a Task</h3>
        <button onClick={() => { setOpen(false); onClose?.(); }} className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer">&times;</button>
      </div>

      <div>
        <label className="block text-[11px] font-semibold text-walnut mb-1">Assign to</label>
        <select
          value={vaId}
          onChange={(e) => setVaId(e.target.value)}
          className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
        >
          {vas.map((v) => (
            <option key={v.id} value={v.id}>{v.full_name}</option>
          ))}
        </select>
      </div>

      {bankTasks.length > 0 && (
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">From your task bank (optional)</label>
          <select
            value={bankPick}
            onChange={(e) => pickFromBank(e.target.value)}
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          >
            <option value="">— Type a new task below —</option>
            {[...bankProjects, null].map((p) => {
              const items = bankTasks.filter((t) => t.project_id === (p?.id ?? null));
              if (items.length === 0) return null;
              return (
                <optgroup key={p?.id ?? "none"} label={p?.name ?? "No project"}>
                  {items.map((t) => (
                    <option key={t.id} value={t.id}>{t.task_name}</option>
                  ))}
                </optgroup>
              );
            })}
          </select>
        </div>
      )}

      <div>
        <label className="block text-[11px] font-semibold text-walnut mb-1">Task</label>
        <input
          type="text"
          value={taskName}
          onChange={(e) => setTaskName(e.target.value)}
          placeholder="What needs to be done?"
          className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
        />
      </div>

      <div>
        <label className="block text-[11px] font-semibold text-walnut mb-1">Details (optional)</label>
        <textarea
          value={taskDetail}
          onChange={(e) => setTaskDetail(e.target.value)}
          rows={3}
          placeholder="Instructions, links, anything your VA needs..."
          className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white resize-none"
        />
      </div>

      <div className="grid grid-cols-3 gap-3">
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Category</label>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Due date (optional)</label>
          <input
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Planned time (hours)</label>
          <input
            type="number"
            min="0.25"
            max="24"
            step="0.25"
            value={plannedHours}
            onChange={(e) => setPlannedHours(e.target.value)}
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
          />
        </div>
      </div>

      <label className="flex items-center gap-2 text-[11px] text-espresso">
        <input
          type="checkbox"
          checked={reviewRequired}
          onChange={(e) => setReviewRequired(e.target.checked)}
          className="accent-sage"
        />
        Review required — submissions wait for your approval
      </label>

      {error && <p className="text-xs text-terracotta">{error}</p>}

      <button
        onClick={handleAssign}
        disabled={saving}
        className="w-full py-2 rounded-lg bg-sage text-white text-[12px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
      >
        {saving ? "Assigning..." : "Assign Task"}
      </button>
    </div>
  );
}
