import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { randomBytes } from "crypto";
import {
  findAuthUserByEmail,
  inviteExistingAccount,
  notifyExistingVa,
  readInviteExtras,
  sendSignupInviteEmail,
} from "@/lib/orgInvites";

export const dynamic = "force-dynamic";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";

function makeAdminClient() {
  return createAdminClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Verify the caller is an authenticated client; returns their org. */
async function verifyClient(): Promise<
  { userId: string; organizationId: string; orgName: string } | Response
> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, organization_id")
    .eq("id", user.id)
    .single();

  if (profile?.role !== "client" || !profile.organization_id) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { data: org } = await supabase
    .from("organizations")
    .select("name")
    .eq("id", profile.organization_id)
    .single();

  return { userId: user.id, organizationId: profile.organization_id, orgName: org?.name ?? "" };
}

/**
 * POST /api/organization-invites
 * Body: { email: string, employment_type?: string, message?: string }
 * Client only. An existing account is never added outright: a VA or agency
 * staff account (see canJoinClientTeam) joins as "invited" — the client gets
 * no access to them until they accept on their own dashboard
 * (/api/organization-invites/respond). An email with no account gets a
 * signup invite instead, through the same flow staff invites use.
 */
export async function POST(request: Request) {
  const authResult = await verifyClient();
  if (authResult instanceof Response) return authResult;
  const { userId, organizationId, orgName } = authResult;

  const body = (await request.json().catch(() => ({}))) as { email?: unknown; employment_type?: unknown; message?: unknown };
  const email = typeof body.email === "string" ? body.email.trim() : "";

  if (!email || !email.includes("@")) {
    return Response.json({ error: "Valid email is required" }, { status: 400 });
  }
  const extras = readInviteExtras(body);
  if ("error" in extras) return Response.json({ error: extras.error }, { status: 400 });
  const normalizedEmail = email.toLowerCase();

  const adminClient = makeAdminClient();

  // Does this email already belong to an existing account?
  let existingUser: Awaited<ReturnType<typeof findAuthUserByEmail>>;
  try {
    existingUser = await findAuthUserByEmail(adminClient, normalizedEmail);
  } catch {
    return Response.json({ error: "Could not check that email right now. Try again." }, { status: 503 });
  }

  if (existingUser) {
    const result = await inviteExistingAccount(adminClient, {
      user: existingUser,
      email: normalizedEmail,
      organizationId,
      invitedBy: userId,
      orgName,
      message: extras.message,
    });
    if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({ success: true, message: inviteSentMessage(email) });
  }

  // No existing account — invite through the normal signup wizard, tagged to this org.
  const now = new Date().toISOString();

  // An expired, never-used invite from this org for the same email is
  // replaced rather than left listed beside the new one.
  await adminClient
    .from("invitations")
    .delete()
    .eq("organization_id", organizationId)
    .eq("email", normalizedEmail)
    .is("used_at", null)
    .lte("expires_at", now);
  const { data: existingInvite } = await adminClient
    .from("invitations")
    .select("id")
    .eq("email", normalizedEmail)
    .is("used_at", null)
    .gt("expires_at", now)
    .limit(1)
    .maybeSingle();

  if (existingInvite) {
    return Response.json(
      { error: "An active invite already exists for this email." },
      { status: 409 }
    );
  }

  const code = randomBytes(12).toString("hex");
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();

  const { error: insertError } = await adminClient.from("invitations").insert({
    email: normalizedEmail,
    code,
    invited_by: userId,
    expires_at: expiresAt,
    organization_id: organizationId,
    employment_type: extras.employmentType,
    message: extras.message,
  });

  if (insertError) {
    return Response.json({ error: insertError.message }, { status: 500 });
  }

  const inviteUrl = `${SITE_URL}/invite?code=${code}`;
  const resendRes = await sendSignupInviteEmail({ email: normalizedEmail, orgName, inviteUrl, message: extras.message });

  if (!resendRes.ok) {
    return Response.json({
      success: true,
      warning: "Invite created but email failed to send. Copy the link manually.",
      inviteUrl,
    });
  }

  return Response.json({ success: true, message: inviteSentMessage(email) });
}

/** One reply for every invite outcome, so it never reveals whether an email already has an account. */
function inviteSentMessage(email: string): string {
  return `Invite sent to ${email}. They'll join your team once they accept — if nothing arrives, ask them for a different email.`;
}

/**
 * GET /api/organization-invites
 * Client only — lists this org's roster: active/invited members plus any
 * signup invitations not used yet, expired ones included (with expires_at)
 * so the client can resend or cancel them.
 */
export async function GET() {
  const authResult = await verifyClient();
  if (authResult instanceof Response) return authResult;
  const { organizationId } = authResult;

  // Service role, scoped to this org: a client can't read other profiles
  // directly, so the member names come through here (name only).
  const adminClient = makeAdminClient();

  const { data: members } = await adminClient
    .from("organization_members")
    .select("id, status, va_id, profiles!organization_members_va_id_fkey(full_name)")
    .eq("organization_id", organizationId);

  // invitations has no client-readable RLS policy at all — every access goes
  // through the service role, same as the staff invite routes.
  const { data: pendingInvites } = await adminClient
    .from("invitations")
    .select("id, email, created_at, expires_at")
    .eq("organization_id", organizationId)
    .is("used_at", null)
    .order("created_at", { ascending: true });

  return Response.json({ members: members ?? [], pendingInvites: pendingInvites ?? [] });
}

const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
/** Resend is refused this soon after the last send, so a double-click or an impatient client can't flood someone's inbox. */
const RESEND_COOLDOWN_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f-]{36}$/i;

/**
 * PATCH /api/organization-invites — resend one of this org's pending invites.
 * Body: { inviteId } for a signup invite (fresh link, valid another 72 h; the
 * old link stops working) or { vaId } for an existing VA still "invited"
 * (the bell notification and email go out again).
 */
export async function PATCH(request: Request) {
  const authResult = await verifyClient();
  if (authResult instanceof Response) return authResult;
  const { userId, organizationId, orgName } = authResult;
  const { inviteId, vaId } = (await request.json().catch(() => ({}))) as { inviteId?: unknown; vaId?: unknown };
  const admin = makeAdminClient();

  if (typeof inviteId === "string" && UUID.test(inviteId)) {
    const { data: invite } = await admin
      .from("invitations")
      .select("id, email, expires_at, message")
      .eq("id", inviteId)
      .eq("organization_id", organizationId)
      .is("used_at", null)
      .maybeSingle();
    if (!invite) return Response.json({ error: "That invite isn't pending anymore." }, { status: 404 });

    const lastSentAt = new Date(invite.expires_at as string).getTime() - INVITE_TTL_MS;
    if (Date.now() - lastSentAt < RESEND_COOLDOWN_MS) {
      return Response.json({ error: "That invite was just sent. Give it a few minutes before resending." }, { status: 429 });
    }

    const code = randomBytes(12).toString("hex");
    const { error } = await admin
      .from("invitations")
      .update({ code, expires_at: new Date(Date.now() + INVITE_TTL_MS).toISOString() })
      .eq("id", invite.id);
    if (error) return Response.json({ error: error.message }, { status: 500 });

    const inviteUrl = `${SITE_URL}/invite?code=${code}`;
    const res = await sendSignupInviteEmail({
      email: invite.email as string,
      orgName,
      inviteUrl,
      message: (invite.message as string | null) ?? null,
    });
    if (!res.ok) {
      return Response.json({ success: true, warning: "Invite renewed but the email failed to send. Copy the link manually.", inviteUrl });
    }
    return Response.json({ success: true, message: `Invite resent to ${invite.email}. The new link works for 72 hours.` });
  }

  if (typeof vaId === "string" && UUID.test(vaId)) {
    const { data: member } = await admin
      .from("organization_members")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("va_id", vaId)
      .eq("status", "invited")
      .maybeSingle();
    if (!member) return Response.json({ error: "That invite isn't pending anymore." }, { status: 404 });

    const { data: recent } = await admin
      .from("messages")
      .select("id")
      .eq("target_user_id", vaId)
      .eq("kind", "org_invite")
      .gt("created_at", new Date(Date.now() - RESEND_COOLDOWN_MS).toISOString())
      .limit(1);
    if (recent && recent.length > 0) {
      return Response.json({ error: "That invite was just sent. Give it a few minutes before resending." }, { status: 429 });
    }

    const { data: authUser } = await admin.auth.admin.getUserById(vaId);
    const email = authUser?.user?.email?.toLowerCase();
    if (!email) return Response.json({ error: "Couldn't resend that invite." }, { status: 500 });

    await notifyExistingVa(admin, { vaId, email, senderId: userId, orgName });
    return Response.json({ success: true, message: "Invite resent." });
  }

  return Response.json({ error: "inviteId or vaId is required" }, { status: 400 });
}

/**
 * DELETE /api/organization-invites — cancel a signup invite.
 * Body: { inviteId }. The link stops working at once. (An existing VA's
 * invite is cancelled through DELETE /api/client-admin/team, same as Remove.)
 */
export async function DELETE(request: Request) {
  const authResult = await verifyClient();
  if (authResult instanceof Response) return authResult;
  const { organizationId } = authResult;
  const { inviteId } = (await request.json().catch(() => ({}))) as { inviteId?: unknown };
  if (typeof inviteId !== "string" || !UUID.test(inviteId)) {
    return Response.json({ error: "inviteId is required" }, { status: 400 });
  }

  const { data: removed, error } = await makeAdminClient()
    .from("invitations")
    .delete()
    .eq("id", inviteId)
    .eq("organization_id", organizationId)
    .is("used_at", null)
    .select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!removed || removed.length === 0) {
    return Response.json({ error: "That invite isn't pending anymore." }, { status: 404 });
  }
  return Response.json({ success: true, message: "Invite cancelled. The link no longer works." });
}
