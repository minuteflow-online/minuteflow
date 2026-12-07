import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import { notifyOne } from "@/lib/notifyOne";

export const dynamic = "force-dynamic";

/**
 * Requests the client's VAs sent to this client (org_va_requests): time off,
 * short day, shift change, general. Pinned to the caller's organization.
 *
 * GET                                   → this org's requests, newest first
 * PATCH { id, status, notes? }          → approve / deny / note; the VA is told
 */

const STATUSES = new Set(["approved", "denied", "noted"]);

export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const admin = serviceClient();

  const { data, error } = await admin
    .from("org_va_requests")
    .select("id, user_id, type, subject, message, start_date, end_date, start_time, end_time, status, client_notes, reviewed_by, reviewed_at, created_at")
    .eq("organization_id", auth.organizationId)
    .order("created_at", { ascending: false });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const ids = Array.from(new Set((data ?? []).flatMap((r) => [r.user_id as string, (r.reviewed_by as string | null) ?? ""]).filter(Boolean)));
  const { data: people } = ids.length
    ? await admin.from("profiles").select("id, full_name").in("id", ids)
    : { data: [] as { id: string; full_name: string | null }[] };
  const nameOf = new Map((people ?? []).map((p) => [p.id as string, (p.full_name as string) || "Unknown"]));

  return Response.json({
    requests: (data ?? []).map((r) => ({
      ...r,
      va_name: nameOf.get(r.user_id as string) ?? "Unknown",
      reviewer_name: r.reviewed_by ? nameOf.get(r.reviewed_by as string) ?? null : null,
    })),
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
    .from("org_va_requests")
    .update({ status, client_notes: notes, reviewed_by: auth.userId, reviewed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("organization_id", auth.organizationId)
    .select("user_id, subject")
    .maybeSingle();
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!updated) return Response.json({ error: "Not found" }, { status: 404 });

  const { data: org } = await admin.from("organizations").select("name").eq("id", auth.organizationId).maybeSingle();
  const orgName = (org?.name as string | undefined) || "Your client";
  const verb = status === "approved" ? "approved" : status === "denied" ? "declined" : "replied to";
  await notifyOne(admin, {
    targetUserId: updated.user_id as string,
    senderId: auth.userId,
    content: `${orgName} ${verb} your request: ${updated.subject}`,
    telegram: `${orgName} ${verb} your request on MinuteFlow: ${updated.subject}`,
    topic: "org_va_request",
    linkPath: "/portal?tab=requests",
  });

  return Response.json({ success: true });
}
