"use client";

import { useState } from "react";

// Who changed a broadcast, when, and what — shown on demand under an admin card.

interface HistoryEntry {
  id: string;
  action: "created" | "edited" | "follow_up" | "deleted" | "reminded";
  created_at: string;
  actor: string;
  details: {
    changed?: Record<string, { from: unknown; to: unknown }>;
    body_changed?: boolean;
    sent?: "all" | "new" | "none";
    reminded?: number;
  };
  recipients_from: string | null;
  recipients_to: string | null;
}

const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  category: "Type",
  status: "Status",
  scheduled_at: "Scheduled for",
  link: "Link",
  image_url: "Image",
  tags: "Accounts",
  magic_word: "Magic word",
  require_word: "Magic word required",
  pinned: "Pinned",
  shared_with: "Shared with",
  sort_order: "Sort order",
};

const ACTION_LABELS: Record<HistoryEntry["action"], string> = {
  created: "Created",
  edited: "Edited",
  follow_up: "Posted a follow-up",
  deleted: "Deleted",
  reminded: "Sent reminders",
};

const SENT_LABELS = { all: "Sent to everyone it's addressed to", new: "Sent only to people just added", none: "Not sent again" };

function show(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

function fmtWhen(iso: string) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function BroadcastHistory({ broadcastId }: { broadcastId: string }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (!next || history) return;
    try {
      const res = await fetch(`/api/broadcasts/history?id=${encodeURIComponent(broadcastId)}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't load the history");
      setHistory(d.history ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the history");
    }
  };

  return (
    <div className="mt-3">
      <button
        onClick={toggle}
        className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors cursor-pointer"
      >
        {open ? "Hide history" : "History"}
      </button>

      {open && (
        <div className="mt-2 rounded-lg border border-sand bg-cream p-3 space-y-2">
          {error && <p className="text-xs text-red-500">{error}</p>}
          {!error && !history && <p className="text-[11px] text-stone">Loading…</p>}
          {history && history.length === 0 && (
            <p className="text-[11px] text-stone">No changes recorded yet. History starts from now on.</p>
          )}
          {history?.map((h) => (
            <div key={h.id} className="border-b border-sand last:border-0 pb-2 last:pb-0">
              <p className="text-[11px] text-stone">
                <span className="font-semibold text-espresso">{h.actor}</span> · {ACTION_LABELS[h.action]} ·{" "}
                {fmtWhen(h.created_at)}
              </p>
              <ul className="mt-1 space-y-0.5 text-[11px] text-walnut">
                {h.recipients_to !== null && h.recipients_from !== h.recipients_to && (
                  <li>
                    Send to: {h.action === "created" ? "" : `${h.recipients_from ?? "—"} → `}
                    <span className="font-semibold">{h.recipients_to}</span>
                  </li>
                )}
                {Object.entries(h.details.changed ?? {})
                  .filter(([k]) => !(h.action === "created" && k === "status"))
                  .map(([k, v]) => (
                    <li key={k}>
                      {FIELD_LABELS[k] ?? k}: {show(v.from)} → <span className="font-semibold">{show(v.to)}</span>
                    </li>
                  ))}
                {h.details.body_changed && h.action === "edited" && <li>Message text changed</li>}
                {h.details.sent && h.action !== "deleted" && <li>{SENT_LABELS[h.details.sent]}</li>}
                {h.action === "reminded" && <li>Reminded {h.details.reminded ?? 0} people</li>}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
