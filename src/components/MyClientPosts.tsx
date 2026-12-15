"use client";

import { useEffect, useState } from "react";
import { ORG_BROADCAST_STYLES, type OrgBroadcastCategory } from "@/lib/orgBroadcasts";

// What the client teams a VA works for have posted for them — shown above the
// agency's own posts (or SOPs) in the matching VA Portal tab, labelled with the client's name.
// Renders nothing for anyone who isn't on a client team (/api/my-client-posts
// returns empty lists), so the agency-only portal is unchanged.

type Broadcast = {
  id: string;
  orgName: string;
  title: string;
  body: string;
  link: string | null;
  category: OrgBroadcastCategory;
  pinned: boolean;
  createdAt: string;
  acknowledged: boolean;
};
type Resource = { id: string; orgName: string; title: string; content: string | null; url: string | null };

export default function MyClientPosts(
  props: { kind: "resources" } | { kind: "broadcasts"; categories: OrgBroadcastCategory[] }
) {
  const { kind } = props;
  const [allBroadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [resources, setResources] = useState<Resource[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [acking, setAcking] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/my-client-posts", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { broadcasts: [], resources: [] }))
      .then((d: { broadcasts?: Broadcast[]; resources?: Resource[] }) => {
        if (cancelled) return;
        setBroadcasts(d.broadcasts ?? []);
        setResources(d.resources ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const ack = async (id: string) => {
    setAcking(id);
    const res = await fetch("/api/my-client-posts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ broadcastId: id }),
    });
    setAcking(null);
    if (res.ok) setBroadcasts((prev) => prev.map((b) => (b.id === id ? { ...b, acknowledged: true } : b)));
  };

  const broadcasts =
    props.kind === "broadcasts" ? allBroadcasts.filter((b) => props.categories.includes(b.category)) : [];
  const items = kind === "broadcasts" ? broadcasts : resources;
  if (items.length === 0) return null;

  return (
    <div className="mb-6 rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
          {kind === "broadcasts" ? "From your clients" : "Client SOPs"}
        </h3>
        {kind === "broadcasts" && broadcasts.some((b) => !b.acknowledged) && (
          <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-terracotta-soft text-terracotta border border-terracotta/20">
            {broadcasts.filter((b) => !b.acknowledged).length} new
          </span>
        )}
      </div>
      <div className="space-y-2">
        {kind === "broadcasts"
          ? broadcasts.map((b) => {
              const isOpen = openId === b.id || !b.acknowledged;
              return (
                <div key={b.id} className="rounded-lg border border-sand bg-white">
                  <button
                    type="button"
                    onClick={() => setOpenId(openId === b.id ? null : b.id)}
                    className="w-full text-left flex flex-col gap-1.5 py-2.5 px-3 rounded-lg hover:bg-cream transition-colors"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[13px] font-semibold text-espresso leading-tight">{b.title}</span>
                      <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-clay-rose-soft text-clay-rose border-clay-rose/20 shrink-0">
                        {b.orgName}
                      </span>
                    </div>
                    <div className="text-[11px] text-stone/80">
                      {b.pinned ? "📌 Pinned · " : ""}
                      {ORG_BROADCAST_STYLES[b.category]?.label ?? "Post"} ·{" "}
                      {new Date(b.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                      {b.acknowledged ? " · ✓ Got it" : ""}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="border-t border-sand px-3 py-3 space-y-2">
                      <p className="text-[12px] text-espresso whitespace-pre-wrap">{b.body}</p>
                      {b.link && (
                        <a href={b.link} target="_blank" rel="noopener noreferrer" className="block text-[12px] text-terracotta hover:underline break-all">
                          {b.link}
                        </a>
                      )}
                      {!b.acknowledged && (
                        <button
                          onClick={() => ack(b.id)}
                          disabled={acking === b.id}
                          className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                        >
                          {acking === b.id ? "Saving…" : "Got it"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          : resources.map((r) => {
              const isOpen = openId === r.id;
              return (
                <div key={r.id} className="rounded-lg border border-sand bg-white">
                  <button
                    type="button"
                    onClick={() => setOpenId(isOpen ? null : r.id)}
                    className="w-full text-left flex items-start justify-between gap-2 py-2.5 px-3 rounded-lg hover:bg-cream transition-colors"
                  >
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{r.title}</span>
                    <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-clay-rose-soft text-clay-rose border-clay-rose/20 shrink-0">
                      {r.orgName}
                    </span>
                  </button>
                  {isOpen && (
                    <div className="border-t border-sand px-3 py-3 space-y-2">
                      {r.content && <p className="text-[12px] text-espresso whitespace-pre-wrap">{r.content}</p>}
                      {r.url && (
                        <a href={r.url} target="_blank" rel="noopener noreferrer" className="block text-[12px] text-terracotta hover:underline break-all">
                          {r.url}
                        </a>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
      </div>
    </div>
  );
}
