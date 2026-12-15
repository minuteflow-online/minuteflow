import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import { notifyOne } from "@/lib/notifyOne";
import {
  isOrgBroadcastCategory,
  orgBroadcastPortalPath,
  parseOrgBroadcast,
  ORG_BROADCAST_STYLES,
  type OrgBroadcastCategory,
} from "@/lib/orgBroadcasts";

export const dynamic = "force-dynamic";

/**
 * A client's posts to their own VAs (org_broadcasts): announcements, memos,
 * coaching, trainings, job postings and onboarding. Every query is
 * pinned to the caller's organization; the tables themselves admit no browser
 * login at all, so this route is the only way in.
 *
 * GET               → this org's broadcasts, pinned then newest, with who has and
 *                     hasn't acknowledged each one
 * POST   { title, body, link?, category?, recipientIds? } → publish; bell + Telegram to
 *                     each recipient VA (recipientIds omitted = every VA)
 * PATCH  { id, pinned } or { id, title, body, link?, category } → pin / edit
 *                     (no new notification, and "Got it"s are kept)
 * DELETE { id }     → remove one of this org's broadcasts
 */

type BroadcastRow = {
  id: string;
  title: string;
  body: string;
  link: string | null;
  category: OrgBroadcastCategory;
  pinned: boolean;
  recipient_ids: string[] | null;
  created_by: string | null;
  created_at: string;
};

export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, vaIds } = auth;
  const admin = serviceClient();

  const { data: rows, error } = await admin
    .from("org_broadcasts")
    .select("id, title, body, link, category, pinned, recipient_ids, created_by, created_at")
    .eq("organization_id", organizationId)
    .order("pinned", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) return Response.json({ error: error.message }, { status: 500 });
  const broadcasts = (rows ?? []) as BroadcastRow[];

  const ids = broadcasts.map((b) => b.id);
  const { data: reads } = ids.length
    ? await admin.from("org_broadcast_reads").select("broadcast_id, user_id, read_at").in("broadcast_id", ids)
    : { data: [] as { broadcast_id: string; user_id: string; read_at: string }[] };

  const peopleIds = Array.from(
    new Set([...vaIds, ...broadcasts.flatMap((b) => [...(b.recipient_ids ?? []), b.created_by ?? ""])].filter(Boolean))
  );
  const { data: people } = peopleIds.length
    ? await admin.from("profiles").select("id, full_name").in("id", peopleIds)
    : { data: [] as { id: string; full_name: string | null }[] };
  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string) || "Unknown"]));

  return Response.json({
    vas: vaIds.map((id) => ({ id, name: nameOf.get(id) ?? "Unknown" })).sort((a, b) => a.name.localeCompare(b.name)),
    broadcasts: broadcasts.map((b) => {
      const audience = b.recipient_ids ?? vaIds;
      const myReads = (reads ?? []).filter((r) => r.broadcast_id === b.id);
      const readIds = new Set(myReads.map((r) => r.user_id));
      return {
        id: b.id,
        title: b.title,
        body: b.body,
        link: b.link,
        category: b.category,
        pinned: b.pinned,
        createdAt: b.created_at,
        authorName: b.created_by ? nameOf.get(b.created_by) ?? null : null,
        toEveryone: b.recipient_ids === null,
        acknowledged: myReads
          .map((r) => ({ id: r.user_id, name: nameOf.get(r.user_id) ?? "Unknown", at: r.read_at }))
          .sort((x, y) => x.name.localeCompare(y.name)),
        pending: audience
          .filter((id) => !readIds.has(id))
          .map((id) => ({ id, name: nameOf.get(id) ?? "Unknown" }))
          .sort((x, y) => x.name.localeCompare(y.name)),
      };
    }),
  });
}

export async function POST(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, vaIds, userId } = auth;

  const body = (await request.json().catch(() => null)) as {
    title?: unknown;
    body?: unknown;
    link?: unknown;
    category?: unknown;
    recipientIds?: unknown;
  } | null;
  const fields = parseOrgBroadcast(body);
  if ("error" in fields) return Response.json({ error: fields.error }, { status: 400 });

  // Only this team's own VAs can be picked.
  let recipientIds: string[] | null = null;
  if (Array.isArray(body?.recipientIds)) {
    const onTeam = new Set(vaIds);
    recipientIds = Array.from(new Set(body.recipientIds.filter((id): id is string => typeof id === "string" && onTeam.has(id))));
    if (recipientIds.length === 0) return Response.json({ error: "Pick at least one VA on your team." }, { status: 400 });
  }
  if (vaIds.length === 0) return Response.json({ error: "Add a VA to your team first." }, { status: 400 });

  const admin = serviceClient();
  const { data: created, error } = await admin
    .from("org_broadcasts")
    .insert({ organization_id: organizationId, ...fields, recipient_ids: recipientIds, created_by: userId })
    .select("id")
    .single();
  if (error || !created) return Response.json({ error: error?.message ?? "Could not publish." }, { status: 500 });

  const { data: org } = await admin.from("organizations").select("name").eq("id", organizationId).maybeSingle();
  const orgName = (org?.name as string | undefined) || "Your client";
  const kind = ORG_BROADCAST_STYLES[fields.category].label;
  await Promise.all(
    (recipientIds ?? vaIds).map((vaId) =>
      notifyOne(admin, {
        targetUserId: vaId,
        senderId: userId,
        content: `${orgName} posted (${kind}): ${fields.title}`,
        telegram: `📣 ${orgName} posted on MinuteFlow (${kind}): ${fields.title}`,
        topic: "org_broadcast",
        linkPath: orgBroadcastPortalPath(fields.category),
      })
    )
  );

  return Response.json({ success: true, id: created.id });
}

export async function PATCH(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;

  const body = (await request.json().catch(() => null)) as {
    id?: unknown;
    pinned?: unknown;
    title?: unknown;
    body?: unknown;
    link?: unknown;
    category?: unknown;
  } | null;
  if (typeof body?.id !== "string") return Response.json({ error: "id is required" }, { status: 400 });

  let changes: Record<string, unknown>;
  if (typeof body.pinned === "boolean") {
    changes = { pinned: body.pinned };
  } else {
    if (!isOrgBroadcastCategory(body.category)) return Response.json({ error: "Pick a type." }, { status: 400 });
    const fields = parseOrgBroadcast(body);
    if ("error" in fields) return Response.json({ error: fields.error }, { status: 400 });
    changes = fields;
  }

  const { data: updated, error } = await serviceClient()
    .from("org_broadcasts")
    .update(changes)
    .eq("id", body.id)
    .eq("organization_id", auth.organizationId)
    .select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!updated?.length) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ success: true });
}

export async function DELETE(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId } = auth;

  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  if (typeof body?.id !== "string") return Response.json({ error: "id is required" }, { status: 400 });

  const { data: removed, error } = await serviceClient()
    .from("org_broadcasts")
    .delete()
    .eq("id", body.id)
    .eq("organization_id", organizationId)
    .select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!removed?.length) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ success: true });
}
