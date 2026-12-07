import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import { notifyOne } from "@/lib/notifyOne";

export const dynamic = "force-dynamic";

/**
 * Feedback the client's VAs sent to this client (org_va_feedback). Pinned to
 * the caller's organization.
 *
 * GET                                → this org's feedback, newest first
 * PATCH { id, status, notes? }       → mark reviewed / actioned with a reply
 */

const STATUSES = new Set(["reviewed", "actioned"]);

export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const admin = serviceClient();

  const { data, error } = await admin
    .from("org_va_feedback")
    .select("id, user_id, category, subject, message, status, client_notes, reviewed_at, created_at")
    .eq("organization_id", auth.organizationId)
    .order("created_at", { ascending: false });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const ids = Array.from(new Set((data ?? []).map((r) => r.user_id as string)));
  const { data: people } = ids.length
    ? await admin.from("profiles").select("id, full_name").in("id", ids)
    : { data: [] as { id: string; full_name: string | null }[] };
  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string) || "Unknown"]));

  return Response.json({
    feedback: (data ?? []).map((f) => ({ ...f, va_name: nameOf.get(f.user_id as string) ?? "Unknown" })),
  });
}

export async function PATCH(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;

  const body = (await request.json().catch(() => null)) as { id?: unknown; status?: unknown; notes?: unknown } | null;
  const id = typeof body?.id === "number" ? body.id : Number(body?.id);
  const status = typeof body?.status === "string" ? body.status : "";
  const notes = typeof body?.notes === "string" && body.notes.trim() ? body.notes.trim().slice(0, 5000) : null;
  if (!Number.isFinite(id) || !STATUSES.has(status)) return Response.json({ error: "id and a valid status are required" }, { status: 400 });

  const admin = serviceClient();
  const { data: updated, error } = await admin
    .from("org_va_feedback")
    .update({ status, client_notes: notes, reviewed_by: auth.userId, reviewed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("organization_id", auth.organizationId)
    .select("user_id, subject")
    .maybeSingle();
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!updated) return Response.json({ error: "Not found" }, { status: 404 });

  if (notes) {
    const { data: org } = await admin.from("organizations").select("name").eq("id", auth.organizationId).maybeSingle();
    const orgName = (org?.name as string | undefined) || "Your client";
    await notifyOne(admin, {
      targetUserId: updated.user_id as string,
      senderId: auth.userId,
      content: `${orgName} replied to your feedback: ${updated.subject}`,
      telegram: `${orgName} replied to your feedback on MinuteFlow: ${updated.subject}`,
      topic: "org_va_feedback",
      linkPath: "/portal?tab=feedback",
    });
  }

  return Response.json({ success: true });
}
