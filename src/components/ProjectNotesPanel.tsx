"use client";

import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/contexts/ToastProvider";

type Note = {
  id: string;
  body: string;
  shared_with_client: boolean;
  created_at: string;
  updated_at: string;
  author: string;
  canEdit: boolean;
};

function formatWhen(iso: string) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Internal notes on an Objective/Operation (CoVAP manual, Appendix B MF05).
 * Private to staff unless a note is switched to "Shared with client". The
 * server (/api/projects/notes) decides what a client gets — only shared
 * notes, read-only — so this component never has to hide anything itself.
 */
export default function ProjectNotesPanel({ projectId, isClient = false }: { projectId: string; isClient?: boolean }) {
  const { showToast } = useToast();
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [draftShared, setDraftShared] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/notes?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      const d = await res.json().catch(() => ({}));
      setNotes(res.ok ? ((d.notes ?? []) as Note[]) : []);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setLoading(true);
    setNotes([]);
    setDraft("");
    setDraftShared(false);
    setEditingId(null);
    void load();
  }, [load]);

  const addNote = async () => {
    const body = draft.trim();
    if (!body) return;
    setSaving(true);
    try {
      const res = await fetch("/api/projects/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, body, shared_with_client: draftShared }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast("error", d.error || "Couldn't save the note.");
        return;
      }
      setNotes((prev) => [d.note as Note, ...prev]);
      setDraft("");
      setDraftShared(false);
      showToast("success", draftShared ? "Note added — shared with the client" : "Note added");
    } finally {
      setSaving(false);
    }
  };

  const patchNote = async (id: string, changes: { body?: string; shared_with_client?: boolean }, okMessage: string) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/projects/notes?id=${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast("error", d.error || "Couldn't update the note.");
        return false;
      }
      setNotes((prev) => prev.map((n) => (n.id === id ? (d.note as Note) : n)));
      showToast("success", okMessage);
      return true;
    } finally {
      setBusyId(null);
    }
  };

  const deleteNote = async (id: string) => {
    if (!window.confirm("Delete this note?")) return;
    setBusyId(id);
    try {
      const res = await fetch(`/api/projects/notes?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        showToast("error", d.error || "Couldn't delete the note.");
        return;
      }
      setNotes((prev) => prev.filter((n) => n.id !== id));
      showToast("success", "Note deleted");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">{isClient ? "Notes from the team" : "Internal notes"}</h3>
      </div>
      {!isClient && (
        <p className="text-[11px] text-stone">
          Private to the team. Switch a note to <span className="font-semibold">Shared with client</span> to let the client see it.
        </p>
      )}

      {!isClient && (
        <div className="space-y-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={5000}
            rows={2}
            placeholder="Add a note…"
            className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white resize-none"
          />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-walnut cursor-pointer">
              <input type="checkbox" checked={draftShared} onChange={(e) => setDraftShared(e.target.checked)} />
              Share with client
            </label>
            <button
              type="button"
              onClick={() => void addNote()}
              disabled={saving || !draft.trim()}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : "Add note"}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className="text-[11px] text-stone">Loading notes…</p>
      ) : notes.length === 0 ? (
        <p className="text-[11px] text-stone">{isClient ? "No notes shared yet." : "No notes yet."}</p>
      ) : (
        <div className="space-y-2">
          {notes.map((n) => (
            <div key={n.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
              <div className="flex items-start justify-between gap-2">
                <span className="text-[11px] text-stone/80">
                  {n.author} · {formatWhen(n.created_at)}
                  {n.updated_at !== n.created_at && " · edited"}
                </span>
                {!isClient && (
                  n.shared_with_client ? (
                    <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-sky-50 text-sky-600 border border-sky-200">Shared with client</span>
                  ) : (
                    <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-stone/10 text-stone border border-stone/20">Private</span>
                  )
                )}
              </div>
              {editingId === n.id ? (
                <div className="space-y-1.5">
                  <textarea
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    maxLength={5000}
                    rows={3}
                    className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white resize-none"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busyId === n.id || !editText.trim()}
                      onClick={async () => {
                        if (await patchNote(n.id, { body: editText }, "Note updated")) setEditingId(null);
                      }}
                      className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                    >
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <p className="text-[13px] text-espresso whitespace-pre-wrap break-words">{n.body}</p>
              )}
              {n.canEdit && editingId !== n.id && (
                <div className="flex items-center gap-3 text-[11px]">
                  <button
                    type="button"
                    disabled={busyId === n.id}
                    onClick={() =>
                      void patchNote(
                        n.id,
                        { shared_with_client: !n.shared_with_client },
                        n.shared_with_client ? "Note is private again" : "Note shared with the client"
                      )
                    }
                    className="font-semibold text-walnut hover:text-espresso disabled:opacity-50"
                  >
                    {n.shared_with_client ? "Make private" : "Share with client"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setEditingId(n.id); setEditText(n.body); }}
                    className="font-semibold text-walnut hover:text-espresso"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busyId === n.id}
                    onClick={() => void deleteNote(n.id)}
                    className="font-semibold text-terracotta hover:underline disabled:opacity-50"
                  >
                    Delete
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
