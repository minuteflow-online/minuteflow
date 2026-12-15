import { createClient } from "@/lib/supabase/server";
import { serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * The VA's side of client announcements and resources: what the client teams
 * they actively work for have posted for them. Only orgs where the caller is an
 * active member, and only broadcasts addressed to them (or to the whole team).
 * Client logins never reach this route (not on clientApiGuard's allowlist).
 *
 * GET                       → { broadcasts, resources, clientPlace, teamName } for the caller.
 *                             clientPlace: they're working in a client team now, so the
 *                             Portal shows that team's posts only, not the agency's.
 * POST { broadcastId }      → "Got it" on one of those broadcasts
 */

async function callerOrgs(): Promise<{ userId: string; orgIds: string[]; clientPlace: boolean } | Response> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { orgIds, clientOnly } = await vaBoardScope(serviceClient(), user.id);
  return { userId: user.id, orgIds, clientPlace: clientOnly };
}

export async function GET() {
  const who = await callerOrgs();
  if (who instanceof Response) return who;
  const { userId, orgIds, clientPlace } = who;
  if (orgIds.length === 0) return Response.json({ broadcasts: [], resources: [], clientPlace, teamName: null });

  const admin = serviceClient();
  const [{ data: orgs }, { data: broadcasts }, { data: resources }] = await Promise.all([
    admin.from("organizations").select("id, name").in("id", orgIds),
    admin
      .from("org_broadcasts")
      .select("id, organization_id, title, body, link, category, pinned, recipient_ids, created_at")
      .in("organization_id", orgIds)
      .order("pinned", { ascending: false })
      .order("created_at", { ascending: false }),
    admin
      .from("org_resources")
      .select("id, organization_id, title, content, url, sort_order, updated_at")
      .in("organization_id", orgIds)
      .order("sort_order")
      .order("created_at"),
  ]);
  const orgName = new Map((orgs ?? []).map((o) => [o.id as string, o.name as string]));

  const mine = (broadcasts ?? []).filter(
    (b) => b.recipient_ids === null || (b.recipient_ids as string[]).includes(userId)
  );
  const { data: reads } = mine.length
    ? await admin
        .from("org_broadcast_reads")
        .select("broadcast_id")
        .eq("user_id", userId)
        .in("broadcast_id", mine.map((b) => b.id as string))
    : { data: [] as { broadcast_id: string }[] };
  const readIds = new Set((reads ?? []).map((r) => r.broadcast_id));

  return Response.json({
    clientPlace,
    teamName: orgName.get(orgIds[0]) ?? null,
    broadcasts: mine.map((b) => ({
      id: b.id,
      orgName: orgName.get(b.organization_id as string) ?? "Client",
      title: b.title,
      body: b.body,
      link: b.link,
      category: b.category,
      pinned: b.pinned,
      createdAt: b.created_at,
      acknowledged: readIds.has(b.id as string),
    })),
    resources: (resources ?? []).map((r) => ({
      id: r.id,
      orgName: orgName.get(r.organization_id as string) ?? "Client",
      title: r.title,
      content: r.content,
      url: r.url,
      updatedAt: r.updated_at,
    })),
  });
}

export async function POST(request: Request) {
  const who = await callerOrgs();
  if (who instanceof Response) return who;
  const { userId, orgIds } = who;

  const body = (await request.json().catch(() => null)) as { broadcastId?: unknown } | null;
  if (typeof body?.broadcastId !== "string") return Response.json({ error: "broadcastId is required" }, { status: 400 });

  const admin = serviceClient();
  const { data: b } = await admin
    .from("org_broadcasts")
    .select("id, organization_id, recipient_ids")
    .eq("id", body.broadcastId)
    .maybeSingle();
  const addressed =
    b &&
    orgIds.includes(b.organization_id as string) &&
    (b.recipient_ids === null || (b.recipient_ids as string[]).includes(userId));
  if (!addressed) return Response.json({ error: "Not found" }, { status: 404 });

  const { error } = await admin
    .from("org_broadcast_reads")
    .upsert({ broadcast_id: body.broadcastId, user_id: userId }, { onConflict: "broadcast_id,user_id", ignoreDuplicates: true });
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ success: true });
}
