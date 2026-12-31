"use server";

import { redirect } from "next/navigation";
import { sendResendEmailAlways } from "@/lib/sendEmail";
import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { allowSignup } from "@/lib/signupAllowance";

const SERVICE_UNAVAILABLE = "Service temporarily unavailable. Please try again in a moment.";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms)
    ),
  ]);
}

export async function signIn(
  prevState: { error: string } | null,
  formData: FormData
) {
  const supabase = await createClient();

  const email = formData.get("email") as string;
  const password = formData.get("password") as string;

  if (!email || !password) {
    return { error: "Email and password are required." };
  }

  let error;
  try {
    const result = await withTimeout(
      supabase.auth.signInWithPassword({ email, password }),
      12000
    );
    error = result.error;
  } catch {
    return { error: SERVICE_UNAVAILABLE };
  }

  if (error) {
    return { error: error.message };
  }

  redirect("/dashboard");
}

export async function signUp(
  prevState: { error: string } | null,
  formData: FormData
) {
  const supabase = await createClient();

  const email = formData.get("email") as string;
  const password = formData.get("password") as string;
  const username = formData.get("username") as string;
  const fullName = formData.get("full_name") as string;
  const role = formData.get("role") as string;

  if (!email || !password || !username || !fullName) {
    return { error: "All fields are required." };
  }

  // Only invited emails can register
  const normalizedEmail = email.toLowerCase().trim();
  const { data: invite, error: inviteCheckError } = await supabase
    .from("invitations")
    .select("id")
    .eq("email", normalizedEmail)
    .limit(1)
    .maybeSingle();

  if (inviteCheckError) {
    return { error: SERVICE_UNAVAILABLE };
  }

  if (!invite) {
    return {
      error:
        "Only invited users can register. Please contact your admin to request an invitation.",
    };
  }

  let error;
  try {
    const result = await withTimeout(
      supabase.auth.signUp({
        email,
        password,
        options: { data: { username, full_name: fullName, role } },
      }),
      12000
    );
    error = result.error;
  } catch {
    return { error: SERVICE_UNAVAILABLE };
  }

  if (error) {
    return { error: error.message };
  }

  redirect("/dashboard");
}

// Client signup is intentionally open — unlike signUp() above, it is never
// gated by the `invitations` table. A client is a new customer, not staff.
export async function signUpClient(
  prevState: { error: string } | null,
  formData: FormData
) {
  const orgName = (formData.get("org_name") as string)?.trim();
  const fullName = (formData.get("full_name") as string)?.trim();
  const email = (formData.get("email") as string)?.trim().toLowerCase();
  const password = formData.get("password") as string;
  const inviteCode = (formData.get("code") as string | null)?.trim() || null;
  // Signed up through the AAO link → an AAO client (no payroll access);
  // otherwise an independent client. An admin can correct it later.
  const clientType = formData.get("from") === "aao" ? "aao" : "independent";

  // A co-admin invite joins an existing org instead of creating one.
  if (inviteCode) {
    return joinOrgAsCoAdmin({ code: inviteCode, fullName, email, password });
  }

  if (!orgName || !fullName || !email || !password) {
    return { error: "All fields are required." };
  }

  const supabase = await createClient();

  // Service role: lets this sign-up past the invitation-only check in the
  // database (handle_new_user), then fixes up the new profile below.
  const adminClient = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
  if (!(await allowSignup(adminClient, email, "client_signup"))) {
    return { error: SERVICE_UNAVAILABLE };
  }

  let userId: string | undefined;
  // Whether Supabase signed them straight in (no email confirmation needed).
  let signedIn = false;
  try {
    const result = await withTimeout(
      supabase.auth.signUp({
        email,
        password,
        options: {
          data: { full_name: fullName },
          // After "Confirm my email", land on Sign In with a "your email is
          // confirmed" note instead of a bare page.
          emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click"}/login?confirmed=1`,
        },
      }),
      12000
    );
    if (result.error) {
      return { error: result.error.message };
    }
    // An email that already has an account comes back as an "obfuscated"
    // user with no identities instead of an error (email confirmation is on).
    // Never treat that as a new signup — the code below would otherwise turn
    // the existing account (staff included) into this new org's client.
    if (result.data.user && (result.data.user.identities?.length ?? 0) === 0) {
      return { error: "An account with this email already exists. Sign in instead, or use a different email." };
    }
    userId = result.data.user?.id;
    signedIn = Boolean(result.data.session);
  } catch {
    return { error: SERVICE_UNAVAILABLE };
  }

  if (!userId) {
    return { error: SERVICE_UNAVAILABLE };
  }

  // handle_new_user() inserts the profile as role 'client' (from the
  // client_signup allowance above) with no org — attach the new org, using
  // the service role since this user can't grant themselves that.

  const { data: org, error: orgError } = await adminClient
    .from("organizations")
    .insert({ name: orgName, owner_profile_id: userId, client_type: clientType })
    .select("id")
    .single();

  if (orgError || !org) {
    await adminClient.auth.admin.deleteUser(userId);
    return { error: SERVICE_UNAVAILABLE };
  }

  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ role: "client", organization_id: org.id })
    .eq("id", userId);

  if (profileError) {
    await adminClient.auth.admin.deleteUser(userId);
    return { error: SERVICE_UNAVAILABLE };
  }

  // Mark the login itself as a client so the proxy can keep it off staff
  // APIs without a profile lookup per request (see clientApiGuard.ts).
  // app_metadata is only writable by the service role, never by the user.
  const { error: metaError } = await adminClient.auth.admin.updateUserById(userId, {
    app_metadata: { account_type: "client" },
  });

  if (metaError) {
    await adminClient.from("organizations").delete().eq("id", org.id);
    await adminClient.auth.admin.deleteUser(userId);
    return { error: SERVICE_UNAVAILABLE };
  }

  // Email confirmation is on, so there's no session yet: show "check your
  // email" instead of dropping them on a bare Sign In page, which read as if
  // signup had failed. (The email itself never goes in the URL.)
  redirect(signedIn ? "/client" : "/signup-client?sent=1");
}

/**
 * Sign up through a client co-admin invite (invitations.org_role = 'admin',
 * sent from the client's Team page). The new login becomes a client of the
 * inviting org — it never gets an org of its own and never becomes staff.
 * The email is the invite's, not whatever was typed, so a code can't be
 * spent on a different address.
 */
async function joinOrgAsCoAdmin({
  code,
  fullName,
  email,
  password,
}: {
  code: string;
  fullName: string;
  email: string;
  password: string;
}): Promise<{ error: string }> {
  if (!fullName || !password) {
    return { error: "All fields are required." };
  }
  if (password.length < 6) {
    return { error: "Password must be at least 6 characters." };
  }

  const adminClient = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  const { data: invite } = await adminClient
    .from("invitations")
    .select("id, email, expires_at, used_at, organization_id, org_role")
    .eq("code", code)
    .maybeSingle();

  if (!invite || invite.org_role !== "admin" || !invite.organization_id) {
    return { error: "This invite link isn't valid." };
  }
  if (invite.used_at) {
    return { error: "This invite has already been used. Sign in instead." };
  }
  if ((invite.expires_at as string) < new Date().toISOString()) {
    return { error: "This invite has expired. Ask for a new one." };
  }
  const inviteEmail = (invite.email as string).toLowerCase();
  if (email && email !== inviteEmail) {
    return { error: `This invite is for ${inviteEmail}. Use that email address.` };
  }

  const { data: created, error: createError } = await adminClient.auth.admin.createUser({
    email: inviteEmail,
    password,
    // The invite link went to this address, which verifies it.
    email_confirm: true,
    user_metadata: { full_name: fullName },
    app_metadata: { account_type: "client" },
  });
  if (createError || !created.user) {
    return { error: createError?.message ?? SERVICE_UNAVAILABLE };
  }
  const userId = created.user.id;

  // handle_new_user() inserts the profile as role 'va' — make it a client of
  // the inviting org (service role; the user can't grant themselves this).
  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ role: "client", organization_id: invite.organization_id, full_name: fullName })
    .eq("id", userId);
  if (profileError) {
    await adminClient.auth.admin.deleteUser(userId);
    return { error: SERVICE_UNAVAILABLE };
  }

  await adminClient
    .from("invitations")
    .update({ used_at: new Date().toISOString(), used_by: userId })
    .eq("id", invite.id);

  const supabase = await createClient();
  const { error: signInError } = await supabase.auth.signInWithPassword({ email: inviteEmail, password });
  if (signInError) {
    redirect("/login");
  }
  redirect("/client");
}

export async function resetPassword(
  prevState: { error: string; success?: boolean } | null,
  formData: FormData
) {
  const email = formData.get("email") as string;

  if (!email) {
    return { error: "Email is required." };
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";

  // Use admin client to generate a recovery link
  const adminClient = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  let resetLink: string;
  try {
    const result = await withTimeout(
      adminClient.auth.admin.generateLink({
        type: "recovery",
        email,
        options: { redirectTo: `${siteUrl}/auth/confirm` },
      }),
      12000
    );
    if (result.error) {
      return { error: result.error.message };
    }
    // Build a direct link on minuteflow.click instead of using the supabase.co
    // action_link — third-party domain links in emails trigger spam filters.
    const hashedToken = result.data.properties.hashed_token;
    resetLink = `${siteUrl}/auth/confirm?token_hash=${hashedToken}&type=recovery`;
  } catch {
    return { error: SERVICE_UNAVAILABLE };
  }

  // Send via Resend instead of Supabase's built-in email
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    return { error: SERVICE_UNAVAILABLE };
  }

  try {
    const res = await sendResendEmailAlways({
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "MinuteFlow <noreply@minuteflow.click>",
        to: [email],
        subject: "Reset your MinuteFlow password",
        html: buildPasswordResetEmail(resetLink),
      }),
    }, { type: "password_reset", label: email, sublabel: "Self-service" });

    if (!res.ok) {
      const err = await res.text();
      console.error("Resend password reset error:", err);
      return { error: "Failed to send reset email. Please try again." };
    }
  } catch {
    return { error: SERVICE_UNAVAILABLE };
  }

  return { error: "", success: true };
}

export async function updatePassword(
  prevState: { error: string; success?: boolean } | null,
  formData: FormData
) {
  const supabase = await createClient();

  const password = formData.get("password") as string;
  const confirmPassword = formData.get("confirm_password") as string;

  if (!password) return { error: "Password is required." };
  if (password.length < 6) return { error: "Password must be at least 6 characters." };
  if (password !== confirmPassword) return { error: "Passwords do not match." };

  const { error } = await supabase.auth.updateUser({ password });
  if (error) return { error: error.message };

  redirect("/dashboard");
}

function buildPasswordResetEmail(resetLink: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; background-color: #faf6f0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
  <div style="max-width: 480px; margin: 0 auto; padding: 32px 16px;">
    <div style="background: #fff; border-radius: 12px; border: 1px solid #e8e0d4; overflow: hidden;">
      <div style="padding: 28px 32px; border-bottom: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.8px; color: #9e9080; margin-bottom: 4px;">MinuteFlow</div>
        <div style="font-size: 22px; font-weight: 700; color: #c0704e;">Reset Your Password</div>
      </div>
      <div style="padding: 28px 32px;">
        <p style="font-size: 14px; color: #3d2b1f; line-height: 1.6; margin: 0 0 24px;">
          We received a request to reset your MinuteFlow password. Click the button below to set a new password.
        </p>
        <a href="${resetLink}" style="display: inline-block; background: #c0704e; color: #fff; font-size: 14px; font-weight: 600; padding: 12px 28px; border-radius: 8px; text-decoration: none;">
          Reset Password
        </a>
        <p style="font-size: 12px; color: #9e9080; margin: 24px 0 0; line-height: 1.6;">
          This link expires in 1 hour. If you didn't request a password reset, you can safely ignore this email.
        </p>
      </div>
      <div style="padding: 16px 32px; background: #faf6f0; border-top: 1px solid #e8e0d4; text-align: center;">
        <div style="font-size: 11px; color: #9e9080;">MinuteFlow · noreply@minuteflow.click</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export async function signOut() {
  const supabase = await createClient();
  try {
    await withTimeout(supabase.auth.signOut(), 8000);
  } catch {
    // best-effort signout
  }
  redirect("/login");
}
