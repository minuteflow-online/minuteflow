import { randomBytes } from "crypto";
import { allowSignup } from "@/lib/signupAllowance";
import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import {
  findAuthUserByEmail,
  inviteExistingAccount,
  readAddVaInput,
  sendAddedToTeamEmail,
} from "@/lib/orgInvites";

export const dynamic = "force-dynamic";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";
/** Resend is refused this soon after the last send, so nobody's inbox gets flooded. */
const RESEND_COOLDOWN_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f-]{36}$/i;

/** One reply whether the email was new or already had an account — it never confirms who's on MinuteFlow. */
function addedMessage(email: string) {
  return `Done — ${email} will get an email to confirm their address before they can sign in. (If they already have a MinuteFlow account, they get a team invite instead and keep their own login.)`;
}

/**
 * POST /api/client-admin/team/add-va
 * Client Add VA (Neil, 2026-12-12): the staff Add VA form, but the login only
 * works once the VA confirms the email is theirs — anyone can sign up as a
 * client, so a client must never be able to create a working login for an
 * address they don't own. The confirmation link signs the VA in and asks them
 * to choose their own password.
 *
 * The new VA is client-only, exactly like one who signed up through this
 * client's invite: a used invitations row tagged with the org (what
 * vaWorkScope / clientOnlyVaIds / is_client_only_va() look for), active on the
 * team, hidden from agency filter lists and agency Available Tasks.
 */
export async function POST(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId, userId } = auth;

  const input = readAddVaInput(((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>);
  if ("error" in input) return Response.json({ error: input.error }, { status: 400 });

  const admin = serviceClient();
  const { data: org } = await admin.from("organizations").select("name").eq("id", organizationId).maybeSingle();
  const orgName = (org?.name as string | null) ?? "Your client";

  let existing: Awaited<ReturnType<typeof findAuthUserByEmail>>;
  try {
    existing = await findAuthUserByEmail(admin, input.email);
  } catch {
    return Response.json({ error: "Couldn't check that email right now. Try again." }, { status: 503 });
  }
  if (existing) {
    // Never take over an existing account: a VA gets a normal team invite,
    // anyone else gets nothing — and the reply is the same as a new account.
    const result = await inviteExistingAccount(admin, {
      user: existing,
      email: input.email,
      organizationId,
      invitedBy: userId,
      orgName,
      message: null,
    });
    if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({ success: true, message: addedMessage(input.email) });
  }

  const { data: taken } = await admin.from("profiles").select("id").ilike("username", input.username.replace(/[\\%_]/g, "\\$&")).limit(1);
  if (taken && taken.length > 0) return Response.json({ error: "That username is taken — try another." }, { status: 409 });

  // No invitation behind a client-added VA, so let it past the database's
  // invitation-only check first (see @/lib/signupAllowance).
  if (!(await allowSignup(admin, input.email, "client_add_va"))) {
    return Response.json({ error: "Couldn't create that account." }, { status: 500 });
  }

  // "signup" link: creates the account unconfirmed and hands back the token
  // without Supabase emailing anything — we send our own email below.
  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: "signup",
    email: input.email,
    password: input.password,
    options: {
      data: { username: input.username, full_name: input.fullName, role: "va" },
      redirectTo: `${SITE_URL}/auth/confirm`,
    },
  });
  const newId = link?.user?.id;
  const hashed = link?.properties?.hashed_token;
  if (linkError || !newId || !hashed) {
    return Response.json({ error: linkError?.message || "Couldn't create that account." }, { status: 400 });
  }

  const undo = async (why: string) => {
    await admin.auth.admin.deleteUser(newId).catch(() => {});
    return Response.json({ error: `Couldn't finish setting up the account (${why}). Nothing was created — try again.` }, { status: 500 });
  };

  // The profile row comes from a trigger on the new auth user.
  let profileReady = false;
  for (let i = 0; i < 10 && !profileReady; i++) {
    const { data } = await admin.from("profiles").select("id").eq("id", newId).maybeSingle();
    if (data) profileReady = true;
    else await new Promise((r) => setTimeout(r, 300));
  }
  if (!profileReady) return undo("profile");

  const now = new Date().toISOString();
  const { error: profileError } = await admin
    .from("profiles")
    .update({
      full_name: input.fullName,
      username: input.username,
      department: input.department,
      position: input.position,
      role: "va",
      requires_extension: false,
      hidden_from_filters: true,
      can_see_available_tasks: false,
    })
    .eq("id", newId);
  if (profileError) return undo("profile");

  // expires_at doubles as "confirmation email last sent" for the resend cooldown.
  const { error: inviteError } = await admin.from("invitations").insert({
    email: input.email,
    code: randomBytes(12).toString("hex"),
    invited_by: userId,
    expires_at: now,
    used_at: now,
    used_by: newId,
    organization_id: organizationId,
  });
  if (inviteError) return undo("team link");

  const { error: memberError } = await admin.from("organization_members").insert({
    organization_id: organizationId,
    va_id: newId,
    status: "active",
    invited_by: userId,
    joined_at: now,
  });
  if (memberError) return undo("team");

  // The link signs the VA in, so it goes ONLY to their inbox — never back to the client.
  const confirmUrl = `${SITE_URL}/auth/confirm?token_hash=${hashed}&type=signup`;
  const sent = await sendAddedToTeamEmail({ email: input.email, orgName, confirmUrl }).catch(() => null);
  if (!sent?.ok) {
    console.error("add-va: confirmation email failed", sent?.status ?? "no response", await sent?.text().catch(() => ""));
    return Response.json({
      success: true,
      warning: `${input.fullName} was added, but the confirmation email didn't send. In a few minutes, click their name in the list, then "Resend confirmation".`,
    });
  }
  return Response.json({ success: true, message: addedMessage(input.email) });
}

/**
 * PATCH /api/client-admin/team/add-va  { vaId }
 * Send a VA this client added a fresh confirmation email (the first one can
 * expire or go to spam). Only for VAs this org created, only while unconfirmed.
 */
export async function PATCH(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const { organizationId } = auth;
  const { vaId } = ((await request.json().catch(() => null)) ?? {}) as { vaId?: unknown };
  if (typeof vaId !== "string" || !UUID.test(vaId)) return Response.json({ error: "vaId is required" }, { status: 400 });

  const admin = serviceClient();
  const { data: addedHere } = await admin
    .from("invitations")
    .select("id, email, expires_at")
    .eq("organization_id", organizationId)
    .eq("used_by", vaId)
    .is("org_role", null)
    .limit(1)
    .maybeSingle();
  if (!addedHere) return Response.json({ error: "Not found" }, { status: 404 });

  const { data: authUser } = await admin.auth.admin.getUserById(vaId);
  const email = authUser?.user?.email;
  if (!email) return Response.json({ error: "Not found" }, { status: 404 });
  if (authUser.user?.email_confirmed_at) {
    return Response.json({ success: true, message: `${email} is already confirmed — they can sign in now.` });
  }
  if (Date.now() - new Date(addedHere.expires_at as string).getTime() < RESEND_COOLDOWN_MS) {
    return Response.json({ error: "That email was just sent. Give it a few minutes before resending." }, { status: 429 });
  }

  // A magic link confirms an unconfirmed email when used.
  const { data: link, error } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
    options: { redirectTo: `${SITE_URL}/auth/confirm` },
  });
  const hashed = link?.properties?.hashed_token;
  if (error || !hashed) return Response.json({ error: "Couldn't make a new link. Try again." }, { status: 500 });

  await admin.from("invitations").update({ expires_at: new Date().toISOString() }).eq("id", addedHere.id);
  const { data: org } = await admin.from("organizations").select("name").eq("id", organizationId).maybeSingle();
  const sent = await sendAddedToTeamEmail({
    email,
    orgName: (org?.name as string | null) ?? "Your client",
    confirmUrl: `${SITE_URL}/auth/confirm?token_hash=${hashed}&type=magiclink`,
  }).catch(() => null);
  if (!sent?.ok) {
    console.error("add-va resend: confirmation email failed", sent?.status ?? "no response", await sent?.text().catch(() => ""));
    return Response.json({ error: "The email didn't send. Try again in a few minutes." }, { status: 502 });
  }
  return Response.json({ success: true, message: `Confirmation email sent again to ${email}.` });
}
