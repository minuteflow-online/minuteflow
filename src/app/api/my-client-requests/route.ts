import { createClient } from "@/lib/supabase/server";
import { serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";
import { notifyOrgClients } from "@/lib/orgClientNotify";

export const dynamic = "force-dynamic";

/**
 * The VA's side of requests and feedback to the client teams they actively
 * work for. Only orgs where the caller is an active member. Client logins
 * never reach this route (not on clientApiGuard's allowlist).
 *
 * GET                               → { orgs, requests, feedback } for the caller
 * POST { kind: "request", organizationId, type, subject, message,
 *        start_date?, end_date?, start_time?, end_time? }
 * POST { kind: "feedback", organizationId, category, subject, message }
 *                                   → send it; the client's admins are notified
 */

const REQUEST_TYPES = new Set(["time_off", "schedule_change", "general"]);
const FEEDBACK_CATEGORIES = new Set(["general", "suggestion", "concern", "appreciation"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}(:\d{2})?$/;

async function caller(): Promise<{ userId: string; orgIds: string[] } | Response> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { orgIds } = await vaBoardScope(serviceClient(), user.id);
  return { userId: user.id, orgIds };
}

export async function GET() {
  const who = await caller();
  if (who instanceof Response) return who;
  const { userId, orgIds } = who;
  if (orgIds.length === 0) return Response.json({ orgs: [], requests: [], feedback: [] });

  const admin = serviceClient();
  const [{ data: orgs }, { data: requests }, { data: feedback }] = await Promise.all([
    admin.from("organizations").select("id, name").in("id", orgIds).order("name"),
    admin
      .from("org_va_requests")
      .select("id, organization_id, type, subject, message, start_date, end_date, start_time, end_time, status, client_notes, reviewed_at, created_at")
      .eq("user_id", userId)
      .in("organization_id", orgIds)
      .order("created_at", { ascending: false }),
    admin
      .from("org_va_feedback")
      .select("id, organization_id, category, subject, message, status, client_notes, reviewed_at, created_at")
      .eq("user_id", userId)
      .in("organization_id", orgIds)
      .order("created_at", { ascending: false }),
  ]);
  const nameOf = new Map((orgs ?? []).map((o) => [o.id as string, o.name as string]));

  return Response.json({
    orgs: (orgs ?? []).map((o) => ({ id: o.id, name: o.name })),
    requests: (requests ?? []).map((r) => ({ ...r, org_name: nameOf.get(r.organization_id as string) ?? "Client" })),
    feedback: (feedback ?? []).map((f) => ({ ...f, org_name: nameOf.get(f.organization_id as string) ?? "Client" })),
  });
}

export async function POST(request: Request) {
  const who = await caller();
  if (who instanceof Response) return who;
  const { userId, orgIds } = who;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const organizationId = typeof body?.organizationId === "string" ? body.organizationId : "";
  if (!orgIds.includes(organizationId)) return Response.json({ error: "You're not on that client's team." }, { status: 403 });

  const subject = typeof body?.subject === "string" ? body.subject.trim() : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!subject || !message) return Response.json({ error: "A subject and a message are required." }, { status: 400 });
  if (subject.length > 200 || message.length > 10000) return Response.json({ error: "That's too long." }, { status: 400 });

  const admin = serviceClient();
  const { data: me } = await admin.from("profiles").select("full_name").eq("id", userId).maybeSingle();
  const myName = (me?.full_name as string | undefined) || "A VA";

  if (body?.kind === "request") {
    const type = typeof body.type === "string" ? body.type : "";
    if (!REQUEST_TYPES.has(type)) return Response.json({ error: "Pick a request type." }, { status: 400 });
    const pick = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
    const { error } = await admin.from("org_va_requests").insert({
      organization_id: organizationId,
      user_id: userId,
      type,
      subject,
      message,
      start_date: pick(body.start_date, DATE),
      end_date: pick(body.end_date, DATE),
      start_time: pick(body.start_time, TIME),
      end_time: pick(body.end_time, TIME),
    });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    await notifyOrgClients(admin, organizationId, {
      senderId: userId,
      content: `${myName} sent you a request: ${subject}`,
      telegram: `${myName} sent you a request on MinuteFlow: ${subject}`,
      topic: "org_va_request",
      linkPath: "/client/admin?tab=va_requests",
    });
    return Response.json({ success: true });
  }

  if (body?.kind === "feedback") {
    const category = typeof body.category === "string" && FEEDBACK_CATEGORIES.has(body.category) ? body.category : "general";
    const { error } = await admin.from("org_va_feedback").insert({ organization_id: organizationId, user_id: userId, category, subject, message });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    await notifyOrgClients(admin, organizationId, {
      senderId: userId,
      content: `${myName} sent you feedback: ${subject}`,
      telegram: `${myName} sent you feedback on MinuteFlow: ${subject}`,
      topic: "org_va_feedback",
      linkPath: "/client/admin?tab=va_feedback",
    });
    return Response.json({ success: true });
  }

  return Response.json({ error: "kind must be request or feedback" }, { status: 400 });
}
