"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/contexts/ToastProvider";

// Feedback the client's VAs sent to them. Data: /api/client-admin/va-feedback
// (this org only). Marking it reviewed/actioned with a reply notifies the VA.

type Fb = {
  id: number;
  va_name: string;
  category: string;
  subject: string;
  message: string;
  status: "new" | "reviewed" | "actioned";
  client_notes: string | null;
  created_at: string;
};

export const FEEDBACK_CATEGORY_LABEL: Record<string, string> = {
  general: "General",
  suggestion: "Suggestion",
  concern: "Concern",
  appreciation: "Appreciation",
};

export const FEEDBACK_STATUS_BADGE: Record<string, { cls: string; label: string }> = {
  new: { cls: "bg-amber-soft text-amber border-amber-200", label: "New" },
  reviewed: { cls: "bg-parchment text-walnut border-sand", label: "Reviewed" },
  actioned: { cls: "bg-sage-soft text-sage border-sage/20", label: "Actioned" },
};

const BADGE = "text-[10px] font-semibold px-2 py-[2px] rounded-full border";
const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";

export default function ClientVaFeedbackPanel() {
  const [items, setItems] = useState<Fb[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const { showToast } = useToast();

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/va-feedback", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { feedback: [] }))
      .then((d: { feedback?: Fb[] }) => {
        if (!cancelled) setItems(d.feedback ?? []);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const mark = async (id: number, status: "reviewed" | "actioned") => {
    setBusy(`${id}-${status}`);
    const res = await fetch("/api/client-admin/va-feedback", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status, notes: notes[id] ?? "" }),
    }).catch(() => null);
    setBusy(null);
    if (res?.ok) showToast("success", status === "actioned" ? "Marked as actioned" : "Marked as reviewed");
    else showToast("error", "Couldn't save that. Please try again.");
    setReloadKey((k) => k + 1);
  };

  if (items === null) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-[12px] text-stone">Suggestions, concerns and appreciation your VAs send you.</p>
      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">From your VAs</h3>
        {items.length === 0 ? (
          <p className="text-[12px] text-stone">No feedback yet.</p>
        ) : (
          <div className="space-y-2">
            {items.map((f) => (
              <div key={f.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[13px] font-semibold text-espresso leading-tight">{f.subject}</span>
                  <span className={`${BADGE} shrink-0 ${FEEDBACK_STATUS_BADGE[f.status].cls}`}>{FEEDBACK_STATUS_BADGE[f.status].label}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone/80">
                  <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>{FEEDBACK_CATEGORY_LABEL[f.category] ?? f.category}</span>
                  <span className="font-semibold text-walnut">{f.va_name}</span>
                  <span>· {new Date(f.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>
                </div>
                <p className="text-[12px] text-espresso whitespace-pre-wrap">{f.message}</p>
                {f.status === "new" ? (
                  <div className="space-y-2 pt-1">
                    <textarea
                      rows={2}
                      value={notes[f.id] ?? ""}
                      onChange={(e) => setNotes((n) => ({ ...n, [f.id]: e.target.value }))}
                      placeholder="Reply to the VA (optional)"
                      className={INPUT}
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={() => mark(f.id, "reviewed")}
                        disabled={busy !== null}
                        className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-50"
                      >
                        {busy === `${f.id}-reviewed` ? "Saving…" : "Mark reviewed"}
                      </button>
                      <button
                        onClick={() => mark(f.id, "actioned")}
                        disabled={busy !== null}
                        className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                      >
                        {busy === `${f.id}-actioned` ? "Saving…" : "Actioned"}
                      </button>
                    </div>
                  </div>
                ) : (
                  f.client_notes && (
                    <div className="rounded-lg bg-parchment px-3 py-2">
                      <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Your reply</p>
                      <p className="mt-0.5 text-[12px] text-espresso whitespace-pre-wrap">{f.client_notes}</p>
                    </div>
                  )
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
