import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendResendEmail } from "@/lib/sendEmail";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { hasAdminPanelAccess, hasFinancialAccess, canGrantRoles, isFounder } from "@/lib/financialAccess";
import { parsePayRate, savePayRate } from "@/lib/profilePayRate";
import { allowSignup } from "@/lib/signupAllowance";

export const dynamic = "force-dynamic";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

/** This is Team Management's backing API — only reachable from the admin
 * panel, so it's gated to admin-panel access (Admin, Manager, Specialist, or
 * Founder/CEO/Accounting), not the broader hasBroadAdminAccess tier.
 * Coordinator gets broad Insights/Productivity visibility elsewhere but not
 * this. Pay rates, role escalation, and admin_permissions grants are
 * enforced field-by-field in each handler below, gated to financial access
 * (Founder/CEO/Accounting) or role-granting (CEO/Founder) specifically. */
async function verifyAdmin(): Promise<{ userId: string; role: string; isFinancialAccess: boolean } | Response> {
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department")
    .eq("id", user.id)
    .single();
  if (!profile || !hasAdminPanelAccess(profile)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  return { userId: user.id, role: profile.role, isFinancialAccess: hasFinancialAccess(profile) };
}

/**
 * Refuses an action targeting a Founder/CEO account unless that same account
 * is the one acting — the same rule already applied to the role field below
 * (a founder's role can only be changed by that account), extended to the
 * other ways this route can act on someone: resetting their password,
 * banning them, and deleting them outright. Without this, any Admin,
 * Manager, or Specialist (everyone verifyAdmin lets through) could lock a
 * Founder/CEO out of their own account or remove it.
 *
 * Returns a Response to short-circuit on, or null to continue as normal.
 */
export async function guardFounderAccount(
  adminClient: Pick<SupabaseClient, "from">,
  targetUserId: string,
  callerUserId: string,
  action: string
): Promise<Response | null> {
  if (targetUserId === callerUserId) return null;
  const { data: targetProfile } = await adminClient
    .from("profiles")
    .select("role")
    .eq("id", targetUserId)
    .single();
  if (isFounder(targetProfile)) {
    return Response.json(
      { error: `Only that account can ${action} for a Founder/CEO account.` },
      { status: 403 }
    );
  }
  return null;
}

/** POST: Create a new user via Supabase Admin API */
export async function POST(request: Request) {
  const authResult = await verifyAdmin();
  if (authResult instanceof Response) return authResult;
  const isFullAdmin = authResult.isFinancialAccess;

  const body = await request.json();
  let { email, password, username, full_name, role, department, position, pay_rate, pay_rate_type } = body;

  if (!email || !password || !username || !full_name) {
    return Response.json(
      { error: "email, password, username, and full_name are required" },
      { status: 400 }
    );
  }

  // Only CEO/Founder may set a role other than the Staff default; only full
  // admins (Founder/CEO/Accounting) may set pay rates.
  if (role && role !== "va" && !canGrantRoles({ role: authResult.role })) {
    return Response.json({ error: "Only CEO or Founder can set a role other than Staff" }, { status: 403 });
  }
  if (!isFullAdmin) {
    pay_rate = 0;
    pay_rate_type = "hourly";
  }

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // No invitation behind an admin-created account, so let it past the
  // database's invitation-only check first (see @/lib/signupAllowance).
  if (!(await allowSignup(adminClient, email, "admin_add_user"))) {
    return Response.json({ error: "Couldn't create that account. Try again." }, { status: 500 });
  }

  // Create user via admin API
  const { data: newUser, error: createError } =
    await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        username,
        full_name,
        role: role || "va",
      },
    });

  if (createError) {
    return Response.json({ error: createError.message }, { status: 400 });
  }

  // Update profile with additional fields (trigger creates baseline profile)
  if (newUser?.user) {
    await adminClient
      .from("profiles")
      .update({
        department: department || null,
        position: position || null,
        role: role || "va",
        pay_rate_type: pay_rate_type || "hourly",
        visible_for_collaboration: false,
      })
      .eq("id", newUser.user.id);

    // The amount goes to the private pay table, never to profiles.
    const payError = await savePayRate(adminClient, newUser.user.id, parsePayRate(pay_rate) ?? 0);
    if (payError) console.error("users POST: pay rate not saved", payError);

    // Seed the pay rate history with the initial rate as the open entry
    await adminClient.from("pay_rate_history").insert({
      user_id: newUser.user.id,
      rate_amount: pay_rate || 0,
      rate_type: pay_rate_type || "hourly",
      effective_date: new Date().toISOString().slice(0, 10),
      end_date: null,
    });
  }

  return Response.json({ user: newUser.user }, { status: 201 });
}

/** PUT: Reset a user's password via Supabase Admin API */
export async function PUT(request: Request) {
  const authResult = await verifyAdmin();
  if (authResult instanceof Response) return authResult;

  const body = await request.json();
  const { userId, newPassword } = body;

  if (!userId || !newPassword) {
    return Response.json(
      { error: "userId and newPassword are required" },
      { status: 400 }
    );
  }

  if (newPassword.length < 6) {
    return Response.json(
      { error: "Password must be at least 6 characters" },
      { status: 400 }
    );
  }

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const guardError = await guardFounderAccount(
    adminClient,
    userId,
    (authResult as { userId: string }).userId,
    "reset the password"
  );
  if (guardError) return guardError;

  try {
    const res = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/users/${userId}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          apikey: SUPABASE_SERVICE_ROLE_KEY,
        },
        body: JSON.stringify({ password: newPassword }),
      }
    );

    if (!res.ok) {
      const errData = await res.json();
      return Response.json(
        { error: errData.msg || errData.message || "Failed to reset password" },
        { status: res.status }
      );
    }

    return Response.json({ success: true });
  } catch {
    return Response.json(
      { error: "Failed to connect to auth service" },
      { status: 500 }
    );
  }
}

/** PATCH: Update user profile, disable user, or send password reset link */
export async function PATCH(request: Request) {
  const authResult = await verifyAdmin();
  if (authResult instanceof Response) return authResult;
  const isFullAdmin = authResult.isFinancialAccess;

  const body = await request.json();
  const { user_id, action, email, ...updates } = body;

  // Only financial-access accounts (Founder/CEO/Accounting) may see/change
  // pay rates or grant admin_permissions bundles (see adminPermissions.ts)
  // — everyone else with broad access (admin, manager, IT, Project
  // Coordinator) can't self-escalate or escalate anyone else. Changing a
  // role at all is further restricted to CEO/Founder specifically (see
  // canGrantRoles in financialAccess.ts) — an Accounting Specialist gets
  // financial visibility but not role-granting.
  if (!isFullAdmin) {
    delete updates.pay_rate;
    delete updates.pay_rate_type;
    delete updates.pay_currency;
    delete updates.admin_permissions;
  }
  if ("role" in updates && !canGrantRoles({ role: authResult.role })) {
    return Response.json({ error: "Only CEO or Founder can change roles" }, { status: 403 });
  }

  // ── Send Password Reset Link ──────────────────────────────────────────────
  if (action === "send_reset_link") {
    if (!email) {
      return Response.json({ error: "email is required" }, { status: 400 });
    }
    const RESEND_API_KEY = process.env.RESEND_API_KEY!;
    const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://minuteflow.click";

    const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
      type: "recovery",
      email,
      options: { redirectTo: `${SITE_URL}/update-password` },
    });

    if (linkError || !linkData?.properties?.action_link) {
      return Response.json({ error: linkError?.message || "Failed to generate reset link" }, { status: 400 });
    }

    const resetLink = linkData.properties.action_link;

    const resendRes = await sendResendEmail({
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Toni Colina <noreply@minuteflow.click>",
        to: [email],
        subject: "Reset your MinuteFlow password",
        html: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#faf6f0;border-radius:12px;">
            <h2 style="font-size:20px;color:#3d2b1f;margin-bottom:8px;">Reset your password</h2>
            <p style="font-size:14px;color:#6b5e52;margin-bottom:24px;">
              Your MinuteFlow admin has sent you a password reset link. Click the button below to set a new password.
            </p>
            <a href="${resetLink}" style="display:inline-block;background:#c0704e;color:#fff;font-size:14px;font-weight:600;padding:12px 28px;border-radius:8px;text-decoration:none;">
              Reset Password
            </a>
            <p style="font-size:12px;color:#9e9080;margin-top:24px;">
              This link expires in 24 hours. If you didn&apos;t expect this email, you can ignore it.
            </p>
          </div>
        `,
      }),
    }, { log: { type: "password_reset", label: email, sublabel: "Admin-initiated" } });

    if (!resendRes.ok) {
      return Response.json({ error: "Reset link generated but email failed to send." }, { status: 500 });
    }

    return Response.json({ success: true, message: `Password reset email sent to ${email}` });
  }

  if (!user_id) {
    return Response.json({ error: "user_id is required" }, { status: 400 });
  }

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // A founder-role account's role can only ever be changed by that same
  // account — nobody else, including another founder or full admin, can
  // alter it through this endpoint.
  if ("role" in updates) {
    const { data: targetProfile } = await adminClient
      .from("profiles")
      .select("role")
      .eq("id", user_id)
      .single();
    if (targetProfile?.role === "founder" && user_id !== authResult.userId) {
      return Response.json({ error: "A founder's role can only be changed by that account." }, { status: 403 });
    }
  }

  // If disabling/enabling user, use admin API
  if ("disabled" in updates) {
    const banned = !!updates.disabled;
    if (banned) {
      const guardError = await guardFounderAccount(
        adminClient,
        user_id,
        authResult.userId,
        "disable"
      );
      if (guardError) return guardError;
    }
    const { error: banError } = await adminClient.auth.admin.updateUserById(
      user_id,
      { ban_duration: banned ? "876000h" : "none" }
    );
    if (banError) {
      return Response.json({ error: banError.message }, { status: 400 });
    }
    delete updates.disabled;
  }

  // Update profile fields
  const profileUpdates: Record<string, unknown> = {};
  const allowedFields = [
    "full_name",
    "username",
    "role",
    "department",
    "position",
    "pay_rate_type",
    "pay_currency",
    "is_active",
    "can_see_available_tasks",
    "visible_for_collaboration",
    "employment_type",
    "requires_extension",
    "extension_popup_shown",
    "admin_permissions",
    "assignments_label",
    "emails_disabled",
    "clock_in_disabled",
    "hidden_from_filters",
    "web_tracking_override_until",
  ];
  for (const field of allowedFields) {
    if (field in updates) {
      profileUpdates[field] = updates[field];
    }
  }

  // Payment details are private (profile_payment_accounts): finance-access staff only.
  if ("payment_accounts" in updates) {
    if (!authResult.isFinancialAccess) {
      return Response.json({ error: "Only finance-access admins can change payment details." }, { status: 403 });
    }
    const { error: payError } = await adminClient
      .from("profile_payment_accounts")
      .upsert(
        { profile_id: user_id, payment_accounts: updates.payment_accounts ?? {}, updated_at: new Date().toISOString() },
        { onConflict: "profile_id" }
      );
    if (payError) {
      return Response.json({ error: payError.message }, { status: 400 });
    }
  }

  if ("pay_currency" in profileUpdates && !["USD", "PHP"].includes(String(profileUpdates.pay_currency))) {
    return Response.json({ error: "pay_currency must be USD or PHP" }, { status: 400 });
  }

  // The pay amount lives in the private pay table (non-finance callers had it
  // stripped above).
  if ("pay_rate" in updates) {
    const amount = parsePayRate(updates.pay_rate);
    if (amount === undefined) {
      return Response.json({ error: "pay_rate must be a number of 0 or more" }, { status: 400 });
    }
    const payError = await savePayRate(adminClient, user_id, amount);
    if (payError) {
      return Response.json({ error: payError }, { status: 400 });
    }
  }

  if (Object.keys(profileUpdates).length > 0) {
    const { error: updateError } = await adminClient
      .from("profiles")
      .update(profileUpdates)
      .eq("id", user_id);

    if (updateError) {
      return Response.json({ error: updateError.message }, { status: 400 });
    }
  }

  return Response.json({ success: true });
}

/** DELETE: Delete a user (profile + auth account) */
export async function DELETE(request: Request) {
  const authResult = await verifyAdmin();
  if (authResult instanceof Response) return authResult;

  const { searchParams } = new URL(request.url);
  const userId = searchParams.get("userId");

  if (!userId) {
    return Response.json({ error: "userId is required" }, { status: 400 });
  }

  // Prevent admin from deleting themselves
  if (userId === (authResult as { userId: string }).userId) {
    return Response.json(
      { error: "You cannot delete your own account" },
      { status: 400 }
    );
  }

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const guardError = await guardFounderAccount(
    adminClient,
    userId,
    (authResult as { userId: string }).userId,
    "delete the account"
  );
  if (guardError) return guardError;

  // Check how many time logs this user has
  const { count: logCount } = await adminClient
    .from("time_logs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);

  // Delete related records in order (to avoid FK constraint issues)
  // 1. task_screenshots
  await adminClient.from("task_screenshots").delete().eq("user_id", userId);

  // 2. sessions
  await adminClient.from("sessions").delete().eq("user_id", userId);

  // 3. team_assignments (as VA or manager)
  await adminClient.from("team_assignments").delete().eq("va_id", userId);
  await adminClient.from("team_assignments").delete().eq("manager_id", userId);

  // 4. messages (sent to or sent by)
  await adminClient.from("messages").delete().eq("target_user_id", userId);
  await adminClient.from("messages").delete().eq("sender_id", userId);

  // 5. extension_heartbeats
  await adminClient.from("extension_heartbeats").delete().eq("user_id", userId);

  // 6. time_correction_requests (requested by)
  await adminClient
    .from("time_correction_requests")
    .delete()
    .eq("requested_by", userId);

  // 7. time_log_edits (edited by)
  await adminClient.from("time_log_edits").delete().eq("edited_by", userId);

  // 8. capture_requests
  await adminClient
    .from("capture_requests")
    .delete()
    .eq("target_user_id", userId);
  await adminClient
    .from("capture_requests")
    .delete()
    .eq("requested_by", userId);

  // 9. time_logs
  await adminClient.from("time_logs").delete().eq("user_id", userId);

  // 10. profile (CASCADE should handle this from auth deletion, but be explicit)
  await adminClient.from("profiles").delete().eq("id", userId);

  // 11. Delete auth user
  const { error: deleteError } =
    await adminClient.auth.admin.deleteUser(userId);

  if (deleteError) {
    return Response.json({ error: deleteError.message }, { status: 400 });
  }

  return Response.json({
    success: true,
    time_logs_deleted: logCount || 0,
  });
}
