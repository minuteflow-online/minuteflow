// Server half of workPlace.ts: where a staff member is working now, and who
// belongs to that place. Uses the service client — callers pass in the
// signed-in user's own id, never one from the request body.

import { serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";
import { placeFromBoardScope, type StaffPlace } from "@/lib/workPlace";
import { getWorkContext, type WorkContext } from "@/lib/workContext";

type AdminClient = ReturnType<typeof serviceClient>;

/** The place this person is working in now (the "Working for" switch). */
export async function getStaffPlace(admin: AdminClient, userId: string): Promise<StaffPlace> {
  return placeFromBoardScope(await vaBoardScope(admin, userId));
}

/** What GET /api/work-context answers: the "Working for" choices, the place staff screens filter to, and its people. */
export type WorkContextPayload = WorkContext & { place: StaffPlace; peopleIds: string[] | null };

export async function getWorkContextPayload(admin: AdminClient, userId: string): Promise<WorkContextPayload> {
  const [ctx, place] = await Promise.all([getWorkContext(admin, userId), getStaffPlace(admin, userId)]);
  return { ...ctx, place, peopleIds: await placePeopleIds(admin, place) };
}

/** A client team's active members (VAs and staff who joined it); null for the agency, whose screens keep their own people rule. */
export async function placePeopleIds(admin: AdminClient, place: StaffPlace): Promise<string[] | null> {
  if (place.agency) return null;
  if (!place.orgId) return [];
  const { data } = await admin
    .from("organization_members")
    .select("va_id")
    .eq("organization_id", place.orgId)
    .eq("status", "active");
  return [...new Set((data ?? []).map((m) => m.va_id as string))];
}
