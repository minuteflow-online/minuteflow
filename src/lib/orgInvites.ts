import type { SupabaseClient, User } from "@supabase/supabase-js";
import { sendResendEmailAlways } from "@/lib/sendEmail";
import { escapeHtml, plainToHtml } from "@/lib/richText";
import { notifyOne } from "@/lib/notifyOne";
import { isFounder } from "@/lib/financialAccess";

/*
 * How a client brings a VA onto their team: Invite VA (/api/organization-invites)
 * and Add VA (/api/client-admin/team/add-va). Shared here so both treat an
 * email that already has a MinuteFlow account the same way, and send the same
 * emails.
 */

const RESEND_API_KEY = process.env.RESEND_API_KEY!;
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";

/** Same choices as the staff Invite VA pop-up. */
export const EMPLOYMENT_TYPES = ["full_time", "part_time", "hourly", "per_task"] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];
export const INVITE_MESSAGE_MAX = 1000;

/** Employment type + personal message from an invite form; null fields when left blank. */
export function readInviteExtras(body: {
  employment_type?: unknown;
  message?: unknown;
}): { employmentType: EmploymentType | null; message: string | null } | { error: string } {
  const rawType = typeof body.employment_type === "string" ? body.employment_type.trim() : "";
  if (rawType && !(EMPLOYMENT_TYPES as readonly string[]).includes(rawType)) {
    return { error: "Pick an employment type from the list." };
  }
  const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
  if (rawMessage.length > INVITE_MESSAGE_MAX) {
    return { error: `Keep the personal message under ${INVITE_MESSAGE_MAX} characters.` };
  }
  return { employmentType: (rawType || null) as EmploymentType | null, message: rawMessage || null };
}

export const ADD_VA_PASSWORD_MIN = 6;
const USERNAME_RE = /^[A-Za-z0-9._-]{2,40}$/;

export type AddVaInput = {
  email: string;
  password: string;
  username: string;
  fullName: string;
  department: string | null;
  position: string | null;
};

/** The client's Add VA form, checked and tidied. Same required fields as staff Add VA. */
export function readAddVaInput(body: Record<string, unknown>): AddVaInput | { error: string } {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const email = str(body.email).toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  const username = str(body.username);
  const fullName = str(body.full_name);
  if (!email || !password || !username || !fullName) {
    return { error: "Email, password, username and full name are required." };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "That email address doesn't look right." };
  if (password.length < ADD_VA_PASSWORD_MIN) {
    return { error: `Password must be at least ${ADD_VA_PASSWORD_MIN} characters.` };
  }
  if (!USERNAME_RE.test(username)) {
    return { error: "Username can use letters, numbers, dots, dashes and underscores (2–40 characters)." };
  }
  if (fullName.length > 120) return { error: "Full name is too long." };
  const department = str(body.department).slice(0, 80) || null;
  const position = str(body.position).slice(0, 80) || null;
  return { email, password, username, fullName, department, position };
}

/**
 * Finds an auth user by email. listUsers() pages (50 by default), so a bare
 * call only ever searched the first page and silently missed everyone else.
 */
export async function findAuthUserByEmail(admin: SupabaseClient, email: string): Promise<User | null> {
  const perPage = 1000;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data?.users ?? [];
    const hit = users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit;
    if (users.length < perPage) return null;
  }
  return null;
}

/**
 * Who a client can invite when the email already has an account: any active
 * agency person — VAs, and staff who also do VA work (Toni, 2026-12-15). Not
 * other clients, and not the Founder, who doesn't do tracked task work. Their
 * agency role is untouched: a client never gains any say over it.
 */
export function canJoinClientTeam(profile: { role?: string | null; is_active?: boolean | null } | null | undefined): boolean {
  return Boolean(profile?.role) && profile?.role !== "client" && !isFounder(profile) && profile?.is_active !== false;
}

/**
 * An email that already has an account is never added outright: it joins as
 * "invited" until the person accepts on their own dashboard. Accounts that
 * can't join (see canJoinClientTeam) get nothing — and the caller answers the
 * same either way, so it never confirms an email is on MinuteFlow.
 */
export async function inviteExistingAccount(
  admin: SupabaseClient,
  opts: { user: User; email: string; organizationId: string; invitedBy: string; orgName: string; message: string | null }
): Promise<{ ok: true } | { error: string; status: number }> {
  const { data: profile } = await admin.from("profiles").select("role, is_active").eq("id", opts.user.id).maybeSingle();
  if (!canJoinClientTeam(profile)) return { ok: true };

  const { data: existingMember } = await admin
    .from("organization_members")
    .select("id, status")
    .eq("organization_id", opts.organizationId)
    .eq("va_id", opts.user.id)
    .maybeSingle();
  if (existingMember) {
    return {
      error:
        existingMember.status === "active"
          ? "This person is already on your team."
          : "You've already invited this person — they haven't accepted yet.",
      status: 409,
    };
  }

  const { error } = await admin.from("organization_members").insert({
    organization_id: opts.organizationId,
    va_id: opts.user.id,
    status: "invited",
    invited_by: opts.invitedBy,
  });
  if (error) return { error: error.message, status: 500 };

  await notifyExistingVa(admin, {
    vaId: opts.user.id,
    email: opts.email,
    senderId: opts.invitedBy,
    orgName: opts.orgName,
    message: opts.message,
  });
  return { ok: true };
}

/** Bell notification + email telling an existing VA about a team invite. */
export async function notifyExistingVa(
  admin: SupabaseClient,
  { vaId, email, senderId, orgName, message = null }: { vaId: string; email: string; senderId: string; orgName: string; message?: string | null }
) {
  const who = orgName || "A client";
  await notifyOne(admin, {
    targetUserId: vaId,
    senderId,
    content: `${who} invited you to join their team. Accept or decline it on your dashboard.${message ? `\n\n"${message}"` : ""}`,
    telegram: `${who} invited you to join their team on MinuteFlow. Open your dashboard to accept or decline.`,
    topic: "org_invite",
    linkPath: "/dashboard",
  });

  await sendResendEmailAlways(
    {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [email],
        subject: `${orgName} invited you to their team on MinuteFlow`,
        html: emailShell({
          title: "You're invited to a team",
          body: `<strong>${escapeHtml(orgName)}</strong> has invited you to join their team on MinuteFlow. Sign in and
          you'll see the invite at the top of your dashboard — accept it to start working with them,
          or decline it. Nothing is shared with them unless you accept.`,
          message,
          orgName,
        }),
      }),
    },
    { type: "org_invite", label: email, sublabel: "Invited existing user" }
  ).catch(() => {});
}

/**
 * Who can be a client's co-admin when the email already has an account:
 * anyone active — founder, staff or VA (Toni, 2026-12-24: "it should not
 * matter"). Their own role is never touched; co-admin powers live in
 * organization_coadmins and only reach that one client. Client logins are
 * the exception: they already run a team of their own.
 */
export function canBeCoadmin(profile: { role?: string | null; is_active?: boolean | null } | null | undefined): boolean {
  return Boolean(profile?.role) && profile?.role !== "client" && profile?.is_active !== false;
}

/**
 * Invites an existing account to co-admin a client's team. Nothing changes
 * until they accept in MinuteFlow (bell + dashboard), same as a VA invite.
 */
export async function inviteExistingCoadmin(
  admin: SupabaseClient,
  opts: { user: User; email: string; organizationId: string; invitedBy: string; orgName: string; inviterName: string }
): Promise<{ ok: true } | { error: string; status: number }> {
  const { data: profile } = await admin.from("profiles").select("role, is_active").eq("id", opts.user.id).maybeSingle();
  if (profile?.role === "client") {
    return {
      error: "That email is already used by another client's MinuteFlow account, so it can't be a co-admin here. Ask them for a different email.",
      status: 409,
    };
  }
  if (!canBeCoadmin(profile)) return { ok: true };

  const { data: existing } = await admin
    .from("organization_coadmins")
    .select("id, status")
    .eq("organization_id", opts.organizationId)
    .eq("profile_id", opts.user.id)
    .maybeSingle();
  if (existing) {
    return {
      error:
        existing.status === "active"
          ? "This person is already a co-admin of your team."
          : "You've already invited this person — they haven't accepted yet.",
      status: 409,
    };
  }

  const { error } = await admin.from("organization_coadmins").insert({
    organization_id: opts.organizationId,
    profile_id: opts.user.id,
    status: "invited",
    invited_by: opts.invitedBy,
  });
  if (error) return { error: error.message, status: 500 };

  const who = opts.orgName || "A client";
  await notifyOne(admin, {
    targetUserId: opts.user.id,
    senderId: opts.invitedBy,
    content: `${who} invited you to be a co-admin of their team. Accept or decline it on your dashboard.`,
    telegram: `${who} invited you to be a co-admin of their team on MinuteFlow. Open your dashboard to accept or decline.`,
    topic: "org_invite",
    linkPath: "/dashboard",
  });

  await sendResendEmailAlways(
    {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [opts.email],
        subject: `${opts.inviterName} invited you to help run ${who} on MinuteFlow`,
        html: emailShell({
          title: "You're invited to co-admin a team",
          subtitle: escapeHtml(who),
          body: `<strong>${escapeHtml(opts.inviterName)}</strong> invited you to help run <strong>${escapeHtml(who)}</strong>
          on MinuteFlow — managing its VAs, tasks and submissions. Sign in and you'll see the invite at the top of
          your dashboard. Your own account and work stay exactly as they are.`,
          message: null,
          orgName: who,
          button: { href: `${SITE_URL}/dashboard`, label: "Open MinuteFlow" },
        }),
      }),
    },
    { type: "org_invite", label: opts.email, sublabel: "Co-admin invite (existing user)" }
  ).catch(() => {});

  return { ok: true };
}

/** The "create your account" email for a signup invite. */
export function sendSignupInviteEmail({
  email,
  orgName,
  inviteUrl,
  message = null,
}: {
  email: string;
  orgName: string;
  inviteUrl: string;
  message?: string | null;
}) {
  return sendResendEmailAlways(
    {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [email],
        subject: `You're invited to join ${orgName} on MinuteFlow`,
        html: emailShell({
          title: "You're invited!",
          subtitle: `Join ${escapeHtml(orgName)}'s team on MinuteFlow`,
          body: `You've been invited to create your MinuteFlow account and start working with <strong>${escapeHtml(orgName)}</strong>.
          Click the button below to set up your account — this link is valid for <strong>72 hours</strong>.`,
          message,
          orgName,
          button: { href: inviteUrl, label: "Create My Account" },
        }),
      }),
    },
    { type: "org_invite", label: email, sublabel: orgName }
  );
}

/**
 * Add VA: the client made the account; the VA confirms it's their email
 * before it works. The link signs them in and asks them to choose a password.
 */
export function sendAddedToTeamEmail({ email, orgName, confirmUrl }: { email: string; orgName: string; confirmUrl: string }) {
  return sendResendEmailAlways(
    {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [email],
        subject: `${orgName} added you to their team on MinuteFlow`,
        html: emailShell({
          title: "Confirm your email",
          subtitle: `${escapeHtml(orgName)} added you to their team`,
          body: `<strong>${escapeHtml(orgName)}</strong> created a MinuteFlow account for you so you can work with their team.
          Confirm this is your email to switch it on — you'll then choose your own password.
          If you weren't expecting this, you can ignore this email and the account stays switched off.`,
          message: null,
          orgName,
          button: { href: confirmUrl, label: "Confirm my email" },
        }),
      }),
    },
    { type: "org_invite", label: email, sublabel: `Added by ${orgName}` }
  );
}

/** A client asked for a VA they added to get a password reset. The link signs the VA in — inbox only. */
export function sendVaPasswordResetEmail({ email, orgName, resetUrl }: { email: string; orgName: string; resetUrl: string }) {
  return sendResendEmailAlways(
    {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [email],
        subject: "Reset your MinuteFlow password",
        html: emailShell({
          title: "Reset your password",
          subtitle: `${escapeHtml(orgName)} requested this for you`,
          body: `<strong>${escapeHtml(orgName)}</strong> asked us to send you a link to choose a new MinuteFlow password.
          The link works for 1 hour. Your current password keeps working until you choose a new one,
          so if you don't need this you can ignore this email.`,
          message: null,
          orgName,
          button: { href: resetUrl, label: "Choose a new password" },
        }),
      }),
    },
    { type: "password_reset", label: email, sublabel: `Requested by ${orgName}` }
  );
}

function emailShell({
  title,
  subtitle,
  body,
  message,
  orgName,
  button,
}: {
  title: string;
  subtitle?: string;
  body: string;
  message: string | null;
  orgName: string;
  button?: { href: string; label: string };
}): string {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin: 0; padding: 0; background-color: #faf6f0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
  <div style="max-width: 520px; margin: 0 auto; padding: 40px 16px;">
    <div style="background: #fff; border-radius: 12px; border: 1px solid #e8e0d4; overflow: hidden;">
      <div style="padding: 32px 36px 24px; border-bottom: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.8px; color: #9e9080; margin-bottom: 6px;">MinuteFlow</div>
        <div style="font-size: 24px; font-weight: 700; color: #c0704e;">${title}</div>${
          subtitle ? `\n        <div style="font-size: 13px; color: #6b5e52; margin-top: 4px;">${subtitle}</div>` : ""
        }
      </div>
      <div style="padding: 28px 36px;">
        <p style="font-size: 14px; color: #3d2b1f; line-height: 1.6; margin: 0 0 20px;">
          ${body}
        </p>${
          message
            ? `
        <div style="margin: 0 0 20px; padding: 14px 16px; background: #faf6f0; border-left: 3px solid #c0704e; border-radius: 6px;">
          <div style="font-size: 11px; font-weight: 600; color: #9e9080; margin-bottom: 6px;">A note from ${escapeHtml(orgName)}</div>
          <div style="font-size: 14px; color: #3d2b1f; line-height: 1.6;">${plainToHtml(message)}</div>
        </div>`
            : ""
        }${
          button
            ? `
        <div style="text-align: center; margin: 28px 0;">
          <a href="${button.href}" style="display: inline-block; background: #c0704e; color: #fff; text-decoration: none; font-size: 14px; font-weight: 600; padding: 14px 32px; border-radius: 8px;">
            ${button.label}
          </a>
        </div>`
            : ""
        }
      </div>
      <div style="padding: 16px 36px; background: #faf6f0; border-top: 1px solid #e8e0d4; text-align: center;">
        <div style="font-size: 11px; color: #9e9080;">MinuteFlow · Time tracking for virtual assistants</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}
