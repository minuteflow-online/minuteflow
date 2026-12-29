"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/contexts/ToastProvider";

// A client's own SOPs / guides / links for their VAs. Data:
// /api/client-admin/resources (this org only). VAs see them in Portal → SOPs
// under the client's name.

type Resource = { id: string; title: string; content: string | null; url: string | null; updated_at: string };

const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";
const LABEL = "text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1";
const BTN_PRIMARY = "px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50";
const BTN_SECONDARY = "px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors";

function ResourceForm({
  initial,
  saving,
  error,
  onSave,
  onCancel,
}: {
  initial?: Resource;
  saving: boolean;
  error: string;
  onSave: (v: { title: string; content: string; url: string }) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [content, setContent] = useState(initial?.content ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  return (
    <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
      <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">{initial ? "Edit Resource" : "New Resource"}</h3>
      <div>
        <p className={LABEL}>Title</p>
        <input value={title} onChange={(e) => setTitle(e.target.value)} className={INPUT} placeholder="e.g. How we handle refund emails" />
      </div>
      <div>
        <p className={LABEL}>Content</p>
        <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={6} className={INPUT} placeholder="Steps, notes, anything your VAs should follow" />
      </div>
      <div>
        <p className={LABEL}>Link (optional)</p>
        <input value={url} onChange={(e) => setUrl(e.target.value)} className={INPUT} placeholder="https:// (Google Doc, Loom video, …)" />
      </div>
      <div className="flex items-center gap-3">
        <button onClick={() => onSave({ title, content, url })} disabled={saving || !title.trim()} className={BTN_PRIMARY}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button onClick={onCancel} className={BTN_SECONDARY}>
          Cancel
        </button>
        {error && <p className="text-xs font-medium text-terracotta">{error}</p>}
      </div>
    </div>
  );
}

export default function ClientResourcesPanel() {
  const [resources, setResources] = useState<Resource[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [editing, setEditing] = useState<Resource | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const { showToast } = useToast();

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/resources", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { resources: [] }))
      .then((d: { resources?: Resource[] }) => {
        if (!cancelled) setResources(d.resources ?? []);
      })
      .catch(() => {
        if (!cancelled) setResources([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const save = async (v: { title: string; content: string; url: string }) => {
    setSaving(true);
    setError("");
    const isNew = editing === "new";
    const res = await fetch("/api/client-admin/resources", {
      method: isNew ? "POST" : "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(isNew ? v : { ...v, id: (editing as Resource).id }),
    });
    const data = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) {
      setError(data.error || "Could not save.");
      return;
    }
    setEditing(null);
    showToast("success", isNew ? "Resource added" : "Resource updated");
    setReloadKey((k) => k + 1);
  };

  const remove = async (id: string) => {
    setConfirmDelete(null);
    const res = await fetch("/api/client-admin/resources", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => null);
    if (res?.ok) showToast("success", "Resource deleted");
    else showToast("error", "Couldn't delete that resource. Please try again.");
    setReloadKey((k) => k + 1);
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-stone">SOPs, guides and links for your VAs. They find them in their Portal under SOPs.</p>
        {editing === null && (
          <button
            onClick={() => { setError(""); setEditing("new"); }}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-terracotta/90 transition-colors"
          >
            + Add Resource
          </button>
        )}
      </div>

      {editing !== null && (
        <ResourceForm
          key={editing === "new" ? "new" : editing.id}
          initial={editing === "new" ? undefined : editing}
          saving={saving}
          error={error}
          onSave={save}
          onCancel={() => setEditing(null)}
        />
      )}

      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Your Resources</h3>
        {resources === null ? (
          <div className="flex items-center gap-2 py-4 text-sm text-stone">
            <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
            Loading...
          </div>
        ) : resources.length === 0 ? (
          <p className="text-[12px] text-stone">Nothing yet. Add your first SOP or guide.</p>
        ) : (
          <div className="space-y-2">
            {resources.map((r) => {
              const isOpen = openId === r.id;
              return (
                <div key={r.id} className="rounded-lg border border-sand bg-white">
                  <button
                    type="button"
                    onClick={() => setOpenId(isOpen ? null : r.id)}
                    className="w-full text-left flex items-start justify-between gap-2 py-2.5 px-3 rounded-lg hover:bg-cream transition-colors"
                  >
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{r.title}</span>
                    <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-slate-blue-soft text-slate-blue border-slate-blue/20 shrink-0">
                      SOP
                    </span>
                  </button>
                  {isOpen && (
                    <div className="border-t border-sand px-3 py-3 space-y-2">
                      {r.content && <p className="text-[12px] text-espresso whitespace-pre-wrap">{r.content}</p>}
                      {r.url && (
                        <a href={r.url} target="_blank" rel="noopener noreferrer" className="text-[12px] text-terracotta hover:underline break-all">
                          {r.url}
                        </a>
                      )}
                      <div className="flex items-center gap-2 pt-1">
                        <button onClick={() => { setError(""); setEditing(r); }} className={BTN_SECONDARY}>
                          Edit
                        </button>
                        {confirmDelete === r.id ? (
                          <>
                            <span className="text-[11px] text-terracotta">Delete this resource?</span>
                            <button onClick={() => remove(r.id)} className="px-3 py-1 rounded-lg bg-terracotta text-white text-[10px] font-semibold">
                              Delete
                            </button>
                            <button onClick={() => setConfirmDelete(null)} className={BTN_SECONDARY}>
                              Keep
                            </button>
                          </>
                        ) : (
                          <button onClick={() => setConfirmDelete(r.id)} className={BTN_SECONDARY}>
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
