import { createClient } from "@/lib/supabase/server";
import { sendResendEmail } from "@/lib/sendEmail";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import {
  computeGrossForRateType,
  formatPayMoney,
  formatRateSegments,
  normalizePayCurrency,
  parsePhpPerUsd,
  processingFeePesoNote,
  toUsd,
  type PayCurrency,
  type PayRateHistoryRow,
  type RateSegment,
} from "@/lib/payroll";
import { hasFinancialAccess } from "@/lib/financialAccess";
import { isPayrollEligible } from "@/lib/payrollHours";
import { workDaysFromProfile } from "@/lib/budget";
import { computeAttendancePay, type AttendancePay, type DayDecision } from "@/lib/salaryProration";
import { esc } from "@/lib/approvalPages";
import { fetchOutputTaskLinks, fetchUnpaidOutputTasks } from "@/lib/paystub";
import { loadPayRate } from "@/lib/profilePayRate";

export const dynamic = "force-dynamic";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

/**
 * POST /api/paystub/send
 * Body: { user_id, start_date, end_date, pay_period_label?, preview? }
 * If preview=true: returns calculation only, no email sent.
 * If preview=false (default): sends paystub email via Resend.
 */
export async function POST(request: Request) {
  // Auth check
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  // Financial access only (Founder/Accounting)
  const { data: callerProfile } = await supabase
    .from("profiles")
    .select("role, department")
    .eq("id", user.id)
    .single();
  if (!hasFinancialAccess(callerProfile)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = await request.json();
  const {
    user_id,
    start_date,
    end_date,
    pay_period_label,
    preview = false,
    payment_method,
    confirmation_number,
    payment_date,
    personal_message,
    custom_amount,
    company_name,
    custom_line_items,
    fee,
    // Output Based Tasks (fixed_pay_tasks) the caller chose to pay this run
    // despite not being Completed yet — Toni wants to be able to pay for
    // work with loose ends still open, without the payroll act itself
    // forcing a status change that implies it was fully signed off.
    // Completed items need no entry here; they're always included.
    included_output_item_ids = [],
    // Per-day payroll decisions for a salaried VA, keyed by YYYY-MM-DD:
    // "excused" (neither pays nor deducts) or "unpaid" (deducts regardless of
    // logged time). Anything absent is decided by whether they clocked in.
    day_decisions = {},
    // What the pay is actually worth this period, when the computed figure
    // isn't it — hours logged short of what was agreed, a flat amount, part of
    // another cycle settled here. The calculation is a suggestion; this is the
    // decision. Absent or null means take the computed figure.
    gross_override,
    // Pesos per 1 USD this payment was actually made at, for a PHP-paid VA.
    // Absent means the org default (organization_settings.php_per_usd).
    exchange_rate,
    // Overpayment Toni chose to carry to this VA's next paystub (entered on
    // the generator when the amount paid exceeds what's owed).
    carryover_out,
    // Credit from earlier carried overpayments, used against this paystub.
    carryover_in,
  } = body;
  const includedOutputItemIds = new Set<number>(
    Array.isArray(included_output_item_ids) ? included_output_item_ids.map((id: number) => Number(id)) : []
  );

  // Each item = rate × quantity (amount computed server-side). Older payloads
  // may carry only { label, amount } — treated as rate = amount, quantity = 1.
  const customLineItems: { label: string; rate: number; quantity: number; amount: number }[] = Array.isArray(custom_line_items)
    ? custom_line_items
        .map((item: { label?: string; rate?: number; quantity?: number; amount?: number }) => {
          const hasRate = item?.rate != null;
          const rate = hasRate ? Number(item?.rate) || 0 : Number(item?.amount) || 0;
          const quantity = hasRate ? Number(item?.quantity) || 0 : 1;
          return {
            label: String(item?.label ?? "").trim(),
            rate,
            quantity,
            amount: rate * quantity,
          };
        })
        .filter((item) => item.label || item.amount)
    : [];
  const customLineItemsTotal = customLineItems.reduce((sum, item) => sum + item.amount, 0);
  const feeAmount = Number(fee) || 0;

  if (!user_id || !start_date || !end_date) {
    return Response.json(
      { error: "user_id, start_date, and end_date are required" },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Fetch VA profile (include payment_accounts for display on paystub)
  const { data: vaProfile, error: profileError } = await adminClient
    .from("profiles")
    .select("full_name, pay_rate, pay_rate_type, pay_currency, position, work_days")
    .eq("id", user_id)
    .single();

  if (profileError || !vaProfile) {
    return Response.json({ error: "VA not found" }, { status: 404 });
  }
  // The pay amount comes from the private pay table, not profiles.
  const privatePayRate = await loadPayRate(adminClient, user_id);
  // Payment details live in the private profile_payment_accounts table.
  const { data: vaPaymentRow } = await adminClient
    .from("profile_payment_accounts")
    .select("payment_accounts")
    .eq("profile_id", user_id)
    .maybeSingle();
  const vaPaymentAccounts = ((vaPaymentRow as { payment_accounts?: unknown } | null)?.payment_accounts ?? {}) as Record<string, Record<string, string>>;

  // Fetch VA email from auth
  const { data: authData } = await adminClient.auth.admin.getUserById(user_id);
  const vaEmail = authData?.user?.email;
  if (!vaEmail) {
    return Response.json({ error: "VA has no email on file" }, { status: 400 });
  }

  // Filter by session_date (local date) — same as Financial tab.
  // Using start_time UTC would miss early-morning PH entries whose UTC timestamp
  // falls on the previous calendar day.
  const { data: logs } = await adminClient
    .from("time_logs")
    .select("start_time, end_time, duration_ms, task_name, category, session_date")
    .eq("user_id", user_id)
    .gte("session_date", start_date)
    .lte("session_date", end_date)
    .is("deleted_at", null)
    .order("start_time", { ascending: true });

  const entries = logs ?? [];

  // Group by session_date (local date) — matches Financial tab logic.
  // Eligibility (personal/clock-out excluded, break excluded for every VA
  // on/after the cutoff) lives in one place now — lib/payrollHours.ts — shared
  // with every other page that shows "how many hours does this person get
  // paid for" so they can't drift from what this route actually pays out.
  const byDate: Record<string, number> = {};
  // What was actually worked on, alongside how long it took. Hours alone say
  // nothing on a paystub for someone paid per task, or for anyone whose
  // entries carry little or no duration — Rhealin's stub showed 0.58 hrs
  // against $137.50 paid, with the 49 tasks behind it nowhere on the document.
  const byTask: Record<string, { ms: number; entries: number; firstDate: string }> = {};
  let totalMs = 0;

  for (const log of entries) {
    if (!isPayrollEligible(log, vaProfile.position)) continue;
    const dateKey = (log.session_date as string) || (log.start_time as string).split("T")[0];
    const ms = Number(log.duration_ms);
    byDate[dateKey] = (byDate[dateKey] || 0) + ms;
    const taskKey = ((log.task_name as string) || "Untitled task").trim();
    if (!byTask[taskKey]) byTask[taskKey] = { ms: 0, entries: 0, firstDate: dateKey };
    byTask[taskKey].ms += ms;
    byTask[taskKey].entries += 1;
    if (dateKey < byTask[taskKey].firstDate) byTask[taskKey].firstDate = dateKey;
    totalMs += ms;
  }

  const totalHours = totalMs / 3_600_000;

  // Most time on top, so the biggest pieces of work read first; entries with
  // no duration still appear, ordered by when they started.
  const taskBreakdown = Object.entries(byTask)
    .map(([task, t]) => ({ task, ms: t.ms, entries: t.entries, firstDate: t.firstDate }))
    .sort((a, b) => b.ms - a.ms || a.firstDate.localeCompare(b.firstDate));
  const payRate = Number(privatePayRate) || 0;
  const currency = normalizePayCurrency(vaProfile.pay_currency);
  // Financials are kept in dollars, so a peso payment carries the rate it was
  // made at. Dollar payments need none.
  const { data: orgSettings } = await adminClient
    .from("organization_settings")
    .select("php_per_usd")
    .limit(1)
    .maybeSingle();
  const defaultExchangeRate = parsePhpPerUsd(orgSettings?.php_per_usd);
  const exchangeRate = currency === "PHP" ? parsePhpPerUsd(exchange_rate) ?? defaultExchangeRate : null;

  // Rate-history-aware gross: each day is paid at the rate in effect that day.
  const { data: rateHistoryRaw } = await adminClient
    .from("pay_rate_history")
    .select("rate_amount, rate_type, effective_date, end_date")
    .eq("user_id", user_id)
    .order("effective_date", { ascending: false });
  const rateHistory = (rateHistoryRaw ?? []) as PayRateHistoryRow[];

  // A monthly salary is prorated by attendance — never hours x rate.
  const { grossPay: rateBasedGross, segments, rateByDate, isFixedPeriod, periodWeekdays, monthWeekdays } =
    computeGrossForRateType(byDate, rateHistory, payRate, vaProfile.pay_rate_type, start_date, end_date);

  // For a salary, the cycle is worth a fixed amount and each expected work day
  // in it an equal share, so a day with no clock-in at all is not paid. The
  // caller can excuse a day (no effect either way) or dock one outright. This
  // is a suggestion: whoever runs payroll still sets the amount actually paid.
  const attendance = isFixedPeriod
    ? computeAttendancePay({
        monthlySalary: payRate,
        periodStart: start_date,
        periodEnd: end_date,
        workDays: workDaysFromProfile(vaProfile),
        byDateMs: byDate,
        decisions: day_decisions as Record<string, DayDecision>,
      })
    : null;
  const suggestedGross = attendance ? attendance.suggestedGross : rateBasedGross;
  const overrideGross = gross_override === null || gross_override === undefined || gross_override === ""
    ? null
    : Number(gross_override);
  const grossPay = overrideGross != null && Number.isFinite(overrideGross) && overrideGross >= 0
    ? overrideGross
    : suggestedGross;

  // Snapshot by_date carries the per-day rate so portal/print can display
  // correct amounts without re-querying history. Legacy snapshots hold
  // plain ms numbers — readers handle both. A salaried day has no
  // meaningful per-day $ amount — 0, not a fallback to payRate, which would
  // draw it as if payRate were an hourly price.
  const byDateWithRates: Record<string, { ms: number; rate: number }> = {};
  for (const [date, ms] of Object.entries(byDate)) {
    byDateWithRates[date] = { ms, rate: isFixedPeriod ? 0 : rateByDate[date] ?? payRate };
  }
  const periodLabel =
    pay_period_label ||
    `${formatDate(start_date)} – ${formatDate(end_date)}`;

  // Fetch previous payments for this VA in the period (by period_start/period_end)
  const { data: prevPaymentsRaw } = await adminClient
    .from("va_payments")
    .select("id, amount, payment_date, payment_method, notes, confirmation_number")
    .eq("va_id", user_id)
    .gte("period_start", start_date)
    .lte("period_end", end_date)
    .order("payment_date", { ascending: true });

  const previousPayments = (prevPaymentsRaw ?? []).map((p) => ({
    id: p.id as string,
    amount: Number(p.amount),
    payment_date: p.payment_date as string,
    payment_method: p.payment_method as string,
    notes: p.notes as string | null,
    confirmation_number: p.confirmation_number as string | null,
  }));
  const previousTotal = previousPayments.reduce((sum, p) => sum + p.amount, 0);

  // Credit still waiting from earlier overpayments: everything carried
  // forward minus everything already used, across this VA's sent paystubs.
  const { data: carrySnaps } = await adminClient
    .from("paystub_snapshots")
    .select("status, carryover_out, carryover_in")
    .eq("user_id", user_id);
  const carryoverCredit = Math.max(
    0,
    Math.round(
      ((carrySnaps ?? []) as { status: string | null; carryover_out: number | null; carryover_in: number | null }[])
        .filter((s) => s.status !== "draft")
        .reduce((sum, s) => sum + (Number(s.carryover_out) || 0) - (Number(s.carryover_in) || 0), 0) * 100
    ) / 100
  );
  const creditIn = Math.min(carryoverCredit, Math.max(0, Number(carryover_in) || 0));
  const carryOut = Math.max(0, Math.round((Number(carryover_out) || 0) * 100) / 100);

  // Upper bound only — old unpaid work is meant to keep surfacing until it's
  // paid (see comment below), but nothing dated after the period being run
  // belongs in it. Without this, generating Rhea's August paystub pulled in
  // September items too, since neither Output Based query filtered by date
  // at all.
  const outputItemDateCutoff = `${end_date}T23:59:59.999`;

  // Fetch fixed-rate assignments that are approved or completed (not yet paid)
  const { data: fixedAssignmentsRaw } = await adminClient
    .from("va_task_assignments")
    .select("id, rate, quantity_claimed, status, assigned_at, project_task_assignments(task_library(task_name), project_tags(account, project_name))")
    .eq("va_id", user_id)
    .eq("billing_type", "fixed")
    .in("status", ["approved", "completed"])
    .lte("assigned_at", outputItemDateCutoff);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fixedAssignments = (fixedAssignmentsRaw ?? []).map((a: any) => ({
    id: a.id as number,
    task_name: a.project_task_assignments?.task_library?.task_name ?? "Fixed Task",
    account: a.project_task_assignments?.project_tags?.account ?? "",
    project: a.project_task_assignments?.project_tags?.project_name ?? "",
    rate: Number(a.rate) || 0,
    quantity: Number(a.quantity_claimed) || 1,
    amount: (Number(a.rate) || 0) * (Number(a.quantity_claimed) || 1),
    status: a.status as string,
    date: (a.assigned_at as string | null) ?? null,
    // This flow only ever fetches approved/completed, unconditionally paid —
    // no optional-include step exists here, only for fixed_pay_tasks below.
    included: true,
    source: "va_task_assignment" as const,
  }));

  // Fetch Output Based Tasks (the Team/VA "Output Based Tasks" tab) this VA
  // has not yet been paid for — any status, not just Completed. Completed
  // items are always paid; anything earlier (submitted, reviewing, approved,
  // ...) is included only if the caller explicitly asked for it via
  // includedOutputItemIds, so paying early work never implies it was
  // reviewed and signed off. Separate table from the legacy
  // va_task_assignments fixed-rate flow above — folded into the same
  // "Output Based Assignments" section on the paystub so they show up together.
  // Pay is by FIRST submission — a revision is included in the reel's rate,
  // so a later resubmission or status change must not move the work into a
  // later period (or out of this one). Shared with scheduled draft generation.
  const unpaidOutputTasks = await fetchUnpaidOutputTasks(adminClient, user_id, end_date);

  // Output work already paid, settled inside this period. It is deliberately
  // kept out of the payable items above — paying it twice is the thing that
  // filter exists to prevent — but leaving it off the document entirely meant
  // an output-based VA got a paystub showing no work at all. Rhealin's
  // covered 19 paid tasks worth $135.38 and listed none of them.
  const { data: paidOutputRaw } = await adminClient
    .from("fixed_pay_tasks")
    .select("id, task_name, task_detail, account, category, rate, status, updated_at")
    .eq("claimed_by", user_id)
    .not("paid_at", "is", null)
    .is("deleted_at", null)
    .gte("paid_at", `${start_date}T00:00:00.000`)
    .lte("paid_at", outputItemDateCutoff);

  const paidOutputItems = (paidOutputRaw ?? []).map((t) => ({
    id: t.id as number,
    task_name: (t.task_name as string) ?? "Output Based Task",
    account: (t.account as string) ?? "",
    client_memo: ((t.task_detail as string | null) ?? "").trim() || null,
    rate: Number(t.rate) || 0,
    amount: Number(t.rate) || 0,
    settled_on: (t.updated_at as string)?.slice(0, 10) ?? null,
  }));
  const paidOutputTotal = paidOutputItems.reduce((sum, t) => sum + t.amount, 0);

  const outputTaskLinks = await fetchOutputTaskLinks(adminClient, unpaidOutputTasks.map((t) => t.id));
  const fixedPayTaskItems = unpaidOutputTasks.map((t) => ({
    id: t.id,
    // Opens its latest submission, or the task itself if never submitted.
    link: outputTaskLinks.get(t.id) ?? null,
    task_name: t.task_name ?? "Output Based Task",
    account: t.account ?? "",
    client_memo: (t.task_detail ?? "").trim() || null,
    project: t.category ?? "",
    rate: t.rate,
    quantity: 1,
    amount: t.rate,
    status: t.status,
    // First submission date (org time, YYYY-MM-DD); null if never submitted.
    date: t.first_submitted,
    // Completed work is always paid. Anything earlier only counts toward
    // this paystub if the caller explicitly checked it in.
    included: t.status === "completed" || includedOutputItemIds.has(t.id),
    source: "fixed_pay_task" as const,
  }));

  const includedFixedPayTaskItems = fixedPayTaskItems.filter((t) => t.included);
  const allFixedItems = [...fixedAssignments, ...fixedPayTaskItems];
  const fixedTotal =
    fixedAssignments.reduce((sum, a) => sum + a.amount, 0) +
    includedFixedPayTaskItems.reduce((sum, t) => sum + t.amount, 0);
  const totalGrossPay = grossPay + fixedTotal + customLineItemsTotal;

  // Preview mode — return numbers only (include payment_accounts so UI can show account details)
  if (preview) {
    return Response.json({
      preview: true,
      vaName: vaProfile.full_name,
      vaEmail,
      payPeriod: periodLabel,
      totalHours,
      payRate,
      payRateType: vaProfile.pay_rate_type ?? null,
      currency,
      defaultExchangeRate,
      isFixedPeriod,
      periodWeekdays,
      monthWeekdays,
      attendance,
      suggestedGross,
      taskBreakdown,
      paidOutputItems,
      paidOutputTotal,
      // The client recomputes the suggestion locally as days are excused or
      // docked, so toggling a day doesn't cost a round trip (and doesn't have
      // to discard line items typed since the calculate). Same function, same
      // inputs, so what's previewed is what this route recomputes on send.
      workDays: workDaysFromProfile(vaProfile),
      periodStart: start_date,
      periodEnd: end_date,
      grossPay,
      byDate,
      rateByDate,
      rateSegments: segments,
      fixedAssignments: allFixedItems,
      fixedTotal,
      totalGrossPay,
      paymentAccounts: vaPaymentAccounts,
      previousPayments,
      previousTotal,
      carryoverCredit,
    });
  }

  // Send mode — save payment record FIRST, then send email.
  // Doing it in this order ensures the payment is always tracked,
  // even if the email fails for any reason.

  // Step 1: Record payment to va_payments
  // Use custom_amount if provided (Toni overrode the calculated amount), otherwise use totalGrossPay
  const paymentAmount = custom_amount != null ? Number(custom_amount) : totalGrossPay;

  // A peso payment with no rate can't be counted in dollars — stop before
  // anything is written rather than record pesos Financials would read as $.
  if (currency === "PHP" && (payment_method || feeAmount > 0) && exchangeRate == null) {
    return Response.json(
      { error: "This VA is paid in pesos. Enter the exchange rate (₱ per $1), or set a default Peso Rate on the Financial tab." },
      { status: 400 }
    );
  }

  let paymentRecorded = false;
  let paymentError: string | null = null;
  if (payment_method) {
    const { error: insertError } = await adminClient.from("va_payments").insert({
      va_id: user_id,
      amount: paymentAmount,
      payment_date: payment_date || new Date().toISOString().split("T")[0],
      payment_method,
      confirmation_number: confirmation_number ?? null,
      period_start: start_date,
      period_end: end_date,
      notes: `Paystub for ${periodLabel}`,
      personal_message: personal_message ?? null,
      recorded_by: user.id,
      currency,
      exchange_rate: exchangeRate,
    });
    if (insertError) {
      console.error("va_payments insert error:", insertError.message);
      paymentError = insertError.message;
    } else {
      paymentRecorded = true;
    }
  }

  // Step 1b: Mark included fixed assignments as paid
  if (fixedAssignments.length > 0) {
    const fixedIds = fixedAssignments.map((a) => a.id);
    await adminClient
      .from("va_task_assignments")
      .update({ status: "paid" })
      .in("id", fixedIds);
  }

  // Step 1c: Mark included Output Based Tasks as paid (separate table, own
  // status enum). Only the ones actually included this run — a not-completed
  // item the caller left unchecked must stay exactly as it was, so it's still
  // there to include (or not) on the next paystub.
  if (includedFixedPayTaskItems.length > 0) {
    const fixedPayTaskIds = includedFixedPayTaskItems.map((t) => t.id);
    await adminClient
      .from("fixed_pay_tasks")
      // status is left alone — paying a task (including one included here
      // early, still "submitted"/"reviewing") must not erase its real review
      // status. paid_manually=false: this is payroll, so the badge stays
      // purple even if the task had been marked paid by hand earlier.
      // paid_period_label records which paystub covered it, for "Paid on
      // cutoff period X" wherever this item is looked up later.
      .update({ paid_at: new Date().toISOString(), paid_manually: false, paid_period_label: periodLabel })
      .in("id", fixedPayTaskIds);

    // Mirror to the linked assigned_tasks row(s) — same reasoning as the
    // status mirror elsewhere: GET /api/fixed-pay-tasks and the admin board
    // both read the mirror once a task is claimed, so paid_at set here alone
    // would look unpaid again on the next load.
    await adminClient
      .from("assigned_tasks")
      .update({ paid_at: new Date().toISOString(), paid_manually: false })
      .in("fixed_pay_task_id", fixedPayTaskIds)
      .is("deleted_at", null);
  }

  // Step 2: Send paystub email
  const resendKey = process.env.RESEND_API_KEY;
  let emailSent = false;
  let emailError: string | null = null;
  let paystubResendMessageId: string | null = null;

  if (!resendKey) {
    emailError = "Resend API key not configured";
  } else {
    // Extract payment account details for the selected method
    const paymentAccounts = vaPaymentAccounts;
    const accountDetails = payment_method ? (paymentAccounts[payment_method] ?? null) : null;

    // Remaining accounts for BOTH this payment and anything already sent this
    // period (advances / split payments), so a fully-settled paystub reads $0.
    // A credit used from an earlier overpayment counts as paid too.
    const remainingBalance = totalGrossPay - paymentAmount - previousTotal - creditIn;

    const html = buildPaystubEmail({
      vaName: vaProfile.full_name,
      vaEmail,
      payPeriod: periodLabel,
      byDate,
      totalHours,
      payRate,
      isFixedPeriod: Boolean(isFixedPeriod),
      periodWeekdays,
      monthWeekdays,
      attendance,
      taskBreakdown,
      paidOutputItems,
      paidOutputTotal,
      grossPay,
      rateByDate,
      rateSegments: segments,
      fixedAssignments: allFixedItems,
      fixedTotal,
      totalGrossPay,
      amountPaid: paymentAmount,
      remainingBalance: remainingBalance > 0.005 ? remainingBalance : 0,
      previousPayments,
      previousTotal,
      paymentMethod: payment_method ?? null,
      confirmationNumber: confirmation_number ?? null,
      paymentDate: payment_date ?? null,
      personalMessage: personal_message ?? null,
      accountDetails,
      companyName: company_name || "MinuteFlow",
      customLineItems,
      customLineItemsTotal,
      fee: feeAmount,
      currency,
      carryoverIn: creditIn,
      carryoverOut: carryOut,
    });

    const resendRes = await sendResendEmail({
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Toni Colina <noreply@minuteflow.click>",
        to: [vaEmail],
        subject: `Your MinuteFlow Paystub — ${periodLabel}`,
        html,
        open_tracking: true,
        click_tracking: true,
      }),
    });

    if (resendRes.ok) {
      emailSent = true;
      try {
        const resendData = await resendRes.json() as { id?: string };
        if (resendData.id) {
          paystubResendMessageId = resendData.id;
        }
      } catch { /* non-fatal */ }
    } else {
      const resendErr = await resendRes.text();
      emailError = `Failed to send email: ${resendErr}`;
      console.error("Resend error:", emailError);
    }
  }

  // If nothing worked at all, return an error
  if (!paymentRecorded && !emailSent) {
    return Response.json(
      { error: emailError || paymentError || "Both payment recording and email failed." },
      { status: 500 }
    );
  }

  // Step 3: Save paystub snapshot for history/reprinting
  let snapshotId: string | null = null;
  try {
    const { data: snapData } = await adminClient.from("paystub_snapshots").insert({
      user_id,
      full_name: vaProfile.full_name,
      period_start: start_date,
      period_end: end_date,
      pay_period_label: periodLabel,
      total_hours_ms: totalMs,
      pay_rate: payRate,
      pay_rate_type: vaProfile.pay_rate_type ?? null,
      gross_pay: grossPay,
      amount_paid: paymentAmount,
      payment_method: payment_method ?? null,
      confirmation_number: confirmation_number ?? null,
      payment_date: payment_date ?? null,
      by_date: byDateWithRates,
      email_sent_to: vaEmail,
      company_name: company_name || "MinuteFlow",
      personal_message: personal_message ?? null,
      created_by: user.id,
      resend_message_id: paystubResendMessageId,
      custom_line_items: customLineItems,
      fee: feeAmount,
      currency,
      exchange_rate: exchangeRate,
      carryover_in: creditIn,
      carryover_out: carryOut,
    }).select("id").single();
    snapshotId = snapData?.id ?? null;
  } catch (snapErr) {
    // Non-fatal — log but don't fail the response
    console.error("paystub_snapshots insert error:", snapErr);
  }

  // Step 4: Record processing fee as an expense
  if (feeAmount > 0) {
    try {
      // Expenses are in dollars; a fee typed on a peso paystub is pesos.
      const feeUsd = toUsd(feeAmount, currency, exchangeRate) ?? feeAmount;
      await adminClient.from("financial_expenses").insert({
        description: `Processing Fee - ${vaProfile.full_name}${processingFeePesoNote(feeAmount, currency, exchangeRate)}`,
        amount: Math.round(feeUsd * 100) / 100,
        expense_date: payment_date || new Date().toISOString().split("T")[0],
        category: "Processing Fee",
        account: "Virtual Concierge",
        recorded_by: user.id,
        notes: snapshotId ? `paystub:${snapshotId}` : null,
      });
    } catch (feeErr) {
      // Non-fatal — log but don't fail the response
      console.error("financial_expenses insert error:", feeErr);
    }
  }

  return Response.json({
    success: true,
    sentTo: vaEmail,
    totalHours,
    grossPay,
    payPeriod: periodLabel,
    paymentRecorded,
    paymentError,
    emailSent,
    emailError,
  });
}

/* ── Helpers ─────────────────────────────────────────────── */

function formatDate(iso: string): string {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatHours(ms: number): string {
  const h = ms / 3_600_000;
  return h.toFixed(2) + " hrs";
}

function formatDateLabel(iso: string): string {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/* ── Email HTML Builder ───────────────────────────────────── */

interface PreviousPayment {
  id: string;
  amount: number;
  payment_date: string;
  payment_method: string;
  notes: string | null;
  confirmation_number: string | null;
}

interface FixedAssignment {
  id: number;
  task_name: string;
  /** The task's Client Detail (kept equal to the client memo) — fixed_pay_tasks only. */
  client_memo?: string | null;
  account: string;
  project: string;
  rate: number;
  quantity: number;
  amount: number;
  status: string;
  date: string | null;
  /** Whether this item actually counts toward fixedTotal on this paystub.
   *  Always true for va_task_assignments; for fixed_pay_tasks, true only for
   *  Completed items or ones the caller explicitly included by id. */
  included: boolean;
  /** Which table this came from — only fixed_pay_task rows get an optional
   *  include checkbox and an Approve action on the client. */
  source: "va_task_assignment" | "fixed_pay_task";
}

interface PaystubData {
  vaName: string;
  vaEmail: string;
  payPeriod: string;
  byDate: Record<string, number>;
  totalHours: number;
  payRate: number;
  isFixedPeriod: boolean;
  periodWeekdays?: number;
  monthWeekdays?: number;
  attendance?: AttendancePay | null;
  taskBreakdown?: Array<{ task: string; ms: number; entries: number; firstDate: string }>;
  paidOutputItems?: Array<{ id: number; task_name: string; client_memo: string | null; account: string; rate: number; amount: number; settled_on: string | null }>;
  paidOutputTotal?: number;
  grossPay: number;
  rateByDate: Record<string, number>;
  rateSegments: RateSegment[];
  fixedAssignments: FixedAssignment[];
  fixedTotal: number;
  totalGrossPay: number;
  amountPaid: number;
  remainingBalance: number;
  previousPayments: PreviousPayment[];
  previousTotal: number;
  paymentMethod: string | null;
  confirmationNumber: string | null;
  paymentDate: string | null;
  personalMessage: string | null;
  accountDetails: Record<string, string> | null;
  companyName: string;
  customLineItems: { label: string; rate: number; quantity: number; amount: number }[];
  customLineItemsTotal: number;
  fee: number;
  currency: PayCurrency;
  carryoverIn?: number;
  carryoverOut?: number;
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  gcash: "Gcash",
  bank_deposit: "Bank Deposit",
  paypal: "Paypal",
  remittance: "Remittance",
};

function buildPaystubEmail(data: PaystubData): string {
  const { vaName, payPeriod, byDate, totalHours, payRate, isFixedPeriod, periodWeekdays, monthWeekdays, attendance, taskBreakdown, paidOutputItems, paidOutputTotal, grossPay, rateByDate, rateSegments, fixedAssignments, fixedTotal, totalGrossPay, amountPaid, remainingBalance, previousPayments, previousTotal, paymentMethod, confirmationNumber, paymentDate, personalMessage, accountDetails, companyName, customLineItems, customLineItemsTotal, fee, currency, carryoverIn = 0, carryoverOut = 0 } = data;
  const formatCurrency = (amount: number) => formatPayMoney(amount, currency);

  // A salaried day has no per-day $ amount — hours are shown, the dollar
  // column is not, rather than misrepresenting the salary as an hourly price.
  const rowsHtml = Object.entries(byDate)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([date, ms]) => `
      <tr>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #3d2b1f; font-size: 13px;">${formatDateLabel(date)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${formatHours(ms)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${isFixedPeriod ? "—" : formatCurrency((ms / 3_600_000) * (rateByDate[date] ?? payRate))}</td>
      </tr>`
    )
    .join("");

  const noRowsHtml = `
    <tr>
      <td colspan="3" style="padding: 20px 12px; text-align: center; color: #9e9080; font-size: 13px;">No time logged for this period.</td>
    </tr>`;

  const fixedRowsHtml = fixedAssignments.map((a) => `
    <tr>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #3d2b1f; font-size: 13px;">${a.task_name}${a.account ? ` <span style="color:#9e9080; font-size:11px;">· ${a.account}</span>` : ""}${a.client_memo ? `<div style="color:#6b5e52; font-size:12px; margin-top:2px;">${esc(a.client_memo)}</div>` : ""}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px;">${a.date ? formatDateLabel(a.date.split("T")[0]) : "—"}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${a.quantity > 1 ? `${a.quantity}× ${formatCurrency(a.rate)}` : formatCurrency(a.rate)}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${formatCurrency(a.amount)}</td>
    </tr>`).join("");

  const customLineItemsRowsHtml = customLineItems.map((item) => `
    <tr>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #3d2b1f; font-size: 13px;">${item.label}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${item.quantity > 1 ? `${item.quantity}× ${formatCurrency(item.rate)}` : formatCurrency(item.rate)}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e8e0d4; color: #6b5e52; font-size: 13px; text-align: right;">${formatCurrency(item.amount)}</td>
    </tr>`).join("");

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; background-color: #faf6f0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 16px;">
    <div style="background: #fff; border-radius: 12px; border: 1px solid #e8e0d4; overflow: hidden;">

      <!-- Header -->
      <div style="padding: 28px 32px; border-bottom: 1px solid #e8e0d4;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <div>
            <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.8px; color: #9e9080; margin-bottom: 4px;">${esc(companyName)}</div>
            <div style="font-size: 22px; font-weight: 700; color: #c0704e;">Paystub</div>
          </div>
          <div style="text-align: right;">
            <div style="font-size: 11px; color: #9e9080; margin-bottom: 2px;">Pay Period</div>
            <div style="font-size: 13px; font-weight: 600; color: #3d2b1f;">${payPeriod}</div>
          </div>
        </div>
      </div>

      <!-- VA Info -->
      <div style="padding: 20px 32px; background: #faf6f0; border-bottom: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 4px;">Prepared for</div>
        <div style="font-size: 16px; font-weight: 700; color: #3d2b1f;">${esc(vaName)}</div>
        <div style="font-size: 12px; color: #6b5e52; margin-top: 2px;">${isFixedPeriod ? `Rate: ${formatCurrency(payRate)}/mo (salary)` : rateSegments.length > 1 ? `Rate: ${rateSegments.map((s) => `${formatCurrency(s.rate)}/hr`).join(" → ")}` : `Rate: ${formatCurrency(payRate)}/hr`}</div>
      </div>

      <!-- Hours Breakdown -->
      <div style="padding: 24px 32px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Hours Breakdown</div>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e8e0d4; border-radius: 8px; overflow: hidden;">
          <thead>
            <tr style="background: #faf6f0;">
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Date</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Hours</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || noRowsHtml}
          </tbody>
        </table>
      </div>

      ${(taskBreakdown ?? []).length > 0 ? `
      <!-- Work Covered — what the pay was for, which hours alone don't say -->
      <div style="padding: 24px 32px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Work Covered</div>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e8e0d4; border-radius: 8px; overflow: hidden;">
          <thead>
            <tr style="background: #faf6f0;">
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Task</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Times</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Hours</th>
            </tr>
          </thead>
          <tbody>
            ${(taskBreakdown ?? []).map((t) => `
            <tr>
              <td style="padding: 9px 12px; font-size: 12px; color: #3d2b1f; border-bottom: 1px solid #f0e8dc;">${t.task}</td>
              <td style="padding: 9px 12px; font-size: 12px; color: #6b5e52; text-align: right; border-bottom: 1px solid #f0e8dc;">${t.entries}&times;</td>
              <td style="padding: 9px 12px; font-size: 12px; color: #6b5e52; text-align: right; border-bottom: 1px solid #f0e8dc;">${(t.ms / 3_600_000).toFixed(2)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>` : ""}

      ${(paidOutputItems ?? []).length > 0 ? `
      <!-- Output work already settled in this period. Listed, not added: it is
           already paid, and the total below must not bill it twice. -->
      <div style="padding: 24px 32px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Output Based Work — Already Paid</div>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e8e0d4; border-radius: 8px; overflow: hidden;">
          <thead>
            <tr style="background: #faf6f0;">
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Task</th>
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Settled</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${(paidOutputItems ?? []).map((t) => `
            <tr>
              <td style="padding: 9px 12px; font-size: 12px; color: #3d2b1f; border-bottom: 1px solid #f0e8dc;">${t.task_name}${t.client_memo ? `<div style="color:#6b5e52; font-size:11px; margin-top:2px;">${esc(t.client_memo)}</div>` : ""}</td>
              <td style="padding: 9px 12px; font-size: 12px; color: #6b5e52; border-bottom: 1px solid #f0e8dc;">${t.settled_on ?? "—"}</td>
              <td style="padding: 9px 12px; font-size: 12px; color: #6b5e52; text-align: right; border-bottom: 1px solid #f0e8dc;">${formatCurrency(t.amount)}</td>
            </tr>`).join("")}
            <tr style="background: #faf6f0;">
              <td colspan="2" style="padding: 9px 12px; font-size: 11px; font-weight: 600; color: #6b5e52;">Total Output Work Paid</td>
              <td style="padding: 9px 12px; font-size: 12px; font-weight: 600; color: #3d2b1f; text-align: right;">${formatCurrency(paidOutputTotal ?? 0)}</td>
            </tr>
          </tbody>
        </table>
      </div>` : ""}

      ${fixedAssignments.length > 0 ? `
      <!-- Output Based Assignments -->
      <div style="padding: 24px 32px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Output Based Assignments</div>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e8e0d4; border-radius: 8px; overflow: hidden;">
          <thead>
            <tr style="background: #faf6f0;">
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Task</th>
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Date</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Rate</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${fixedRowsHtml}
          </tbody>
        </table>
      </div>` : ""}

      ${customLineItems.length > 0 ? `
      <!-- Custom Line Items -->
      <div style="padding: 24px 32px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Custom Line Items</div>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e8e0d4; border-radius: 8px; overflow: hidden;">
          <thead>
            <tr style="background: #faf6f0;">
              <th style="padding: 9px 12px; text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Description</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Rate</th>
              <th style="padding: 9px 12px; text-align: right; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; border-bottom: 1px solid #e8e0d4;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${customLineItemsRowsHtml}
          </tbody>
        </table>
      </div>` : ""}

      <!-- Totals -->
      <div style="padding: 20px 32px 28px;">
        <table style="width: 240px; margin-left: auto; border-collapse: collapse;">
          <tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">Total Hours</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">${totalHours.toFixed(2)} hrs</td>
          </tr>
          ${isFixedPeriod
            ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">Monthly Salary</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">${formatCurrency(payRate)}/mo</td>
          </tr>`
            : rateSegments.length > 1
            ? rateSegments.map((s) => `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">${s.hours.toFixed(2)}h @ ${formatCurrency(s.rate)}/hr</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">${formatCurrency(s.amount)}</td>
          </tr>`).join("")
            : `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">Time-based Rate</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">${formatCurrency(payRate)}</td>
          </tr>`}
          <tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">${isFixedPeriod
              ? attendance
                ? `${attendance.baseLabel} · ${attendance.paidDays} of ${attendance.expectedDays} work days${attendance.excusedDays > 0 ? ` (${attendance.excusedDays} excused)` : ""}`
                : `Prorated Pay (${periodWeekdays} of ${monthWeekdays} weekdays)`
              : `Time-based Pay${rateSegments.length > 1 ? ` (${formatRateSegments(rateSegments, currency)})` : ""}`}</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">${formatCurrency(grossPay)}</td>
          </tr>
          ${fixedTotal > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">Output Based Assignments</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">+ ${formatCurrency(fixedTotal)}</td>
          </tr>` : ""}
          ${customLineItemsTotal > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #6b5e52;">Custom Line Items</td>
            <td style="padding: 6px 0; font-size: 12px; color: #3d2b1f; text-align: right; font-weight: 500;">+ ${formatCurrency(customLineItemsTotal)}</td>
          </tr>` : ""}
          <tr>
            <td style="padding: 10px 0 6px; font-size: 14px; font-weight: 600; color: #3d2b1f; border-top: 2px solid #e8e0d4;">Gross Pay</td>
            <td style="padding: 10px 0 6px; font-size: 14px; font-weight: 600; color: #3d2b1f; text-align: right; border-top: 2px solid #e8e0d4;">${formatCurrency(totalGrossPay)}</td>
          </tr>
          ${fee > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080;">Processing Fee</td>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080; text-align: right;">− ${formatCurrency(fee)}</td>
          </tr>` : ""}
          ${previousTotal > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080;">Previous Payments</td>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080; text-align: right;">− ${formatCurrency(previousTotal)}</td>
          </tr>` : ""}
          ${carryoverIn > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080;">Credit from Previous Overpayment</td>
            <td style="padding: 6px 0; font-size: 12px; color: #9e9080; text-align: right;">− ${formatCurrency(carryoverIn)}</td>
          </tr>` : ""}
          <tr>
            <td style="padding: 10px 0 6px; font-size: 15px; font-weight: 700; color: #3d2b1f; border-top: 2px solid #e8e0d4;">Amount Paid</td>
            <td style="padding: 10px 0 6px; font-size: 15px; font-weight: 700; color: #c0704e; text-align: right; border-top: 2px solid #e8e0d4;">${formatCurrency(amountPaid)}</td>
          </tr>
          ${remainingBalance > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #6b5e52;">Remaining Balance</td>
            <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #6b5e52; text-align: right;">${formatCurrency(remainingBalance)}</td>
          </tr>` : ""}
          ${carryoverOut > 0 ? `<tr>
            <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #6b5e52;">Overpaid · Carried to Next Paystub</td>
            <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #6b5e52; text-align: right;">${formatCurrency(carryoverOut)}</td>
          </tr>` : ""}
        </table>
      </div>

      ${previousPayments.length > 0 ? `
      <!-- Previous Payments -->
      <div style="padding: 20px 32px; border-top: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Previous Payments This Period</div>
        <table style="width: 100%; border-collapse: collapse;">
          ${previousPayments.map((p) => `<tr>
            <td style="padding: 5px 0; font-size: 12px; color: #6b5e52;">${formatDate(p.payment_date)} · ${PAYMENT_METHOD_LABELS[p.payment_method] ?? p.payment_method}</td>
            <td style="padding: 5px 0; font-size: 12px; color: #3d2b1f; font-weight: 500; text-align: right;">${formatCurrency(p.amount)}</td>
          </tr>`).join("")}
        </table>
      </div>` : ""}

      ${personalMessage ? `
      <!-- Personal Message -->
      <div style="padding: 20px 32px; border-top: 1px solid #e8e0d4; background: #fdf9f5;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 8px;">Message</div>
        <p style="font-size: 13px; color: #3d2b1f; line-height: 1.6; margin: 0; font-style: italic;">"${esc(personalMessage)}"</p>
      </div>` : ""}

      ${paymentMethod ? `
      <!-- Payment Details -->
      <div style="padding: 20px 32px; border-top: 1px solid #e8e0d4;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9e9080; margin-bottom: 12px;">Payment Details</div>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 5px 0; font-size: 12px; color: #6b5e52; width: 140px;">Payment Method</td>
            <td style="padding: 5px 0; font-size: 12px; color: #3d2b1f; font-weight: 500;">${PAYMENT_METHOD_LABELS[paymentMethod] ?? paymentMethod}</td>
          </tr>
          ${paymentDate ? `<tr>
            <td style="padding: 5px 0; font-size: 12px; color: #6b5e52;">Payment Date</td>
            <td style="padding: 5px 0; font-size: 12px; color: #3d2b1f; font-weight: 500;">${formatDate(paymentDate)}</td>
          </tr>` : ""}
          ${confirmationNumber ? `<tr>
            <td style="padding: 5px 0; font-size: 12px; color: #6b5e52;">Confirmation #</td>
            <td style="padding: 5px 0; font-size: 12px; color: #3d2b1f; font-weight: 500;">${esc(confirmationNumber)}</td>
          </tr>` : ""}
          ${accountDetails ? Object.entries(accountDetails).filter(([,v]) => v).map(([k, v]) => `<tr>
            <td style="padding: 5px 0; font-size: 12px; color: #6b5e52; text-transform: capitalize;">${k.replace(/_/g, " ")}</td>
            <td style="padding: 5px 0; font-size: 12px; color: #3d2b1f; font-weight: 500;">${v}</td>
          </tr>`).join("") : ""}
        </table>
      </div>` : ""}

      <!-- Footer -->
      <div style="padding: 16px 32px; background: #faf6f0; border-top: 1px solid #e8e0d4; text-align: center;">
        <div style="font-size: 11px; color: #9e9080;">${esc(companyName)} · Powered by MinuteFlow · noreply@minuteflow.click</div>
      </div>

    </div>
  </div>
</body>
</html>`;
}
