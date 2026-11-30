import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * A client's own SOPs / guides / links for their VAs (org_resources). Every
 * query is pinned to the caller's organization; the table admits no browser
 * login, so this route is the only way in.
 *
 * GET                                   → this org's resources
 * POST   { title, content?, url? }      → add one
 * PATCH  { id, title, content?, url? }  → edit one
 * DELETE { id }                         → remove one
 */

type Input = { id?: unknown; title?: unknown; content?: unknown; url?: unknown };

function clean(body: Input | null): { title: string; content: string | null; url: string | null } | Response {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const content = typeof body?.content === "string" && body.content.trim() ? body.content.trim() : null;
  const url = typeof body?.url === "string" && body.url.trim() ? body.url.trim() : null;
  if (!title) return Response.json({ error: "A title is required." }, { status: 400 });
  if (!content && !url) return Response.json({ error: "Add the content, a link, or both." }, { status: 400 });
  if (title.length > 200 || (content?.length ?? 0) > 20000) return Response.json({ error: "That's too long." }, { status: 400 });
  if (url && !/^https?:\/\//i.test(url)) return Response.json({ error: "The link must start with http:// or https://" }, { status: 400 });
  return { title, content, url };
}

export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { data, error } = await serviceClient()
    .from("org_resources")
    .select("id, title, content, url, sort_order, created_at, updated_at")
    .eq("organization_id", auth.organizationId)
    .order("sort_order")
    .order("created_at");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ resources: data ?? [] });
}

export async function POST(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const fields = clean((await request.json().catch(() => null)) as Input | null);
  if (fields instanceof Response) return fields;
  const { error } = await serviceClient()
    .from("org_resources")
    .insert({ ...fields, organization_id: auth.organizationId, created_by: auth.userId });
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ success: true });
}

export async function PATCH(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const body = (await request.json().catch(() => null)) as Input | null;
  if (typeof body?.id !== "string") return Response.json({ error: "id is required" }, { status: 400 });
  const fields = clean(body);
  if (fields instanceof Response) return fields;
  const { data: updated, error } = await serviceClient()
    .from("org_resources")
    .update({ ...fields, updated_at: new Date().toISOString() })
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
  const body = (await request.json().catch(() => null)) as Input | null;
  if (typeof body?.id !== "string") return Response.json({ error: "id is required" }, { status: 400 });
  const { data: removed, error } = await serviceClient()
    .from("org_resources")
    .delete()
    .eq("id", body.id)
    .eq("organization_id", auth.organizationId)
    .select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!removed?.length) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ success: true });
}
