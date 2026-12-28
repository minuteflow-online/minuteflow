// Browser-side access to /api/client-only-vas: VAs who joined MinuteFlow
// through a client's invite and work only for that client team. Agency staff
// screens (Team Management, the Team page, the dashboard team list) leave
// them out of the agency's team.

export type ClientOnlyVa = {
  id: string;
  fullName: string;
  avatarUrl: string | null;
  isActive: boolean;
  joinedAt: string;
  email: string | null;
  teams: { name: string; status: string }[];
};

let seededIds: string[] | null = null;
let seededAt = 0;

/**
 * The staff layout sends the ids with the page (WorkPlaceSeed), worked out on
 * the server next to the database. Browser only, from an effect — never during
 * server rendering, where module state is shared between requests.
 */
export function seedClientOnlyIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  seededIds = ids;
  seededAt = Date.now();
}

/**
 * Just the ids, for screens that only leave client-only VAs out. Uses the
 * page's server-sent ids once, and only within a minute of the page arriving;
 * otherwise asks /api/client-only-vas as before, so a screen opened later
 * never works from a list that may have gone stale.
 */
export async function fetchClientOnlyIds(): Promise<Set<string>> {
  if (seededIds && Date.now() - seededAt < 60_000) {
    const ids = new Set(seededIds);
    seededIds = null;
    return ids;
  }
  seededIds = null;
  return (await fetchClientOnlyVas()).ids;
}

/** Ids (everyone on staff) plus details (admin-panel staff only; [] otherwise). Empty on any failure. */
export async function fetchClientOnlyVas(): Promise<{ ids: Set<string>; vas: ClientOnlyVa[] }> {
  try {
    const res = await fetch("/api/client-only-vas", { cache: "no-store" });
    if (!res.ok) return { ids: new Set(), vas: [] };
    const json = (await res.json()) as { ids?: string[]; vas?: ClientOnlyVa[] };
    return { ids: new Set(json.ids ?? []), vas: json.vas ?? [] };
  } catch {
    return { ids: new Set(), vas: [] };
  }
}
