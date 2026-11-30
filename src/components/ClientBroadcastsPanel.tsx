"use client";

import { useEffect, useState } from "react";

// A client's announcements to their own VAs. Data: /api/client-admin/broadcasts
// (this org only). Each VA gets a bell + Telegram note and sees the post in
// their Portal → Memos, where they press "Got it"; this list shows who has.

type Person = { id: string; name: string };
type Broadcast = {
  id: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  authorName: string | null;
  toEveryone: boolean;
  acknowledged: (Person & { at: string })[];
  pending: Person[];
};

const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";
const LABEL = "text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1";
const BTN_PRIMARY = "px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50";
const BTN_SECONDARY = "px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors";

function fmt(iso: string) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function ClientBroadcastsPanel() {
  const [vas, setVas] = useState<Person[]>([]);
  const [broadcasts, setBroadcasts] = useState<Broadcast[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [link, setLink] = useState("");
  const [everyone, setEveryone] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/broadcasts", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { vas: [], broadcasts: [] }))
      .then((d: { vas?: Person[]; broadcasts?: Broadcast[] }) => {
        if (cancelled) return;
        setVas(d.vas ?? []);
        setBroadcasts(d.broadcasts ?? []);
      })
      .catch(() => {
        if (!cancelled) setBroadcasts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const reset = () => {
    setTitle("");
    setBody("");
    setLink("");
    setEveryone(true);
    setPicked(new Set());
    setError("");
  };

  const publish = async () => {
    setSaving(true);
    setError("");
    const res = await fetch("/api/client-admin/broadcasts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body, link, recipientIds: everyone ? undefined : Array.from(picked) }),
    });
    const data = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) {
      setError(data.error || "Could not publish.");
      return;
    }
    reset();
    setShowForm(false);
    setReloadKey((k) => k + 1);
  };

  const remove = async (id: string) => {
    setConfirmDelete(null);
    await fetch("/api/client-admin/broadcasts", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    setReloadKey((k) => k + 1);
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-stone">
          Announcements to your VAs. Each one gets a notification and confirms with &quot;Got it&quot;.
        </p>
        {!showForm && (
          <button
            onClick={() => setShowForm(true)}
            disabled={vas.length === 0}
            title={vas.length === 0 ? "Add a VA to your team first" : undefined}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-terracotta/90 transition-colors disabled:opacity-50"
          >
            + New Broadcast
          </button>
        )}
      </div>

      {showForm && (
        <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">New Broadcast</h3>
            <button
              onClick={() => { reset(); setShowForm(false); }}
              className="text-bark hover:text-terracotta text-lg leading-none cursor-pointer"
            >
              &times;
            </button>
          </div>
          <div>
            <p className={LABEL}>Title</p>
            <input value={title} onChange={(e) => setTitle(e.target.value)} className={INPUT} placeholder="e.g. New process for client emails" />
          </div>
          <div>
            <p className={LABEL}>Message</p>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={5} className={INPUT} />
          </div>
          <div>
            <p className={LABEL}>Link (optional)</p>
            <input value={link} onChange={(e) => setLink(e.target.value)} className={INPUT} placeholder="https://" />
          </div>
          <div>
            <p className={LABEL}>Send to</p>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setEveryone(true)}
                className={`px-3 py-1 rounded-lg text-[10px] font-semibold transition-colors ${everyone ? "bg-sage text-white" : "bg-stone/10 text-stone hover:bg-stone/20"}`}
              >
                All my VAs
              </button>
              <button
                type="button"
                onClick={() => setEveryone(false)}
                className={`px-3 py-1 rounded-lg text-[10px] font-semibold transition-colors ${!everyone ? "bg-sage text-white" : "bg-stone/10 text-stone hover:bg-stone/20"}`}
              >
                Pick VAs
              </button>
            </div>
            {!everyone && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {vas.map((v) => {
                  const on = picked.has(v.id);
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() =>
                        setPicked((prev) => {
                          const next = new Set(prev);
                          if (next.has(v.id)) next.delete(v.id);
                          else next.add(v.id);
                          return next;
                        })
                      }
                      className={`px-2.5 py-1 rounded-full border text-[11px] font-medium transition-colors ${
                        on ? "border-sage bg-sage-soft text-sage" : "border-sand bg-white text-walnut hover:bg-cream"
                      }`}
                    >
                      {v.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button onClick={publish} disabled={saving || !title.trim() || !body.trim()} className={BTN_PRIMARY}>
              {saving ? "Publishing…" : "Publish"}
            </button>
            <button onClick={() => { reset(); setShowForm(false); }} className={BTN_SECONDARY}>
              Cancel
            </button>
            {error && <p className="text-xs font-medium text-terracotta">{error}</p>}
          </div>
        </div>
      )}

      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Sent</h3>
        {broadcasts === null ? (
          <div className="flex items-center gap-2 py-4 text-sm text-stone">
            <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
            Loading...
          </div>
        ) : broadcasts.length === 0 ? (
          <p className="text-[12px] text-stone">
            {vas.length === 0 ? "Add a VA to your team, then send them announcements here." : "No broadcasts yet."}
          </p>
        ) : (
          <div className="space-y-2">
            {broadcasts.map((b) => {
              const total = b.acknowledged.length + b.pending.length;
              const isOpen = openId === b.id;
              return (
                <div key={b.id} className="rounded-lg border border-sand bg-white">
                  <button
                    type="button"
                    onClick={() => setOpenId(isOpen ? null : b.id)}
                    className="w-full text-left flex flex-col gap-1.5 py-2.5 px-3 rounded-lg hover:bg-cream transition-colors"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[13px] font-semibold text-espresso leading-tight">{b.title}</span>
                      <span
                        className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border shrink-0 ${
                          total > 0 && b.pending.length === 0
                            ? "bg-sage-soft text-sage border-sage/20"
                            : "bg-amber-soft text-amber border-amber-200"
                        }`}
                      >
                        {b.acknowledged.length}/{total} got it
                      </span>
                    </div>
                    <div className="text-[11px] text-stone/80">
                      {fmt(b.createdAt)} · {b.toEveryone ? "All VAs" : `${total} VA${total !== 1 ? "s" : ""}`}
                      {b.authorName ? ` · by ${b.authorName}` : ""}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="border-t border-sand px-3 py-3 space-y-3">
                      <p className="text-[12px] text-espresso whitespace-pre-wrap">{b.body}</p>
                      {b.link && (
                        <a href={b.link} target="_blank" rel="noopener noreferrer" className="text-[12px] text-terracotta hover:underline break-all">
                          {b.link}
                        </a>
                      )}
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <p className={LABEL}>Got it</p>
                          {b.acknowledged.length === 0 ? (
                            <p className="text-[11px] text-stone">No one yet</p>
                          ) : (
                            b.acknowledged.map((p) => (
                              <p key={p.id} className="text-[12px] text-espresso">✓ {p.name}</p>
                            ))
                          )}
                        </div>
                        <div>
                          <p className={LABEL}>Waiting on</p>
                          {b.pending.length === 0 ? (
                            <p className="text-[11px] text-stone">Everyone has seen it</p>
                          ) : (
                            b.pending.map((p) => (
                              <p key={p.id} className="text-[12px] text-bark">{p.name}</p>
                            ))
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {confirmDelete === b.id ? (
                          <>
                            <span className="text-[11px] text-terracotta">Delete this broadcast?</span>
                            <button onClick={() => remove(b.id)} className="px-3 py-1 rounded-lg bg-terracotta text-white text-[10px] font-semibold">
                              Delete
                            </button>
                            <button onClick={() => setConfirmDelete(null)} className={BTN_SECONDARY}>
                              Keep
                            </button>
                          </>
                        ) : (
                          <button onClick={() => setConfirmDelete(b.id)} className={BTN_SECONDARY}>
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
