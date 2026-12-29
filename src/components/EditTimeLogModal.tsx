"use client";

import { isBillableCategory } from "@/lib/billable";
import { useState, useEffect, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import { countWords, isReservedTaskName } from "@/lib/utils";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { syncTaskDetailFromMemo } from "@/lib/syncTaskDetailFromMemo";
import { loadOrgTimezone } from "@/hooks/useOrgTimezone";
import type { TimeLog, Profile } from "@/types/database";
import { useToast } from "@/contexts/ToastProvider";

const CLIENT_MEMO_WORD_LIMIT = 15;

function limitToWords(text: string, limit: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= limit) return text;
  return words.slice(0, limit).join(" ");
}

/* ── Constants ─────────────────────────────────────────── */

// Fallback only — DB fetch happens in the component
const CATEGORIES = [
  "Task",
  "Communication",
  "Planning",
  "Personal",
  "Break",
  "Collaboration",
];

const ACCOUNTS = [
  "TAT Foundation",
  "WSB Awesome Team",
  "Virtual Concierge",
  "Colina Portrait",
  "SNAPS Sublimation",
  "Thess Personal",
  "Thess Base",
  "Right Path Agency",
  "Personal",
  "Quad Life",
  "TONIWSB",
];

/* ── Types ─────────────────────────────────────────────── */

interface ProjectTag {
  id: number;
  account: string | null;
  project_name: string;
  sort_order: number;
}

interface ProjectTask {
  id: number;
  task_library_id: number;
  task_name: string;
  billing_type: string;
  task_rate: number | null;
}

/* ── Props ─────────────────────────────────────────────── */

interface EditTimeLogModalProps {
  log?: TimeLog | null; // null = create mode
  profiles: Profile[];
  currentUserId: string;
  currentUserRole?: string; // 'admin' | 'manager' | 'va'
  onClose: () => void;
  onSaved: () => void;
}

/* ── Helpers ───────────────────────────────────────────── */

function toLocalDatetimeValue(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalDatetimeValue(val: string): string {
  if (!val) return "";
  return new Date(val).toISOString();
}

/* ── Component ─────────────────────────────────────────── */

export default function EditTimeLogModal({
  log,
  profiles,
  currentUserId,
  currentUserRole,
  onClose,
  onSaved,
}: EditTimeLogModalProps) {
  const isCreate = !log;
  const isVA = currentUserRole === "va";
  const isAdminOrManager = hasBroadAdminAccess({ role: currentUserRole });

  // ── Core form fields
  const [taskName, setTaskName] = useState(log?.task_name || "");
  const [category, setCategory] = useState(log?.category || "Task");
  const [account, setAccount] = useState(log?.account || "");
  const [clientName, setClientName] = useState(log?.client_name || "");
  const [project, setProject] = useState(log?.project || "");
  const [startTime, setStartTime] = useState(
    toLocalDatetimeValue(log?.start_time || null)
  );
  const [endTime, setEndTime] = useState(
    toLocalDatetimeValue(log?.end_time || null)
  );
  const [clientMemo, setClientMemo] = useState(log?.client_memo || "");
  const [internalMemo, setInternalMemo] = useState(log?.internal_memo || "");
  const [progress, setProgress] = useState(log?.progress || "");
  // VAs can only add time for themselves
  const [selectedUserId, setSelectedUserId] = useState(log?.user_id || (isVA ? currentUserId : ""));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { showToast } = useToast();

  // ── Cascading dropdown data
  const [dbAccounts, setDbAccounts] = useState<string[]>(ACCOUNTS);
  const [allProjects, setAllProjects] = useState<ProjectTag[]>([]);
  const [tasksByProject, setTasksByProject] = useState<Record<number, ProjectTask[]>>({});
  const [clientMap, setClientMap] = useState<Record<string, string>>({});
  const [allClientNames, setAllClientNames] = useState<string[]>([]);

  // ── Dropdown mode: "dropdown" = pick from list, "custom" = free-text
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(null);
  const [projectMode, setProjectMode] = useState<"dropdown" | "custom">("dropdown");
  const [taskMode, setTaskMode] = useState<"dropdown" | "custom">("custom");
  const [clientMode, setClientMode] = useState<"dropdown" | "custom">("dropdown");

  // ── Derived lists
  const filteredProjects = allProjects.filter((p) => p.account === account);
  const filteredTasks = selectedProjectId ? (tasksByProject[selectedProjectId] ?? []) : [];

  // ── Fetch all cascading data on mount
  const fetchFormData = useCallback(async () => {
    try {
      const [accRes, optRes, clientRes] = await Promise.all([
        fetch("/api/accounts"),
        fetch("/api/task-form-options"),
        fetch("/api/clients"),
      ]);

      if (accRes.ok) {
        const data = await accRes.json();
        const active = (data.accounts ?? [])
          .filter((a: { active: boolean }) => a.active)
          .map((a: { name: string }) => a.name);
        if (active.length > 0) setDbAccounts(active);
      }

      if (optRes.ok) {
        const data = await optRes.json();
        if (data.projects?.length > 0) setAllProjects(data.projects);
        if (data.tasksByProject) setTasksByProject(data.tasksByProject);
        if (data.clientMap) setClientMap(data.clientMap);
      }

      if (clientRes.ok) {
        const data = await clientRes.json();
        const names: string[] = (data.clients ?? [])
          .filter((c: { active: boolean }) => c.active !== false)
          .map((c: { name: string }) => c.name)
          .sort();
        if (names.length > 0) setAllClientNames(names);
      }
    } catch {}
  }, []);

  useEffect(() => {
    fetchFormData();
  }, [fetchFormData]);

  // ── After projects load: resolve initial project + task modes for edit mode
  useEffect(() => {
    if (!log || allProjects.length === 0) return;
    if (log.project) {
      const match = allProjects.find(
        (p) => p.project_name === log.project && p.account === (log.account || "")
      );
      if (match) {
        setSelectedProjectId(match.id);
        setProjectMode("dropdown");
        const tasks = tasksByProject[match.id] ?? [];
        if (tasks.length > 0 && log.task_name) {
          const taskMatch = tasks.find((t) => t.task_name === log.task_name);
          setTaskMode(taskMatch ? "dropdown" : "custom");
        } else {
          setTaskMode("custom");
        }
      } else {
        setProjectMode("custom");
        setTaskMode("custom");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allProjects]);

  // ── After clients load: resolve initial client mode for edit mode
  useEffect(() => {
    if (!log || allClientNames.length === 0) return;
    if (log.client_name) {
      setClientMode(allClientNames.includes(log.client_name) ? "dropdown" : "custom");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allClientNames]);

  // ── Close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // ── Cascading change handlers
  const handleAccountChange = (newAccount: string) => {
    setAccount(newAccount);
    // Auto-populate client from account→client map
    if (newAccount && clientMap[newAccount]) {
      setClientName(clientMap[newAccount]);
      setClientMode("dropdown");
    }
    // Reset downstream fields
    setProject("");
    setSelectedProjectId(null);
    setProjectMode("dropdown");
    setTaskName("");
    setTaskMode("custom");
  };

  const handleProjectChange = (val: string) => {
    if (val === "__custom__") {
      setProjectMode("custom");
      setProject("");
      setSelectedProjectId(null);
      setTaskName("");
      setTaskMode("custom");
    } else if (!val) {
      setProject("");
      setSelectedProjectId(null);
      setTaskName("");
      setTaskMode("custom");
    } else {
      const id = parseInt(val);
      const match = filteredProjects.find((p) => p.id === id);
      if (match) {
        setProject(match.project_name);
        setSelectedProjectId(match.id);
        setProjectMode("dropdown");
        setTaskName("");
        setTaskMode("dropdown");
      }
    }
  };

  const handleTaskChange = (val: string) => {
    if (val === "__custom__") {
      setTaskMode("custom");
      setTaskName("");
    } else {
      setTaskName(val);
    }
  };

  const handleClientChange = (val: string) => {
    if (val === "__custom__") {
      setClientMode("custom");
      setClientName("");
    } else {
      setClientName(val);
    }
  };

  const handleSave = async () => {
    if (!taskName.trim()) {
      setError("Task name is required");
      return;
    }
    if (isReservedTaskName(taskName)) {
      setError(`"${taskName.trim()}" is reserved for the system's own clock in/out markers — please use a different task name.`);
      return;
    }
    if (!startTime) {
      setError("Start time is required");
      return;
    }
    if (isCreate && !selectedUserId) {
      setError("Please select a user");
      return;
    }

    setSaving(true);
    setError("");

    const supabase = createClient();
    const startIso = fromLocalDatetimeValue(startTime);
    const endIso = endTime ? fromLocalDatetimeValue(endTime) : null;

    // Guard: end_time must not be before start_time (equal is OK — Clock Out entries have 0 duration)
    if (endIso && new Date(endIso).getTime() < new Date(startIso).getTime()) {
      setError("End time cannot be before start time");
      setSaving(false);
      return;
    }

    const durationMs =
      endIso && startIso
        ? Math.max(0, new Date(endIso).getTime() - new Date(startIso).getTime())
        : 0;
    // Break is never billable, same as Personal — this used to only exclude
    // Personal, so saving any edit to a Break entry (for any reason, on any
    // field) silently flipped it back to billable=true. Caught in the August
    // Time Review: five of Flor's Break entries were billed this way, and
    // since billable wasn't tracked below, the flip left no trace in
    // time_log_edits.
    const isBillable = isBillableCategory(category);

    if (isCreate) {
      // Find the selected user's profile for denormalized fields
      const userProfile = profiles.find((p) => p.id === selectedUserId);
      if (!userProfile) {
        setError("Selected user not found");
        setSaving(false);
        return;
      }

      // VAs need approval for manual entries; admins/managers are auto-approved
      const isVaSubmission = currentUserRole === "va";
      const manualStatus = isVaSubmission ? "pending" : "approved";

      // Filed under the org-time (Eastern) date it started — the same rule as
      // a clock-in — not the date as typed in the VA's own timezone, which
      // put Philippine-morning entries a day later than the rest of the shift.
      // Before 6 AM it may be the tail of last night's shift (the same cutoff
      // the dashboard uses), so it joins that shift's day if one was running.
      const orgTz = await loadOrgTimezone();
      const startDate = new Date(startIso);
      let sessionDate = startDate.toLocaleDateString("en-CA", { timeZone: orgTz });
      const startHour = Number(startDate.toLocaleString("en-US", { timeZone: orgTz, hour: "numeric", hour12: false })) % 24;
      if (startHour < 6) {
        const dayBefore = new Date(startDate.getTime() - 24 * 60 * 60 * 1000).toLocaleDateString("en-CA", { timeZone: orgTz });
        const { data: priorLog } = await supabase
          .from("time_logs")
          .select("session_date")
          .eq("user_id", selectedUserId)
          .is("deleted_at", null)
          .lt("start_time", startIso)
          .gte("start_time", new Date(startDate.getTime() - 12 * 60 * 60 * 1000).toISOString())
          .order("start_time", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (priorLog?.session_date === dayBefore) sessionDate = dayBefore;
      }

      const { error: insertError } = await supabase.from("time_logs").insert({
        user_id: selectedUserId,
        username: userProfile.username,
        full_name: userProfile.full_name,
        department: userProfile.department,
        position: userProfile.position,
        task_name: taskName.trim(),
        category,
        project: project || null,
        account: account || null,
        client_name: clientName || null,
        start_time: startIso,
        end_time: endIso,
        duration_ms: durationMs,
        billable: isBillable,
        client_memo: clientMemo || null,
        internal_memo: internalMemo || null,
        is_manual: true,
        manual_status: manualStatus,
        session_date: sessionDate || null,
      });

      if (insertError) {
        setError(insertError.message);
        setSaving(false);
        return;
      }
    } else {
      // Edit mode -- track changes in audit table
      const changes: { field: string; oldVal: string | null; newVal: string | null }[] = [];

      if (taskName.trim() !== log.task_name)
        changes.push({ field: "task_name", oldVal: log.task_name, newVal: taskName.trim() });
      if (category !== log.category)
        changes.push({ field: "category", oldVal: log.category, newVal: category });
      // billable is derived from category, not directly editable, but it can
      // still change as a side effect of a category edit — worth its own
      // audit row since that's exactly the kind of silent flip that went
      // unnoticed before.
      if (isBillable !== log.billable)
        changes.push({ field: "billable", oldVal: String(log.billable), newVal: String(isBillable) });
      if ((account || null) !== (log.account || null))
        changes.push({ field: "account", oldVal: log.account, newVal: account || null });
      if ((clientName || null) !== (log.client_name || null))
        changes.push({ field: "client_name", oldVal: log.client_name, newVal: clientName || null });
      if ((project || null) !== (log.project || null))
        changes.push({ field: "project", oldVal: log.project, newVal: project || null });

      const newStartIso = fromLocalDatetimeValue(startTime);
      if (newStartIso !== log.start_time)
        changes.push({ field: "start_time", oldVal: log.start_time, newVal: newStartIso });

      const newEndIso = endTime ? fromLocalDatetimeValue(endTime) : null;
      if ((newEndIso || null) !== (log.end_time || null))
        changes.push({ field: "end_time", oldVal: log.end_time, newVal: newEndIso });

      if ((clientMemo || null) !== (log.client_memo || null))
        changes.push({ field: "client_memo", oldVal: log.client_memo, newVal: clientMemo || null });
      if ((internalMemo || null) !== (log.internal_memo || null))
        changes.push({ field: "internal_memo", oldVal: log.internal_memo, newVal: internalMemo || null });
      if ((progress || null) !== (log.progress || null))
        changes.push({ field: "progress", oldVal: log.progress, newVal: progress || null });

      // Update the time_log
      const { error: updateError } = await supabase
        .from("time_logs")
        .update({
          task_name: taskName.trim(),
          category,
          account: account || null,
          client_name: clientName || null,
          project: project || null,
          start_time: startIso,
          end_time: endIso,
          duration_ms: durationMs,
          billable: isBillable,
          client_memo: clientMemo || null,
          internal_memo: internalMemo || null,
          progress: progress || null,
        })
        .eq("id", log.id);

      if (updateError) {
        setError(updateError.message);
        setSaving(false);
        return;
      }

      // A memo changed while editing a log played against a real task means
      // this is the up-to-date client detail for that task — often more
      // specific than what the task started with, since the exact brief
      // isn't always known until the work is done. Keeps the task editor and
      // the calendar in sync with whatever this log now says.
      if ((clientMemo || null) !== (log.client_memo || null)) {
        void syncTaskDetailFromMemo(log.assigned_task_id, clientMemo);
      }

      // Insert audit records
      if (changes.length > 0) {
        await supabase.from("time_log_edits").insert(
          changes.map((c) => ({
            log_id: log.id,
            edited_by: currentUserId,
            field_name: c.field,
            old_value: c.oldVal,
            new_value: c.newVal,
          }))
        );
      }

      // Auto-cascade: if end_time changed, update the next task's start_time to match
      if (newEndIso && newEndIso !== log.end_time) {
        const { data: nextTask } = await supabase
          .from("time_logs")
          .select("id, start_time, end_time, duration_ms, task_name")
          .eq("user_id", log.user_id)
          .gt("start_time", log.start_time)
          .is("deleted_at", null)
          .order("start_time", { ascending: true })
          .limit(1)
          .maybeSingle();

        if (nextTask && nextTask.task_name !== "Clock In") {
          const newEndMs = new Date(newEndIso).getTime();
          const nextEndMs = nextTask.end_time ? new Date(nextTask.end_time).getTime() : null;
          if (!nextEndMs || newEndMs < nextEndMs) {
            await supabase
              .from("time_logs")
              .update({
                start_time: newEndIso,
                ...(nextEndMs ? { duration_ms: nextEndMs - newEndMs } : {}),
              })
              .eq("id", nextTask.id);
          }
        }

        // Special cascade for "Clocked Out" entries: also pull the previous task's
        // end_time back to match the new clock-out time, so hours calculate correctly.
        if (log.category === "Clock Out") {
          const { data: prevTask } = await supabase
            .from("time_logs")
            .select("id, start_time, end_time, duration_ms, task_name")
            .eq("user_id", log.user_id)
            .lt("start_time", log.start_time)
            .is("deleted_at", null)
            .order("start_time", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (prevTask && prevTask.task_name !== "Clock In") {
            const newEndMs = new Date(newEndIso).getTime();
            const prevStartMs = new Date(prevTask.start_time).getTime();
            if (newEndMs > prevStartMs) {
              await supabase
                .from("time_logs")
                .update({
                  end_time: newEndIso,
                  duration_ms: newEndMs - prevStartMs,
                })
                .eq("id", prevTask.id);
            }
          }
        }
      }

      // Auto-cascade: if start_time changed, update the previous task's end_time to match
      if (newStartIso !== log.start_time) {
        const { data: prevTask } = await supabase
          .from("time_logs")
          .select("id, start_time, end_time, duration_ms")
          .eq("user_id", log.user_id)
          .lt("start_time", log.start_time)
          .is("deleted_at", null)
          .order("start_time", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (prevTask) {
          const newStartMs = new Date(newStartIso).getTime();
          const prevStartMs = new Date(prevTask.start_time).getTime();
          if (newStartMs > prevStartMs) {
            await supabase
              .from("time_logs")
              .update({
                end_time: newStartIso,
                duration_ms: newStartMs - prevStartMs,
              })
              .eq("id", prevTask.id);
          }
        }
      }

      // ── Sync changes to any linked invoice line items (skip paid invoices)
      {
        const { data: linkedItems } = await supabase
          .from("invoice_line_items")
          .select("id, invoice_id, unit_price")
          .eq("log_id", log.id);

        if (linkedItems && linkedItems.length > 0) {
          const invoiceIds = [...new Set(linkedItems.map((li) => li.invoice_id))];
          const { data: invoicesData } = await supabase
            .from("invoices")
            .select("id, status, adjustment_amount, rate_amount")
            .in("id", invoiceIds);

          for (const li of linkedItems) {
            const inv = invoicesData?.find((i) => i.id === li.invoice_id);
            if (!inv || inv.status === "paid") continue;

            const ratePerHour = Number(inv.rate_amount) || Number(li.unit_price) || 0;
            const newQuantity = parseFloat((durationMs / 3600000).toFixed(4));
            const newAmount = parseFloat((newQuantity * ratePerHour).toFixed(4));

            await supabase
              .from("invoice_line_items")
              .update({
                description: taskName.trim(),
                project: project || null,
                client_memo: clientMemo || null,
                quantity: newQuantity,
                amount: newAmount,
              })
              .eq("id", li.id);

            // Recalculate invoice subtotal using quantity × rate
            // (line item amounts may be uninitialized/0 on older invoices — quantity is the source of truth)
            const { data: allItems } = await supabase
              .from("invoice_line_items")
              .select("quantity")
              .eq("invoice_id", inv.id);
            if (allItems && ratePerHour > 0) {
              const totalHours = allItems.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
              const newSubtotal = parseFloat((totalHours * ratePerHour).toFixed(2));
              const adj = Number(inv.adjustment_amount) || 0;
              await supabase
                .from("invoices")
                .update({ subtotal: newSubtotal, total: newSubtotal - adj })
                .eq("id", inv.id);
            }
          }
        }
      }
    }

    setSaving(false);
    showToast("success", log ? "Time log updated" : "Time log added");
    onSaved();
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-xl border border-sand bg-white shadow-xl mx-4 max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
          <h2 className="text-sm font-bold text-espresso">
            {isCreate ? (isVA ? "Request Manual Time Entry" : "Add Manual Time Entry") : "Edit Time Entry"}
          </h2>
          <button
            onClick={onClose}
            className="text-stone hover:text-espresso transition-colors text-lg leading-none"
          >
            &times;
          </button>
        </div>

        {/* Form */}
        <div className="px-5 py-4 space-y-4">
          {/* Pending approval notice for VAs */}
          {isCreate && isVA && (
            <div className="rounded-lg bg-amber-soft px-3 py-2 text-xs text-amber font-medium">
              ⏳ Manual entries require admin approval before they count toward your logged time.
            </div>
          )}

          {/* User selector (create mode, admin/manager only) */}
          {isCreate && isAdminOrManager && (
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                User
              </label>
              <select
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              >
                <option value="">Select a user...</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.full_name} ({p.username})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Task Name */}
          <div>
            <label className="block text-[11px] font-semibold text-bark mb-1">
              Task Name
            </label>
            {/* Show dropdown if there are tasks for the selected project, otherwise free text */}
            {filteredTasks.length > 0 && projectMode === "dropdown" && taskMode === "dropdown" ? (
              <select
                value={taskName}
                onChange={(e) => handleTaskChange(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              >
                <option value="">Select task...</option>
                {filteredTasks.map((t) => (
                  <option key={t.id} value={t.task_name}>
                    {t.task_name}
                  </option>
                ))}
                <option value="__custom__">✏️ Custom name...</option>
              </select>
            ) : (
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={taskName}
                  onChange={(e) => setTaskName(e.target.value)}
                  className="flex-1 rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
                  placeholder="Task name..."
                />
                {filteredTasks.length > 0 && projectMode === "dropdown" && (
                  <button
                    type="button"
                    onClick={() => { setTaskMode("dropdown"); setTaskName(""); }}
                    className="px-2.5 rounded-lg border border-sand text-xs text-bark hover:border-terracotta hover:text-terracotta transition-colors"
                    title="Pick from list"
                  >
                    ↩
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Category + Account row */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                Category
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                Account
              </label>
              <select
                value={account}
                onChange={(e) => handleAccountChange(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              >
                <option value="">None</option>
                {dbAccounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Client + Project row */}
          <div className="grid grid-cols-2 gap-3">
            {/* Client — dropdown linked to account, with custom option */}
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                Client
              </label>
              {clientMode === "dropdown" ? (
                <select
                  value={clientName}
                  onChange={(e) => handleClientChange(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
                >
                  <option value="">No client</option>
                  {allClientNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                  <option value="__custom__">✏️ Custom name...</option>
                </select>
              ) : (
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={clientName}
                    onChange={(e) => setClientName(e.target.value)}
                    className="flex-1 rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
                    placeholder="Client name..."
                  />
                  {allClientNames.length > 0 && (
                    <button
                      type="button"
                      onClick={() => { setClientMode("dropdown"); setClientName(""); }}
                      className="px-2.5 rounded-lg border border-sand text-xs text-bark hover:border-terracotta hover:text-terracotta transition-colors"
                      title="Pick from list"
                    >
                      ↩
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Project — dropdown filtered by account, with custom option */}
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                Project
              </label>
              {projectMode === "dropdown" ? (
                <select
                  value={selectedProjectId?.toString() ?? ""}
                  onChange={(e) => handleProjectChange(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
                >
                  <option value="">
                    {!account ? "Select account first..." : "Select project..."}
                  </option>
                  {filteredProjects.map((p) => (
                    <option key={p.id} value={p.id.toString()}>
                      {p.project_name}
                    </option>
                  ))}
                  <option value="__custom__">✏️ Custom name...</option>
                </select>
              ) : (
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={project}
                    onChange={(e) => setProject(e.target.value)}
                    className="flex-1 rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
                    placeholder="Project name..."
                  />
                  {filteredProjects.length > 0 && (
                    <button
                      type="button"
                      onClick={() => { setProjectMode("dropdown"); setProject(""); setSelectedProjectId(null); }}
                      className="px-2.5 rounded-lg border border-sand text-xs text-bark hover:border-terracotta hover:text-terracotta transition-colors"
                      title="Pick from list"
                    >
                      ↩
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Start + End time */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                Start Time
              </label>
              <input
                type="datetime-local"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-bark mb-1">
                End Time
              </label>
              <input
                type="datetime-local"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta"
              />
            </div>
          </div>

          {/* Memos */}
          <div>
            <label className="block text-[11px] font-semibold text-bark mb-1">
              Client Memo
            </label>
            <textarea
              value={clientMemo}
              onChange={(e) => setClientMemo(limitToWords(e.target.value, CLIENT_MEMO_WORD_LIMIT))}
              rows={2}
              className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta resize-none"
              placeholder="Visible to client..."
            />
            <p className="text-[10px] text-stone mt-1">
              {Math.max(0, CLIENT_MEMO_WORD_LIMIT - countWords(clientMemo))} words remaining
            </p>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-bark mb-1">
              Internal Memo
            </label>
            <textarea
              value={internalMemo}
              onChange={(e) => setInternalMemo(e.target.value)}
              rows={2}
              className="w-full rounded-lg border border-sand px-3 py-2 text-sm text-espresso outline-none transition-colors focus:border-terracotta resize-none"
              placeholder="Internal notes..."
            />
          </div>

          {/* Progress Status */}
          <div>
            <label className="block text-[11px] font-semibold text-bark mb-1">
              Progress
            </label>
            <div className="flex gap-2">
              {[
                { value: "in_progress", label: "In Progress", color: "bg-terracotta text-white border-terracotta" },
                { value: "completed", label: "Completed", color: "bg-sage text-white border-sage" },
                { value: "on_hold", label: "On Hold", color: "bg-amber text-white border-amber" },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setProgress(progress === opt.value ? "" : opt.value)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-all border ${
                    progress === opt.value
                      ? opt.color
                      : "border-sand bg-white text-bark hover:border-terracotta"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Error */}
          {error && (
            <div className="rounded-lg bg-terracotta-soft px-3 py-2 text-xs text-terracotta">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-parchment px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-lg border border-sand px-4 py-2 text-[13px] font-medium text-walnut transition-all hover:border-terracotta hover:text-terracotta"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840] disabled:opacity-50"
          >
            {saving ? "Saving..." : isCreate ? (isVA ? "Submit for Approval" : "Add Entry") : "Save Changes"}
          </button>
        </div>
      </div>
    </div>
  );
}
