// Staff screens follow the "Working for" switch (Toni's one-place-at-a-time
// rule, 2026-12-21). The switcher (sessions.active_org_id, see workContext.ts)
// used to scope only a VA's own boards; staff screens — Submissions, Calendar,
// Reports, Time Log, Team, the dashboard's Your Team and Activity Log — always
// showed the agency. Now they show only the place the person is working in:
// - the agency (CoVAP): agency people and rows with organization_id NULL
// - a client team: that team's active members and rows with its organization_id
//
// Browser-safe: no server imports here. The server lookup is getStaffPlace in
// workPlaceServer.ts; the browser hook is useWorkPlace.

/**
 * Where someone is working now. `orgId` null = the agency. A client-only VA
 * with no team left has `agency: false, orgId: null` — nowhere, so every
 * filter below matches nothing rather than falling back to the agency.
 */
export type StaffPlace = { agency: boolean; orgId: string | null };

export const AGENCY_PLACE: StaffPlace = { agency: true, orgId: null };

/** Matches no row: organization_id is never the all-zero uuid. */
const NO_ORG = "00000000-0000-0000-0000-000000000000";

/** The place from vaBoardScope's answer (same rule the VA boards use). */
export function placeFromBoardScope(scope: { clientOnly: boolean; orgIds: string[] }): StaffPlace {
  if (!scope.clientOnly) return AGENCY_PLACE;
  return { agency: false, orgId: scope.orgIds[0] ?? null };
}

/** Whether a row tagged with this organization_id belongs to the place. null place = no filter (e.g. a client login, whose RLS already scopes it). */
export function inPlace(place: StaffPlace | null, organizationId: string | null | undefined): boolean {
  if (!place) return true;
  if (place.agency) return !organizationId;
  return Boolean(place.orgId) && organizationId === place.orgId;
}

/** The query narrowed to the place's rows: organization_id NULL for the agency, = the team's id for a client team. */
export function filterToPlace<Q>(query: Q, place: StaffPlace | null, column = "organization_id"): Q {
  if (!place) return query;
  // Typed loosely on purpose: spelling out Supabase's builder type here makes
  // TypeScript give up ("excessively deep") on long select strings.
  const q = query as unknown as Filterable;
  return (place.agency ? q.is(column, null) : q.eq(column, place.orgId ?? NO_ORG)) as unknown as Q;
}

type Filterable = { is(column: string, value: null): unknown; eq(column: string, value: string): unknown };

/**
 * The people a staff screen lists. On a client team it's that team's active
 * members (peopleIds); on the agency every screen keeps its own agency rule
 * (it already drops clients and client-only VAs), so this returns the list as is.
 */
export function peopleInPlace<P extends { id: string }>(
  people: P[],
  place: StaffPlace | null,
  peopleIds: ReadonlySet<string> | null
): P[] {
  if (!place || place.agency) return people;
  const ids = peopleIds ?? new Set<string>();
  return people.filter((p) => ids.has(p.id));
}

/** Short note for screens that only make sense at the agency. */
export const SWITCH_TO_AGENCY_FOR_ADMIN = "Switch to CoVAP to use Admin";

/**
 * A person's live session as a screen for `place` should show it: someone
 * clocked in while working for another place (sessions.active_org_id) isn't
 * working here, so they show as not clocked in, with no running task.
 */
export function sessionForPlace<S extends { clocked_in?: boolean | null; active_task?: unknown }>(
  session: S,
  place: StaffPlace | null
): S {
  const activeOrgId = (session as { active_org_id?: string | null }).active_org_id ?? null;
  if (inPlace(place, activeOrgId)) return session;
  return { ...session, clocked_in: false, active_task: null };
}
