import { notifyOne } from "@/lib/notifyOne";
import type { serviceClient } from "@/lib/clientAdminAccess";

type AdminClient = ReturnType<typeof serviceClient>;

/** The client logins that run one organization: its owner and co-admins. */
export async function orgClientUserIds(admin: AdminClient, organizationId: string): Promise<string[]> {
  const [{ data: org }, { data: clients }] = await Promise.all([
    admin.from("organizations").select("owner_profile_id").eq("id", organizationId).maybeSingle(),
    admin.from("profiles").select("id").eq("role", "client").eq("organization_id", organizationId).neq("is_active", false),
  ]);
  return Array.from(
    new Set([org?.owner_profile_id as string | null, ...(clients ?? []).map((c) => c.id as string)].filter((v): v is string => Boolean(v)))
  );
}

/** Bell (+ Telegram where linked) to everyone running a client team. Best-effort. */
export async function notifyOrgClients(
  admin: AdminClient,
  organizationId: string,
  opts: { senderId: string; content: string; telegram: string; topic: string; linkPath: string }
): Promise<void> {
  const ids = await orgClientUserIds(admin, organizationId);
  await Promise.all(ids.map((targetUserId) => notifyOne(admin, { targetUserId, ...opts })));
}
