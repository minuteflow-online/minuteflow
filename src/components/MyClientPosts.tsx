"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { ORG_BROADCAST_STYLES, type OrgBroadcastCategory } from "@/lib/orgBroadcasts";
import { useToast } from "@/contexts/ToastProvider";

// One place at a time in the VA Portal (Neil, 2026-12-15): while a VA works for a
// client, a tab shows that client's posts (or SOPs) and nothing from the agency.
// While they work for the agency it shows the agency's own content, passed as
// `children`, so the agency-only portal is unchanged.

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
  props: { children: ReactNode } & (
    | { kind: "resources" }
    | { kind: "broadcasts"; categories: OrgBroadcastCategory[] }
  )
) {
  const { kind } = props;
  const { showToast } = useToast();
  const [allBroadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [resources, setResources] = useState<Resource[]>([]);
  // null until we know where they're working, so agency posts never flash up first
  const [place, setPlace] = useState<{ client: boolean; teamName: string | null } | null>(null);
  // Set when they came from an agency post's link or notification
  const agencyLink = useSearchParams().get("broadcast");
  const [openId, setOpenId] = useState<string | null>(null);
  const [acking, setAcking] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/my-client-posts", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: { broadcasts?: Broadcast[]; resources?: Resource[]; clientPlace?: boolean; teamName?: string | null }) => {
        if (cancelled) return;
        setBroadcasts(d.broadcasts ?? []);
        setResources(d.resources ?? []);
        setPlace({ client: d.clientPlace ?? false, teamName: d.teamName ?? null });
      })
      // Safe to fall back to the agency view: the server leaves agency posts out
      // for a VA working for a client.
      .catch(() => {
        if (!cancelled) setPlace({ client: false, teamName: null });
      });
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
    if (res.ok) {
      setBroadcasts((prev) => prev.map((b) => (b.id === id ? { ...b, acknowledged: true } : b)));
      showToast("success", "Marked as read");
    } else {
      showToast("error", "Couldn't save that. Please try again.");
    }
  };

  const broadcasts =
    props.kind === "broadcasts" ? allBroadcasts.filter((b) => props.categories.includes(b.category)) : [];
  const items = kind === "broadcasts" ? broadcasts : resources;

  if (!place) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading…
      </div>
    );
  }
  if (!place.client) return <>{props.children}</>;

  const team = place.teamName ?? "your client";
  const agencyLinkNote = kind === "broadcasts" && agencyLink && (
    <div className="mb-6 max-w-4xl rounded-lg border border-sand bg-parchment px-4 py-3 text-xs text-walnut">
      That post is from the agency. Switch &ldquo;Working for&rdquo; at the top to the agency to read it.
    </div>
  );
  if (items.length === 0) {
    return (
      <>
        {agencyLinkNote}
        <div className="flex max-w-4xl flex-col items-center justify-center py-16 text-center">
          <p className="text-sm font-medium text-espresso">Nothing here yet</p>
          <p className="mt-1 text-xs text-stone">What {team} posts for you will appear here.</p>
        </div>
      </>
    );
  }

  return (
    <>
    {agencyLinkNote}
    <div className="mb-6 max-w-4xl rounded-xl border border-sand bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
          {kind === "broadcasts" ? `From ${team}` : `${team} SOPs`}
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
    </>
  );
}
