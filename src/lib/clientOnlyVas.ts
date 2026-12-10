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
