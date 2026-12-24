// Client switcher (Toni, 2026-12-10): a VA who works for the agency and/or
// several client teams works in ONE of them at a time. Their choice lives in
// sessions.active_org_id (NULL = the agency). A database trigger only lets it
// point at a client team they're an active member of.
//
// Server-only: uses the service client. Phase 2 scopes the VA's boards to the
// current place; Phase 3 makes task starts, logs and screenshots refuse work
// that doesn't belong to it.

import { serviceClient, vaWorkScope } from "@/lib/clientAdminAccess";

type AdminClient = ReturnType<typeof serviceClient>;

export type WorkPlace = { id: string | null; name: string };

export type WorkContext = {
  /** Every place this VA can work in. id null = the agency. */
  options: WorkPlace[];
  /** Where they're working now — always one of `options` (or null id when options is empty). */
  current: WorkPlace | null;
  /** More than one place → the switcher shows. */
  canSwitch: boolean;
  /** A task (or break) is running — switching waits until it's finished. */
  taskRunning: boolean;
};

export async function getWorkContext(admin: AdminClient, userId: string): Promise<WorkContext> {
  const [scope, { data: session }, { data: orgs }, { data: settings }, { data: coadminOf }] = await Promise.all([
    vaWorkScope(admin, userId),
    admin.from("sessions").select("active_org_id, active_task").eq("user_id", userId).maybeSingle(),
    admin
      .from("organization_members")
      .select("organization_id, organizations(name)")
      .eq("va_id", userId)
      .eq("status", "active"),
    admin.from("organization_settings").select("org_name").limit(1).maybeSingle(),
    // Clients they co-admin from their own account (organization_coadmins).
    admin
      .from("organization_coadmins")
      .select("organization_id, organizations(name)")
      .eq("profile_id", userId)
      .eq("status", "active"),
  ]);

  const byId = new Map<string, WorkPlace>();
  for (const m of [...(orgs ?? []), ...(coadminOf ?? [])]) {
    const id = m.organization_id as string;
    if (!byId.has(id)) {
      byId.set(id, { id, name: (m.organizations as unknown as { name?: string } | null)?.name ?? "Client team" });
    }
  }
  const clients: WorkPlace[] = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));

  return buildWorkContext({
    agencyName: (settings?.org_name as string | null) || "CoVAP",
    clientOnly: scope.clientOnly,
    clients,
    storedOrgId: (session?.active_org_id as string | null) ?? null,
    taskRunning: Boolean(session?.active_task),
  });
}

/** The pure part of getWorkContext — which places exist and which one is current. */
export function buildWorkContext(input: {
  agencyName: string;
  clientOnly: boolean;
  clients: WorkPlace[];
  storedOrgId: string | null;
  taskRunning: boolean;
}): WorkContext {
  const agency: WorkPlace = { id: null, name: input.agencyName };
  // A client-only VA has no agency place; everyone else has the agency first.
  const options = input.clientOnly ? input.clients : [agency, ...input.clients];
  // A stale choice (removed from that team) falls back to the first place.
  const current = options.find((o) => o.id === input.storedOrgId) ?? options[0] ?? null;
  return { options, current, canSwitch: options.length > 1, taskRunning: input.taskRunning };
}
