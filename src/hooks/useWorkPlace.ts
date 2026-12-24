"use client";

import { useEffect, useState } from "react";
import { AGENCY_PLACE, type StaffPlace } from "@/lib/workPlace";
import { sharedGet } from "@/lib/sharedGet";

/**
 * Where the signed-in person is working now ("Working for"), for staff screens
 * that read tables straight from the browser. See workPlace.ts for the rule.
 *
 * - `place` null = don't filter: a client login (its RLS already scopes it to
 *   its own team) gets a 403 from /api/work-context.
 * - `peopleIds` = the client team's active members; null at the agency.
 * - `ready` false until the answer is in — screens wait for it so agency data
 *   never flashes up while working for a client.
 * - `options` = every place they can work for (id null = the agency), for
 *   screens that let you look at one place's own records.
 *
 * Cached for the page's life: switching place reloads the page.
 */
export type WorkPlaceOption = { id: string | null; name: string };

export type WorkPlaceState = {
  ready: boolean;
  place: StaffPlace | null;
  peopleIds: ReadonlySet<string> | null;
  name: string | null;
  options: WorkPlaceOption[];
};

type Loaded = Omit<WorkPlaceState, "ready">;

let cached: Loaded | null = null;
let inFlight: Promise<Loaded> | null = null;

export function loadWorkPlace(): Promise<Loaded> {
  if (cached) return Promise.resolve(cached);
  if (!inFlight) {
    inFlight = (async (): Promise<Loaded> => {
      const res = await sharedGet("/api/work-context").catch(() => null);
      if (res?.status === 401 || res?.status === 403) {
        cached = { place: null, peopleIds: null, name: null, options: [] };
        return cached;
      }
      if (!res?.ok) {
        // Unreachable for now — try again next time rather than caching a guess.
        inFlight = null;
        return { place: AGENCY_PLACE, peopleIds: null, name: null, options: [] };
      }
      const body = (await res.json()) as {
        place?: StaffPlace;
        peopleIds?: string[] | null;
        current?: { name?: string } | null;
        options?: WorkPlaceOption[];
      };
      cached = {
        place: body.place ?? AGENCY_PLACE,
        peopleIds: body.peopleIds ? new Set(body.peopleIds) : null,
        name: body.current?.name ?? null,
        options: body.options ?? [],
      };
      return cached;
    })();
  }
  return inFlight;
}

export function useWorkPlace(): WorkPlaceState {
  const [state, setState] = useState<WorkPlaceState>(() =>
    cached ? { ready: true, ...cached } : { ready: false, place: null, peopleIds: null, name: null, options: [] }
  );
  useEffect(() => {
    if (state.ready) return;
    let alive = true;
    void loadWorkPlace().then((loaded) => {
      if (alive) setState({ ready: true, ...loaded });
    });
    return () => {
      alive = false;
    };
  }, [state.ready]);
  return state;
}
