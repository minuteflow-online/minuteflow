"use client";

import { useEffect, useMemo, useState } from "react";
import type { TaskVarianceInfo } from "@/lib/timeVariance";

const BATCH = 500;
const EMPTY: Map<number, TaskVarianceInfo> = new Map();

/**
 * Estimate vs actual for a set of assigned tasks, from
 * /api/assigned-tasks/variance (same numbers as the Submit window). Tasks the
 * caller can't see, or that fail to load, are simply missing from the map —
 * callers render nothing for a miss.
 */
export function useTaskVariances(taskIds: Array<number | null | undefined>): Map<number, TaskVarianceInfo> {
  // Stable key so a re-render with the same ids doesn't refetch.
  const key = useMemo(
    () =>
      [...new Set(taskIds.filter((id): id is number => typeof id === "number" && id > 0))]
        .sort((a, b) => a - b)
        .join(","),
    [taskIds]
  );
  // Tagged with the ids it was loaded for, so a stale result is never shown.
  const [loaded, setLoaded] = useState<{ key: string; map: Map<number, TaskVarianceInfo> }>({ key: "", map: EMPTY });

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const ids = key.split(",");
    (async () => {
      const next = new Map<number, TaskVarianceInfo>();
      for (let i = 0; i < ids.length; i += BATCH) {
        const res = await fetch(`/api/assigned-tasks/variance?ids=${ids.slice(i, i + BATCH).join(",")}`, {
          cache: "no-store",
        }).catch(() => null);
        if (!res?.ok) continue;
        const body = (await res.json().catch(() => null)) as { variances?: Record<string, TaskVarianceInfo> } | null;
        for (const [id, info] of Object.entries(body?.variances ?? {})) next.set(Number(id), info);
      }
      if (!cancelled) setLoaded({ key, map: next });
    })();
    return () => {
      cancelled = true;
    };
  }, [key]);

  return loaded.key === key ? loaded.map : EMPTY;
}
