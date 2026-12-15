import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import { sendVaPasswordResetEmail } from "@/lib/orgInvites";

export const dynamic = "force-dynamic";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";
/** Another link is refused this soon after the last one, so nobody's inbox gets flooded. */
const RESET_COOLDOWN_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f-]{36}$/i;

/**
 * POST /api/client-admin/team/reset-password  { vaId }
 * Client Reset VA Password (Neil, 2026-12-15). Unlike the staff version, the
 * client never sets or sees a password: the VA gets an email link and chooses
 * their own, and their current one works until they do.
 *
 * Only for active VAs whose account this client created (Add VA or their
 * invite) — never an agency VA assigned to them, whose login isn't the
 * client's to touch. The link signs the VA in, so it goes ONLY to their inbox.
 */
export async function POST(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, vaIds } = auth;

  const { vaId } = ((await request.json().catch(() => null)) ?? {}) as { vaId?: unknown };
  if (typeof vaId !== "string" || !UUID.test(vaId)) return Response.json({ error: "Pick a VA." }, { status: 400 });
  if (!vaIds.includes(vaId)) return Response.json({ error: "Not found" }, { status: 404 });

  const admin = serviceClient();
  const [{ data: addedHere }, { data: profile }, { data: org }] = await Promise.all([
    admin
      .from("invitations")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("used_by", vaId)
      .is("org_role", null)
      .limit(1)
      .maybeSingle(),
    admin.from("profiles").select("full_name, role, is_active").eq("id", vaId).maybeSingle(),
    admin.from("organizations").select("name").eq("id", organizationId).maybeSingle(),
  ]);
  // The role check covers someone who signed up through this client and later joined the agency's staff.
  if (!addedHere || profile?.role !== "va") {
    return Response.json(
      { error: "You can only reset passwords for VAs you added. This VA can use \"Forgot password?\" on the sign-in page." },
      { status: 403 }
    );
  }
  if (profile.is_active === false) return Response.json({ error: "This VA's account is turned off." }, { status: 409 });

  const { data: authUser } = await admin.auth.admin.getUserById(vaId);
  const user = authUser?.user;
  if (!user?.email) return Response.json({ error: "Couldn't find that VA's login. Try again." }, { status: 503 });
  if (!user.email_confirmed_at) {
    return Response.json(
      { error: "This VA hasn't confirmed their email yet. In Team Management, click their name, then \"Resend confirmation\"." },
      { status: 409 }
    );
  }
  if (user.recovery_sent_at && Date.now() - new Date(user.recovery_sent_at).getTime() < RESET_COOLDOWN_MS) {
    return Response.json({ error: "A reset was just requested. Give it a few minutes before trying again." }, { status: 429 });
  }

  const { data: link, error } = await admin.auth.admin.generateLink({
    type: "recovery",
    email: user.email,
    options: { redirectTo: `${SITE_URL}/auth/confirm` },
  });
  const hashed = link?.properties?.hashed_token;
  if (error || !hashed) return Response.json({ error: "Couldn't make a reset link. Try again." }, { status: 500 });

  const sent = await sendVaPasswordResetEmail({
    email: user.email,
    orgName: (org?.name as string | null) ?? "Your client",
    resetUrl: `${SITE_URL}/auth/confirm?token_hash=${hashed}&type=recovery`,
  }).catch(() => null);
  if (!sent?.ok) {
    console.error("client reset-password: email failed", sent?.status ?? "no response", await sent?.text().catch(() => ""));
    return Response.json({ error: "The email didn't send. Try again in a few minutes." }, { status: 502 });
  }
  return Response.json({ success: true, message: `Reset email sent to ${user.email}. The link works for 1 hour.` });
}
