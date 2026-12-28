"use client";

import { useCallback, useEffect, useState } from "react";
import { ORG_JOINED_EVENT } from "@/lib/orgInviteEvents";
import { sharedGet } from "@/lib/sharedGet";
import { seededWorkContext } from "@/hooks/useWorkPlace";

type Place = { id: string | null; name: string };
type Ctx = { options: Place[]; current: Place | null; canSwitch: boolean; taskRunning: boolean };

/**
 * "Working for" — the client switcher (Toni, 2026-12-10). A VA in the agency
 * and/or several client teams works in one place at a time. Hidden for anyone
 * with only one place. Switching is refused while a task is running, so time
 * never carries from one client to another.
 */
export default function WorkContextSwitcher() {
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await sharedGet("/api/work-context").catch(() => null);
    if (res?.ok) setCtx((await res.json()) as Ctx);
  }, []);

  useEffect(() => {
    // The layout sent this page's answer with it — no need to ask again.
    const seeded = seededWorkContext();
    if (seeded?.current && seeded.options) {
      setCtx({
        options: seeded.options,
        current: { id: seeded.current.id ?? null, name: seeded.current.name ?? "" },
        canSwitch: Boolean(seeded.canSwitch),
        taskRunning: Boolean(seeded.taskRunning),
      });
    } else {
      void load();
    }
    const onJoined = () => void load();
    window.addEventListener(ORG_JOINED_EVENT, onJoined);
    return () => window.removeEventListener(ORG_JOINED_EVENT, onJoined);
  }, [load]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  if (!ctx?.canSwitch || !ctx.current) return null;

  const switchTo = async (value: string) => {
    const organizationId = value === "agency" ? null : value;
    if (organizationId === ctx.current?.id) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/work-context", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId }),
      });
      const json = (await res.json().catch(() => ({}))) as Ctx & { error?: string };
      if (!res.ok) {
        setNotice(json.error ?? "Couldn't switch right now.");
        await load();
        return;
      }
      setCtx(json);
      // Every board (tasks, accounts, Quick Pick, message board, Available
      // Tasks) is scoped to the current place on the server — reload so
      // nothing from the previous place stays on screen.
      window.location.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex items-center gap-1.5">
      <span className="hidden whitespace-nowrap text-[10px] font-semibold uppercase tracking-wide text-walnut lg:inline">
        Working for
      </span>
      <select
        value={ctx.current.id ?? "agency"}
        disabled={busy}
        onChange={(e) => void switchTo(e.target.value)}
        title="You work in one place at a time. Tasks, time and screenshots go to the one picked here."
        className="max-w-[160px] rounded-lg border border-sand px-2 py-1 text-[11px] font-semibold text-espresso outline-none bg-white disabled:opacity-50"
      >
        {ctx.options.map((o) => (
          <option key={o.id ?? "agency"} value={o.id ?? "agency"}>
            {o.name}
          </option>
        ))}
      </select>
      {notice && (
        <div className="absolute right-0 top-full z-50 mt-2 w-64 rounded-lg border border-terracotta/30 bg-terracotta-soft px-3 py-2 text-[11px] text-terracotta shadow-sm">
          {notice}
        </div>
      )}
    </div>
  );
}
