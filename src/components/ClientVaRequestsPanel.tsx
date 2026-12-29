"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/contexts/ToastProvider";

// Requests the client's VAs sent to them — time off, short day, shift change,
// general — with Approve / Decline / Reply. Data: /api/client-admin/va-requests
// (this org only). The VA is notified of the answer.

type Req = {
  id: number;
  va_name: string;
  type: "time_off" | "schedule_change" | "general";
  subject: string;
  message: string;
  start_date: string | null;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  status: "pending" | "approved" | "denied" | "noted";
  client_notes: string | null;
  reviewer_name: string | null;
  reviewed_at: string | null;
  created_at: string;
};

export const REQUEST_TYPE_LABEL: Record<string, string> = {
  time_off: "Time Off",
  schedule_change: "Change Shift",
  general: "General",
};

export const REQUEST_STATUS_BADGE: Record<string, { cls: string; label: string }> = {
  pending: { cls: "bg-amber-soft text-amber border-amber-200", label: "Pending" },
  approved: { cls: "bg-sage-soft text-sage border-sage/20", label: "Approved" },
  denied: { cls: "bg-terracotta-soft text-terracotta border-terracotta/20", label: "Declined" },
  noted: { cls: "bg-slate-blue-soft text-slate-blue border-slate-blue/20", label: "Noted" },
};

const BADGE = "text-[10px] font-semibold px-2 py-[2px] rounded-full border";
const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";

export function fmtTime(t: string | null): string {
  if (!t) return "";
  const [h, m] = t.split(":").map(Number);
  const p = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m > 0 ? `${h12}:${String(m).padStart(2, "0")}${p}` : `${h12}${p}`;
}

export function fmtDay(d: string | null): string {
  return d ? new Date(`${d}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
}

export function whenLine(r: { start_date: string | null; end_date: string | null; start_time: string | null; end_time: string | null }): string {
  const days = r.start_date
    ? r.end_date && r.end_date !== r.start_date
      ? `${fmtDay(r.start_date)} – ${fmtDay(r.end_date)}`
      : fmtDay(r.start_date)
    : "";
  const hours = r.start_time && r.end_time ? ` · ${fmtTime(r.start_time)}–${fmtTime(r.end_time)}` : "";
  return days + hours;
}

export default function ClientVaRequestsPanel() {
  const [requests, setRequests] = useState<Req[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { showToast } = useToast();

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/va-requests", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { requests: [] }))
      .then((d: { requests?: Req[] }) => {
        if (!cancelled) setRequests(d.requests ?? []);
      })
      .catch(() => {
        if (!cancelled) setRequests([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const review = async (id: number, status: "approved" | "denied" | "noted") => {
    setBusy(`${id}-${status}`);
    setError("");
    const res = await fetch("/api/client-admin/va-requests", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status, notes: notes[id] ?? "" }),
    });
    setBusy(null);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error || "Could not save.");
      return;
    }
    showToast("success", status === "approved" ? "Request approved" : status === "denied" ? "Request declined" : "Marked as noted");
    setReloadKey((k) => k + 1);
  };

  const pending = (requests ?? []).filter((r) => r.status === "pending");
  const past = (requests ?? []).filter((r) => r.status !== "pending");

  const card = (r: Req) => (
    <div key={r.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
      <div className="flex items-start justify-between gap-2">
        <span className="text-[13px] font-semibold text-espresso leading-tight">{r.subject}</span>
        <span className={`${BADGE} shrink-0 ${REQUEST_STATUS_BADGE[r.status].cls}`}>{REQUEST_STATUS_BADGE[r.status].label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone/80">
        <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>{REQUEST_TYPE_LABEL[r.type]}</span>
        <span className="font-semibold text-walnut">{r.va_name}</span>
        {whenLine(r) && <span>· {whenLine(r)}</span>}
        <span>· sent {new Date(r.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>
      </div>
      <p className="text-[12px] text-espresso whitespace-pre-wrap">{r.message}</p>
      {r.status === "pending" ? (
        <div className="space-y-2 pt-1">
          <textarea
            rows={2}
            value={notes[r.id] ?? ""}
            onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value }))}
            placeholder="Reply to the VA (optional)"
            className={INPUT}
          />
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => review(r.id, "approved")}
              disabled={busy !== null}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {busy === `${r.id}-approved` ? "Saving…" : "Approve"}
            </button>
            <button
              onClick={() => review(r.id, "denied")}
              disabled={busy !== null}
              className="px-3 py-1 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-terracotta/90 transition-colors disabled:opacity-50"
            >
              {busy === `${r.id}-denied` ? "Saving…" : "Decline"}
            </button>
            <button
              onClick={() => review(r.id, "noted")}
              disabled={busy !== null}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-50"
            >
              {busy === `${r.id}-noted` ? "Saving…" : "Noted"}
            </button>
          </div>
        </div>
      ) : (
        r.client_notes && (
          <div className="rounded-lg bg-parchment px-3 py-2">
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">
              Your reply{r.reviewer_name ? ` · ${r.reviewer_name}` : ""}
            </p>
            <p className="mt-0.5 text-[12px] text-espresso whitespace-pre-wrap">{r.client_notes}</p>
          </div>
        )
      )}
    </div>
  );

  if (requests === null) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-[12px] text-stone">
        Time off, short days, shift changes and other requests your VAs send you. They&apos;re notified of your answer.
      </p>
      {error && <p className="text-xs font-medium text-terracotta">{error}</p>}
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Waiting on you</h3>
          {pending.length > 0 && (
            <span className={`${BADGE} bg-terracotta-soft text-terracotta border-terracotta/20`}>{pending.length}</span>
          )}
        </div>
        {pending.length === 0 ? (
          <p className="text-[12px] text-stone">No requests waiting.</p>
        ) : (
          <div className="space-y-2">{pending.map(card)}</div>
        )}
      </div>
      {past.length > 0 && (
        <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Answered</h3>
          <div className="space-y-2">{past.map(card)}</div>
        </div>
      )}
    </div>
  );
}
