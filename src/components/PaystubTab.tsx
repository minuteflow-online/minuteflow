"use client";

import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import type { Profile } from "@/types/database";
import { createClient } from "@/lib/supabase/client";
import { formatPayMoney, formatPayRate, formatPayTotals, payCurrencySymbol, parsePhpPerUsd, processingFeePesoNote, toUsd, normalizeByDateValue, type ByDateValue, type RateSegment } from "@/lib/payroll";
import { statusBadgeClasses, statusLabel } from "@/lib/taskSchedule";
import { computeAttendancePay, type DayDecision } from "@/lib/salaryProration";
import { formatDuration } from "@/lib/utils";

interface Props {
  profiles: Profile[];
  orgTimezone: string;
  orgName?: string;
}

type PeriodPreset = "this_week" | "last_week" | "this_first_half" | "this_second_half" | "last_first_half" | "last_second_half" | "this_month" | "last_month" | "custom";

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
  /** Client Detail (kept equal to the client memo) — Output Based Tasks only. */
  client_memo?: string | null;
  account: string;
  project: string;
  rate: number;
  quantity: number;
  amount: number;
  status: string;
  date: string | null;
  /** Whether this item actually counts toward fixedTotal on this paystub —
   *  always true for va_task_assignments; for fixed_pay_tasks, only
   *  Completed items or ones explicitly checked in below. */
  included: boolean;
  /** Only fixed_pay_task rows get the include-checkbox / Approve controls. */
  source: "va_task_assignment" | "fixed_pay_task";
  /** Its latest submission, or the task itself if never submitted. */
  link?: string | null;
}

interface PreviewData {
  vaName: string;
  vaEmail: string;
  payPeriod: string;
  totalHours: number;
  payRate: number;
  payRateType?: string | null;
  isFixedPeriod?: boolean;
  periodWeekdays?: number;
  monthWeekdays?: number;
  /** Weekday indices the VA is expected to work — drives the salary suggestion. */
  workDays?: number[];
  periodStart?: string;
  periodEnd?: string;
  grossPay: number;
  /** What the period calculates to, before any typed-in override. */
  suggestedGross?: number;
  /** What was worked on in the period: task, how many times, how long. */
  taskBreakdown?: Array<{ task: string; ms: number; entries: number; firstDate: string }>;
  /** Output work already settled inside the period — shown, never re-paid. */
  paidOutputItems?: Array<{ id: number; task_name: string; client_memo?: string | null; account: string; rate: number; amount: number; settled_on: string | null }>;
  paidOutputTotal?: number;
  byDate: Record<string, number>;
  rateByDate?: Record<string, number>;
  rateSegments?: RateSegment[];
  fixedAssignments: FixedAssignment[];
  fixedTotal: number;
  totalGrossPay: number;
  paymentAccounts?: Record<string, Record<string, string>>;
  previousPayments: PreviousPayment[];
  previousTotal: number;
  /** Credit left over from earlier overpayments carried to this VA's next paystub. */
  carryoverCredit?: number;
  /** The VA's pay currency (profiles.pay_currency) — symbol only. */
  currency?: string | null;
  /** Org default pesos per $1 (organization_settings.php_per_usd), pre-fills the rate box. */
  defaultExchangeRate?: number | null;
}

interface PaystubSnapshot {
  id: string;
  user_id: string;
  full_name: string;
  period_start: string;
  period_end: string;
  pay_period_label: string;
  sent_at: string;
  total_hours_ms: number;
  pay_rate: number;
  gross_pay: number;
  amount_paid: number;
  /** Everything paid for this period, advances included — see /api/paystub/history. */
  total_paid?: number | null;
  /** Advances / earlier split payments for the period, apart from this paystub's own — see /api/paystub/history. */
  earlier_payments?: Array<{ amount: number; payment_date: string | null; payment_method: string | null; confirmation_number: string | null }>;
  /** Output Based Tasks this paystub settled — see /api/paystub/history. */
  output_items?: Array<{ id: number; task_name: string; account: string; amount: number; submitted_label: string | null; client_memo: string | null }>;
  output_total?: number;
  /** Credit from an earlier overpayment used on this paystub. */
  carryover_in?: number | null;
  /** Overpayment on this paystub carried to the VA's next one. */
  carryover_out?: number | null;
  payment_method: string | null;
  confirmation_number: string | null;
  payment_date: string | null;
  pay_rate_type?: string | null;
  by_date: Record<string, ByDateValue>;
  email_sent_to: string;
  company_name: string;
  personal_message: string | null;
  paystub_link: string | null;
  fee?: number | null;
  currency?: string | null;
  /** Pesos per $1 this stub was paid at (PHP stubs only). */
  exchange_rate?: number | null;
}

/** One Output Based Task row: checkbox (locked on for Completed items),
 *  status badge, an Approve action for anything not yet Completed, and a
 *  Paid action for work already paid some other way (with a note that is
 *  saved to the task's Notes). */
function OutputTaskRow({
  item,
  checked,
  onToggle,
  onApprove,
  approving,
  onMarkPaid,
  markingPaid,
  currency,
}: {
  item: FixedAssignment;
  checked: boolean;
  onToggle: () => void;
  onApprove: () => void;
  approving: boolean;
  onMarkPaid: (note: string) => void;
  markingPaid: boolean;
  currency?: string | null;
}) {
  const isCompleted = item.status === "completed";
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  return (
    <>
    <tr className={noteOpen ? "" : "border-b border-linen/50"}>
      <td className="py-1.5">
        <input
          type="checkbox"
          checked={checked}
          disabled={isCompleted}
          onChange={onToggle}
          title={isCompleted ? "Completed items are always paid" : "Include in this paystub"}
        />
      </td>
      {/* wrap-anywhere: titles like Reel_TheyFeltGuilty_5ThingsSmartStudents…
          have no spaces to wrap at, so they stretched this column and pushed
          Status, First Submitted and Amount off the card. */}
      <td className="py-1.5 text-bark/70 wrap-anywhere">
        {item.link ? (
          // New tab, so opening a task doesn't throw away the paystub being built.
          <a
            href={item.link}
            target="_blank"
            rel="noopener noreferrer"
            title={item.date ? "Open its submission" : "Not submitted yet — open the task"}
            className="hover:text-terracotta hover:underline"
          >
            {item.task_name}
          </a>
        ) : (
          item.task_name
        )}
        {item.account && <span className="text-bark/40 ml-1">· {item.account}</span>}
        {item.client_memo && <div className="text-[11px] text-bark/60 whitespace-pre-line">{item.client_memo}</div>}
      </td>
      <td className="py-1.5">
        <span className={`text-[10px] font-semibold px-2 py-[2px] rounded-full border ${statusBadgeClasses(item.status)}`}>
          {statusLabel(item.status)}
        </span>
      </td>
      <td className="py-1.5 text-bark/70">
        {item.date ? formatDateLabel(item.date.split("T")[0]) : <span className="text-bark/30">Not submitted</span>}
      </td>
      <td className="py-1.5 text-right text-bark/70">{formatCurrency(item.amount, currency)}</td>
      <td className="py-1.5 text-right">
        <div className="flex flex-col items-end gap-0.5">
          {!isCompleted && (
            <button
              type="button"
              onClick={onApprove}
              disabled={approving}
              className="text-[10px] font-semibold text-sage hover:underline disabled:opacity-50"
            >
              {approving ? "Approving…" : "Approve"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setNoteOpen((v) => !v)}
            disabled={markingPaid}
            title="Already paid — take it off this paystub"
            className="text-[10px] font-semibold text-plum hover:underline disabled:opacity-50"
          >
            Paid
          </button>
        </div>
      </td>
    </tr>
    {noteOpen && (
      <tr className="border-b border-linen/50">
        <td></td>
        <td colSpan={5} className="pb-2">
          <div className="rounded-lg border border-sand bg-cream p-2 space-y-1.5">
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              autoFocus
              placeholder="Note (e.g. already paid as Prepared_Vs_Unprepared on the Sep paystub)"
              className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white resize-none"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-stone">Saved to the task&apos;s Notes. The task is marked paid and drops off this paystub.</span>
              <div className="flex gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => { setNoteOpen(false); setNote(""); }}
                  className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => onMarkPaid(note)}
                  disabled={markingPaid}
                  className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                >
                  {markingPaid ? "Saving…" : "Mark Paid"}
                </button>
              </div>
            </div>
          </div>
        </td>
      </tr>
    )}
    </>
  );
}

/* ── Date helpers ─────────────────────────────────────────── */

function toLocalDate(d: Date, tz: string): Date {
  // Get the date in the target timezone as a "local" date
  const str = d.toLocaleDateString("en-CA", { timeZone: tz }); // "YYYY-MM-DD"
  return new Date(str + "T00:00:00");
}

function dateToIso(d: Date): string {
  // Returns "YYYY-MM-DD" from a local Date
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function getPeriodRange(preset: PeriodPreset, tz: string): { start: string; end: string; label: string } {
  const now = new Date();
  const local = toLocalDate(now, tz);
  const dow = local.getDay(); // 0=Sun, 1=Mon, ...

  function addDays(d: Date, n: number): Date {
    const r = new Date(d);
    r.setDate(r.getDate() + n);
    return r;
  }

  function fmt(iso: string): string {
    return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
      month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
    });
  }

  if (preset === "this_week") {
    // Mon–Sun week
    const mon = addDays(local, -(dow === 0 ? 6 : dow - 1));
    const sun = addDays(mon, 6);
    const start = dateToIso(mon);
    const end = dateToIso(sun);
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "last_week") {
    const mon = addDays(local, -(dow === 0 ? 6 : dow - 1) - 7);
    const sun = addDays(mon, 6);
    const start = dateToIso(mon);
    const end = dateToIso(sun);
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "this_first_half") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo, 1));
    const end = dateToIso(new Date(yr, mo, 15));
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "this_second_half") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo, 16));
    const end = dateToIso(new Date(yr, mo + 1, 0)); // last day of month
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "last_first_half") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo - 1, 1));
    const end = dateToIso(new Date(yr, mo - 1, 15));
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "last_second_half") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo - 1, 16));
    const end = dateToIso(new Date(yr, mo, 0)); // last day of prev month
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "this_month") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo, 1));
    const end = dateToIso(new Date(yr, mo + 1, 0));
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  if (preset === "last_month") {
    const yr = local.getFullYear();
    const mo = local.getMonth();
    const start = dateToIso(new Date(yr, mo - 1, 1));
    const end = dateToIso(new Date(yr, mo, 0));
    return { start, end, label: `${fmt(start)} – ${fmt(end)}` };
  }

  // custom — caller provides dates directly
  return { start: "", end: "", label: "Custom" };
}

function formatHours(ms: number): string {
  return (ms / 3_600_000).toFixed(2) + " hrs";
}

function formatCurrency(amount: number, currency?: string | null): string {
  return formatPayMoney(amount, currency);
}

function formatDateLabel(iso: string): string {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
  });
}

/* ── Component ───────────────────────────────────────────── */

function fmtStubTime(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const p = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m > 0 ? `${h12}:${String(m).padStart(2, "0")}${p}` : `${h12}${p}`;
}

export default function PaystubTab({ profiles, orgTimezone, orgName }: Props) {
  const [selectedUserId, setSelectedUserId] = useState<string>("");
  // Approved time off / short days overlapping the pay period, shown on the stub.
  const [periodTimeOff, setPeriodTimeOff] = useState<Array<{ start_date: string; end_date: string; start_time: string | null; end_time: string | null }>>([]);
  const [preset, setPreset] = useState<PeriodPreset>("last_second_half");
  const [customStart, setCustomStart] = useState<string>("");
  const [customEnd, setCustomEnd] = useState<string>("");
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const previewMoney = (n: number) => formatCurrency(n, preview?.currency);
  // Per-day payroll decisions for a salaried VA: excused (no effect either
  // way) or unpaid (docked). Cleared whenever the VA or period changes.
  const [dayDecisions, setDayDecisions] = useState<Record<string, DayDecision>>({});
  // Typed-in Gross Pay. Empty means "use the calculated figure".
  const [grossOverride, setGrossOverride] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paymentWarning, setPaymentWarning] = useState<string | null>(null);

  // Output Based Tasks not yet Completed that the caller chose to pay anyway
  // this run, without changing their status. Completed items need no entry
  // here — they're always included.
  const [includedOutputItemIds, setIncludedOutputItemIds] = useState<Set<number>>(new Set());
  const [showCarriedOverOutput, setShowCarriedOverOutput] = useState(false);
  const [approvingId, setApprovingId] = useState<number | null>(null);
  const [markingPaidId, setMarkingPaidId] = useState<number | null>(null);

  // Company name (editable, shown on paystub email)
  const [companyName, setCompanyName] = useState<string>(orgName || "MinuteFlow");

  // Miscellaneous amount (added on top of Amount to Pay)
  const [miscAmount, setMiscAmount] = useState<string>("");
  // Amount already sent this period (advance / split payment) — recorded as a
  // prior payment (on its own date) so the paystub shows it as already paid and
  // it lands in the right period in Financials.
  const [advanceAmount, setAdvanceAmount] = useState<string>("");
  // Carried overpayments. creditAvailable is the VA's whole waiting credit;
  // creditOffered is how much of it fits this paystub; creditApplied is that
  // or 0 (the Apply box, creditOn).
  const [creditAvailable, setCreditAvailable] = useState(0);
  const [creditOn, setCreditOn] = useState(true);
  const [creditOffered, setCreditOffered] = useState(0);
  const [creditApplied, setCreditApplied] = useState(0);
  const [carryOverOn, setCarryOverOn] = useState(false);
  const [carryOverAmount, setCarryOverAmount] = useState<string>("");
  const [advanceDate, setAdvanceDate] = useState<string>("");
  const [advanceConfirmation, setAdvanceConfirmation] = useState<string>("");

  // Custom line items (label + rate × quantity) — added on top of Amount to Pay
  const [customLineItems, setCustomLineItems] = useState<{ label: string; rate: string; quantity: string }[]>([]);

  // Processing fee — recorded as an expense, not part of VA pay
  const [fee, setFee] = useState<string>("");

  // Payment fields
  const todayIso = new Date().toLocaleDateString("en-CA");
  const [customAmount, setCustomAmount] = useState<string>("");
  const [paymentMethod, setPaymentMethod] = useState<string>("gcash");
  // Pesos per $1 for a PHP-paid VA — saved on the payment so Financials can
  // report it in dollars. Pre-filled from the org default on each calculate.
  const [exchangeRate, setExchangeRate] = useState<string>("");
  const [personalMessage, setPersonalMessage] = useState<string>("");
  const [confirmationNumber, setConfirmationNumber] = useState<string>("");
  const [paymentDate, setPaymentDate] = useState<string>(todayIso);
  // Which VA the Personal Message / Confirmation # currently in the boxes
  // belong to — cleared only when that actually changes, so recalculating
  // for the SAME VA (e.g. after adding a line item) never wipes a message
  // she's mid-typing, but pulling up a different VA never carries over the
  // last person's thank-you note or payment confirmation code either.
  const lastMessageOwnerRef = useRef<string | null>(null);

  // Paystub history
  const [history, setHistory] = useState<PaystubSnapshot[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingSnapId, setEditingSnapId] = useState<string | null>(null);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [resendSuccessId, setResendSuccessId] = useState<string | null>(null);

  // Pending auto-generated paystub drafts (awaiting review), across all VAs
  const [drafts, setDrafts] = useState<Array<{ id: string; user_id: string; full_name: string; period_start: string; period_end: string; pay_period_label: string | null; total_hours_ms: number; gross_pay: number; currency?: string | null; included_output_item_ids?: number[] | null }>>([]);
  const [draftsLoading, setDraftsLoading] = useState(true);
  const loadDrafts = useCallback(async () => {
    setDraftsLoading(true);
    const supabase = createClient();
    const { data } = await supabase
      .from("paystub_snapshots")
      .select("id, user_id, full_name, period_start, period_end, pay_period_label, total_hours_ms, gross_pay, currency, included_output_item_ids")
      .eq("status", "draft")
      .order("created_at", { ascending: false });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = (data ?? []) as any[];
    setDrafts(rows);          // show stored numbers immediately
    setDraftsLoading(false);
    // Then recompute each from the CURRENT time logs, so edits (e.g. fixing a
    // missed clock-out) reflect here too — and sync the stored snapshot.
    const refreshed = await Promise.all(rows.map(async (d) => {
      try {
        const res = await fetch("/api/paystub/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user_id: d.user_id,
            start_date: d.period_start,
            end_date: d.period_end,
            preview: true,
            // The draft's picked output tasks, so the refreshed total keeps them
            // instead of falling back to Completed-only.
            included_output_item_ids: d.included_output_item_ids ?? [],
          }),
        });
        if (!res.ok) return d;
        const p = await res.json();
        // A draft saved before picks were stored (null) defaults to every
        // unpaid output task, same as the scheduled run — Toni unticks what
        // shouldn't be paid. The preview above ran with none picked, so it
        // only counted Completed ones; add the rest.
        const needsDefaultPicks = d.included_output_item_ids == null;
        const outputItems = ((p.fixedAssignments ?? []) as FixedAssignment[]).filter((a) => a.source === "fixed_pay_task");
        const picks = needsDefaultPicks ? outputItems.map((a) => a.id) : d.included_output_item_ids ?? [];
        const defaultExtra = needsDefaultPicks
          ? outputItems.filter((a) => a.status !== "completed").reduce((sum, a) => sum + a.amount, 0)
          : 0;
        const freshGross = (Number(p.totalGrossPay ?? p.grossPay) || 0) + defaultExtra;
        const freshMs = Math.round((Number(p.totalHours) || 0) * 3_600_000);
        // A draft follows the VA's current currency setting until it's sent.
        const freshCurrency = p.currency ?? d.currency ?? "USD";
        if (needsDefaultPicks || Math.abs(freshGross - Number(d.gross_pay)) > 0.005 || Math.abs(freshMs - Number(d.total_hours_ms)) > 1000 || freshCurrency !== (d.currency ?? "USD")) {
          const byDateWithRates: Record<string, { ms: number; rate: number }> = {};
          for (const [dt, ms] of Object.entries(p.byDate ?? {})) {
            byDateWithRates[dt] = { ms: Number(ms), rate: p.isFixedPeriod ? 0 : Number((p.rateByDate ?? {})[dt] ?? p.payRate) };
          }
          await supabase.from("paystub_snapshots").update({
            gross_pay: freshGross, total_hours_ms: freshMs, by_date: byDateWithRates, pay_rate_type: p.payRateType ?? null, currency: freshCurrency,
            included_output_item_ids: picks,
          }).eq("id", d.id);
          return { ...d, gross_pay: freshGross, total_hours_ms: freshMs, currency: freshCurrency, included_output_item_ids: picks };
        }
      } catch { /* keep stored on any error */ }
      return d;
    }));
    setDrafts(refreshed);
  }, []);
  useEffect(() => { loadDrafts(); }, [loadDrafts]);
  // Set when "Edit" on a draft pre-fills the generator, to auto-run Calculate.
  const [pendingCalc, setPendingCalc] = useState(false);
  // The draft's saved output-task picks, re-ticked once that auto-Calculate lands.
  const pendingRestoreIdsRef = useRef<number[] | null>(null);
  const [dismissingDraftId, setDismissingDraftId] = useState<string | null>(null);

  // Dismiss a draft that shouldn't be paid (test accounts, admins with no
  // pay rate) — only ever deletes a still-"draft" row, so a paystub that's
  // already been sent is never touched by this.
  const dismissDraft = useCallback(async (draft: { id: string; full_name: string }) => {
    if (!confirm(`Delete this draft for ${draft.full_name}? This just removes it from the list — it can regenerate on the next auto-run if there's still time logged for them.`)) return;
    setDismissingDraftId(draft.id);
    try {
      const supabase = createClient();
      await supabase.from("paystub_snapshots").delete().eq("id", draft.id).eq("status", "draft");
      setDrafts((prev) => prev.filter((d) => d.id !== draft.id));
    } finally {
      setDismissingDraftId(null);
    }
  }, []);

  // Editable payment fields (post-send, in expanded history row)
  const [editInputs, setEditInputs] = useState<Record<string, {
    amount_paid: string;
    additional_amount: string;
    payment_method: string;
    confirmation_number: string;
    payment_date: string;
    personal_message: string;
    fee: string;
  }>>({});
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [savedEditId, setSavedEditId] = useState<string | null>(null);

  // Only show active profiles with a pay rate
  const eligibleProfiles = profiles.filter((p) => p.is_active);

  const selectedProfile = eligibleProfiles.find((p) => p.id === selectedUserId) ?? null;

  function getRange(): { start: string; end: string; label: string } | null {
    if (preset === "custom") {
      if (!customStart || !customEnd) return null;
      const fmt = (iso: string) =>
        new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
          month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
        });
      return { start: customStart, end: customEnd, label: `${fmt(customStart)} – ${fmt(customEnd)}` };
    }
    return getPeriodRange(preset, orgTimezone);
  }

  const handleCalculate = useCallback(async (opts?: { resetOutputSelections?: boolean; restoreOutputIds?: number[] }) => {
    setError(null);
    setPreview(null);
    setDayDecisions({}); setGrossOverride("");
    setSent(false);
    setDraftSaved(false);
    // Default true: a fresh calculate is normally a new VA or period, so any
    // checked-but-not-Completed items from before no longer apply. The one
    // exception is the post-Approve refresh, which explicitly opts out —
    // approving one item must never silently uncheck a sibling.
    if (opts?.resetOutputSelections !== false) {
      setIncludedOutputItemIds(new Set());
      setShowCarriedOverOutput(false);
    }

    if (!selectedUserId) { setError("Please select a VA."); return; }
    const range = getRange();
    if (!range || !range.start || !range.end) { setError("Please select a valid pay period."); return; }

    // A different VA than whoever the boxes were last filled in for — clear
    // both before this pull, so the previous person's note/confirmation code
    // never lands on the wrong paystub. Same VA (recalculating after a line
    // item edit, etc.) leaves them alone.
    if (lastMessageOwnerRef.current !== selectedUserId) {
      setPersonalMessage("");
      setConfirmationNumber("");
    }
    lastMessageOwnerRef.current = selectedUserId;

    setCustomLineItems([]);
    setFee("");
    setAdvanceAmount("");
    setAdvanceDate("");
    setAdvanceConfirmation("");
    setCarryOverOn(false);
    setCarryOverAmount("");
    setLoading(true);
    try {
      const res = await fetch("/api/paystub/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: selectedUserId,
          start_date: range.start,
          end_date: range.end,
          pay_period_label: range.label,
          preview: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to calculate.");
      setPreview(data);
      setExchangeRate(data.defaultExchangeRate != null ? String(data.defaultExchangeRate) : "");
      // Default amount = total gross pay (hourly + fixed)
      let net = data.totalGrossPay || data.grossPay;
      // Reopening a saved draft: re-tick the output tasks it was saved with,
      // so its total (and the Amount to Pay) is what was picked, not just the
      // Completed ones the server counts on its own.
      if (opts?.restoreOutputIds && opts.restoreOutputIds.length > 0) {
        const restore = new Set(opts.restoreOutputIds);
        const items = ((data.fixedAssignments ?? []) as FixedAssignment[]).filter(
          (a) => a.source === "fixed_pay_task" && restore.has(a.id)
        );
        setIncludedOutputItemIds(new Set(items.map((a) => a.id)));
        net += items.filter((a) => a.status !== "completed").reduce((sum, a) => sum + a.amount, 0);
        if (items.some((a) => a.date && a.date.slice(0, 10) < range.start)) setShowCarriedOverOutput(true);
      }
      // Credit from an earlier overpayment comes off what's paid now.
      const credit = Math.min(Number(data.carryoverCredit) || 0, Math.max(0, net));
      setCreditAvailable(Number(data.carryoverCredit) || 0);
      setCreditOn(true);
      setCreditOffered(credit);
      setCreditApplied(credit);
      net -= credit;
      setCustomAmount(net.toFixed(2));
      // Personalized default — only fills an empty box, never overwrites
      // something already typed (e.g. re-calculating after editing line items).
      setPersonalMessage((prev) => {
        if (prev.trim()) return prev;
        const firstName = String(data.vaName || "").trim().split(/\s+/)[0] || data.vaName;
        return `${firstName}, thank you for all you do.`;
      });

      // Approved time off / short days overlapping this pay period.
      try {
        const toRes = await fetch("/api/va-requests", { cache: "no-store" });
        const toJson = await toRes.json();
        const off = (toJson.requests ?? [])
          .filter((r: { user_id: string; type: string; status: string; start_date: string | null; end_date: string | null }) =>
            r.user_id === selectedUserId && r.type === "time_off" && r.status === "approved" && r.start_date &&
            !((r.end_date || r.start_date) < range.start || r.start_date > range.end))
          .map((r: { start_date: string; end_date: string | null; start_time: string | null; end_time: string | null }) => ({
            start_date: r.start_date, end_date: r.end_date || r.start_date, start_time: r.start_time ?? null, end_time: r.end_time ?? null,
          }));
        setPeriodTimeOff(off);
      } catch {
        setPeriodTimeOff([]);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }, [selectedUserId, preset, customStart, customEnd, orgTimezone]);

  // Persist a manually-calculated preview as a draft, so it survives a
  // navigate-away instead of only living in this component's state — same
  // shape the 1st/16th auto-generation writes (src/lib/paystubGeneration.ts),
  // so it shows up in Paystub Drafts below and reopens via Edit & Send.
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  const handleSaveDraft = useCallback(async () => {
    if (!preview) return;
    const range = getRange();
    if (!range) return;
    setSavingDraft(true);
    setError(null);
    try {
      const supabase = createClient();
      const byDateWithRates: Record<string, { ms: number; rate: number }> = {};
      for (const [date, ms] of Object.entries(preview.byDate)) {
        byDateWithRates[date] = { ms: Number(ms), rate: preview.isFixedPeriod ? 0 : Number(preview.rateByDate?.[date] ?? preview.payRate) };
      }
      const payload = {
        user_id: selectedUserId,
        full_name: preview.vaName,
        period_start: range.start,
        period_end: range.end,
        pay_period_label: range.label,
        total_hours_ms: Math.round(preview.totalHours * 3_600_000),
        pay_rate: preview.payRate,
        pay_rate_type: preview.payRateType ?? null,
        gross_pay:
          (preview.totalGrossPay ?? preview.grossPay) +
          (preview.fixedAssignments ?? [])
            .filter((a) => a.source === "fixed_pay_task" && a.status !== "completed" && includedOutputItemIds.has(a.id))
            .reduce((sum, a) => sum + a.amount, 0),
        by_date: byDateWithRates,
        company_name: companyName.trim() || "MinuteFlow",
        currency: preview.currency ?? "USD",
        // What's ticked to pay — the drafts list and Edit & Send read it back.
        included_output_item_ids: (preview.fixedAssignments ?? [])
          .filter((a) => a.source === "fixed_pay_task" && (a.status === "completed" || includedOutputItemIds.has(a.id)))
          .map((a) => a.id),
      };
      // Re-saving for the same VA + period refreshes the existing draft
      // instead of piling up a duplicate row in the list.
      const { data: existing } = await supabase
        .from("paystub_snapshots")
        .select("id")
        .eq("user_id", selectedUserId)
        .eq("period_start", range.start)
        .eq("period_end", range.end)
        .eq("status", "draft")
        .maybeSingle();
      // Surface a failed write instead of showing "saved" over the old row.
      const { error: saveError } = existing
        ? await supabase.from("paystub_snapshots").update(payload).eq("id", existing.id)
        : await supabase.from("paystub_snapshots").insert({ ...payload, amount_paid: 0, status: "draft" });
      if (saveError) throw new Error(saveError.message);
      setDraftSaved(true);
      loadDrafts();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn't save draft.");
    } finally {
      setSavingDraft(false);
    }
  }, [preview, selectedUserId, preset, customStart, customEnd, orgTimezone, companyName, loadDrafts, includedOutputItemIds]);

  // "Edit" on a draft → pre-fill the generator with that VA + period, then
  // auto-calculate so the full form (line items, fee, custom amount) is ready.
  const editInGenerator = (d: { user_id: string; period_start: string; period_end: string; included_output_item_ids?: number[] | null }) => {
    pendingRestoreIdsRef.current = d.included_output_item_ids ?? null;
    setSelectedUserId(d.user_id);
    setPreset("custom");
    setCustomStart(d.period_start);
    setCustomEnd(d.period_end);
    setPendingCalc(true);
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  };
  useEffect(() => {
    if (pendingCalc && selectedUserId && customStart && customEnd) {
      setPendingCalc(false);
      handleCalculate(pendingRestoreIdsRef.current ? { restoreOutputIds: pendingRestoreIdsRef.current } : undefined);
      pendingRestoreIdsRef.current = null;
    }
  }, [pendingCalc, selectedUserId, customStart, customEnd, handleCalculate]);

  const lineItemAmount = (item: { rate: string; quantity: string }) =>
    (parseFloat(item.rate) || 0) * (parseFloat(item.quantity) || 0);

  const lineItemsTotal = customLineItems.reduce((sum, item) => sum + lineItemAmount(item), 0);

  function addLineItem() {
    setCustomLineItems((prev) => [...prev, { label: "", rate: "", quantity: "1" }]);
  }

  function updateLineItem(index: number, field: "label" | "rate" | "quantity", value: string) {
    setCustomLineItems((prev) => prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)));
  }

  function removeLineItem(index: number) {
    setCustomLineItems((prev) => prev.filter((_, i) => i !== index));
  }

  const handleSend = useCallback(async () => {
    if (!preview) return;
    setError(null);
    setPaymentWarning(null);
    setSending(true);

    const range = getRange();
    if (!range) return;

    const isPeso = preview.currency === "PHP";
    const rate = isPeso ? parsePhpPerUsd(exchangeRate) : null;
    if (isPeso && rate == null) {
      setError("This VA is paid in pesos — enter the exchange rate (₱ per $1) under Payment Details.");
      setSending(false);
      return;
    }

    try {
      // Log an advance / previously-sent amount as a prior payment first, so the
      // paystub shows it as already paid and the remaining settles correctly.
      const advance = parseFloat(advanceAmount) || 0;
      if (advance > 0) {
        const sb = createClient();
        await sb.from("va_payments").insert({
          va_id: selectedUserId,
          amount: advance,
          payment_date: advanceDate || paymentDate,
          payment_method: paymentMethod,
          confirmation_number: advanceConfirmation.trim() || null,
          period_start: range.start,
          period_end: range.end,
          notes: "Advance / previously sent",
          currency: preview.currency ?? "USD",
          exchange_rate: rate,
        });
      }

      const res = await fetch("/api/paystub/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: selectedUserId,
          start_date: range.start,
          end_date: range.end,
          pay_period_label: range.label,
          preview: false,
          payment_method: paymentMethod,
          confirmation_number: confirmationNumber || null,
          payment_date: paymentDate,
          personal_message: personalMessage.trim() || null,
          // Which not-yet-Completed Output Based Tasks to pay this run anyway
          // — self-contained here rather than reusing a render-scope value,
          // so this stays correct regardless of when React re-creates this
          // callback relative to the rest of the component body.
          included_output_item_ids: (preview?.fixedAssignments ?? [])
            .filter((a) => a.source === "fixed_pay_task" && a.status !== "completed" && includedOutputItemIds.has(a.id))
            .map((a) => a.id),
          // Days excused or docked in the preview, so the route recomputes the
          // salary the same way and the emailed stub agrees with what was shown.
          day_decisions: dayDecisions,
          // Empty means take the calculated figure; a number means pay that.
          gross_override: grossOverride === "" ? null : parseFloat(grossOverride),
          custom_amount: (() => {
            const outputItems = (preview?.fixedAssignments ?? []).filter((a) => a.source === "fixed_pay_task");
            const checkedTotal = outputItems
              .filter((item) => item.status === "completed" || includedOutputItemIds.has(item.id))
              .reduce((sum, item) => sum + item.amount, 0);
            const completedTotal = outputItems
              .filter((item) => item.status === "completed")
              .reduce((sum, item) => sum + item.amount, 0);
            const effectiveGross = (preview?.totalGrossPay ?? preview?.grossPay ?? 0) + (checkedTotal - completedTotal);
            const base = customAmount !== "" ? parseFloat(customAmount) : effectiveGross;
            const misc = miscAmount !== "" ? parseFloat(miscAmount) : 0;
            return base + misc + lineItemsTotal;
          })(),
          custom_line_items: customLineItems
            .filter((item) => item.label.trim() || lineItemAmount(item) > 0)
            .map((item) => ({
              label: item.label.trim(),
              rate: parseFloat(item.rate) || 0,
              quantity: parseFloat(item.quantity) || 0,
              amount: lineItemAmount(item),
            })),
          fee: fee !== "" ? parseFloat(fee) || 0 : 0,
          carryover_in: creditApplied,
          carryover_out: carryOverOn ? Math.max(0, parseFloat(carryOverAmount) || 0) : 0,
          company_name: companyName.trim() || "MinuteFlow",
          exchange_rate: rate,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send.");
      setSent(true);
      fetchHistory(selectedUserId);
      // If this was sent from a draft, remove the lingering draft snapshot so it
      // drops off the Paystub Drafts list.
      try {
        const sb = createClient();
        await sb.from("paystub_snapshots").delete()
          .eq("status", "draft").eq("user_id", selectedUserId)
          .eq("period_start", range.start).eq("period_end", range.end);
        loadDrafts();
      } catch { /* non-fatal */ }
      // Show warnings for partial failures
      if (data.paymentError && data.emailError) {
        setPaymentWarning(`Both payment recording and email failed. Please log this payment manually in the Financial page.`);
      } else if (data.paymentError) {
        setPaymentWarning(`Paystub emailed, but payment record failed to save: ${data.paymentError}. Please log this payment manually.`);
      } else if (data.emailError) {
        setPaymentWarning(`Payment recorded ✓, but paystub email failed to send: ${data.emailError}. You may need to notify ${preview?.vaName} directly.`);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setSending(false);
    }
  }, [preview, selectedUserId, preset, customStart, customEnd, orgTimezone, paymentMethod, confirmationNumber, paymentDate, personalMessage, customAmount, miscAmount, advanceAmount, advanceDate, advanceConfirmation, companyName, customLineItems, lineItemsTotal, fee, loadDrafts, includedOutputItemIds, dayDecisions, grossOverride, exchangeRate, creditApplied, carryOverOn, carryOverAmount]);

  const handleResend = useCallback(async (snap: PaystubSnapshot) => {
    setResendingId(snap.id);
    setResendSuccessId(null);
    try {
      const res = await fetch("/api/paystub/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot_id: snap.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to resend.");
      setResendSuccessId(snap.id);
      setTimeout(() => setResendSuccessId(null), 4000);
    } catch (e: unknown) {
      alert(e instanceof Error ? e.message : "Resend failed.");
    } finally {
      setResendingId(null);
    }
  }, []);

  function getEditValues(snap: PaystubSnapshot) {
    return editInputs[snap.id] ?? {
      amount_paid: String(snap.amount_paid ?? ""),
      additional_amount: (() => {
        const extra = (snap.amount_paid ?? 0) - (snap.gross_pay ?? 0);
        return extra > 0.005 ? extra.toFixed(2) : "0";
      })(),
      payment_method: snap.payment_method ?? "gcash",
      confirmation_number: snap.confirmation_number ?? "",
      payment_date: snap.payment_date ?? "",
      personal_message: snap.personal_message ?? "",
      fee: (snap.fee ?? 0).toString(),
    };
  }

  const handleSaveEdit = useCallback(async (snap: PaystubSnapshot) => {
    const values = getEditValues(snap);
    setSavingEditId(snap.id);
    setSavedEditId(null);
    try {
      const supabase = createClient();
      // Total = gross_pay + additional_amount
      const additionalAmount = parseFloat(values.additional_amount) || 0;
      const newAmountPaid = (snap.gross_pay ?? 0) + additionalAmount;
      const { error: updateError } = await supabase
        .from("paystub_snapshots")
        .update({
          amount_paid: newAmountPaid,
          payment_method: values.payment_method || null,
          confirmation_number: values.confirmation_number.trim() || null,
          payment_date: values.payment_date || null,
          personal_message: values.personal_message.trim() || null,
          fee: parseFloat(values.fee) || 0,
        })
        .eq("id", snap.id);
      if (updateError) throw new Error(updateError.message);

      // Sync processing fee to financial_expenses
      const feeVal = parseFloat(values.fee) || 0;
      const expenseNoteKey = `paystub:${snap.id}`;
      // Delete any existing expense record linked to this paystub
      await supabase.from("financial_expenses").delete().eq("notes", expenseNoteKey);
      // Insert fresh if fee > 0
      if (feeVal > 0) {
        const expenseDate = values.payment_date || snap.payment_date || new Date().toISOString().split("T")[0];
        await supabase.from("financial_expenses").insert({
          description: `Processing Fee - ${snap.full_name}${processingFeePesoNote(feeVal, snap.currency, snap.exchange_rate)}`,
          // Expenses are in dollars; a peso stub's fee converts at the stub's rate.
          amount: Math.round((toUsd(feeVal, snap.currency, snap.exchange_rate) ?? feeVal) * 100) / 100,
          expense_date: expenseDate,
          category: "Processing Fee",
          account: "Virtual Concierge",
          notes: expenseNoteKey,
        });
      }

      setHistory((prev) =>
        prev.map((s) =>
          s.id === snap.id
            ? {
                ...s,
                amount_paid: newAmountPaid,
                payment_method: values.payment_method || null,
                confirmation_number: values.confirmation_number.trim() || null,
                payment_date: values.payment_date || null,
                personal_message: values.personal_message.trim() || null,
                fee: parseFloat(values.fee) || 0,
              }
            : s
        )
      );
      setSavedEditId(snap.id);
      setEditingSnapId(null);
      setTimeout(() => setSavedEditId(null), 3000);
    } catch (e: unknown) {
      alert(e instanceof Error ? e.message : "Failed to save.");
    } finally {
      setSavingEditId(null);
    }
  }, [editInputs]);

  const fetchHistory = useCallback(async (userId: string) => {
    if (!userId) { setHistory([]); return; }
    setHistoryLoading(true);
    try {
      const res = await fetch(`/api/paystub/history?user_id=${userId}`);
      if (res.ok) {
        const data = await res.json();
        setHistory(data);
      }
    } catch {
      // non-fatal
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  // Load history when VA selection changes
  useEffect(() => {
    fetchHistory(selectedUserId);
    setExpandedId(null);
  }, [selectedUserId, fetchHistory]);

  const PRESET_OPTIONS: { value: PeriodPreset; label: string }[] = [
    { value: "this_week", label: "This Week (Mon–Sun)" },
    { value: "last_week", label: "Last Week (Mon–Sun)" },
    { value: "this_first_half", label: "This Month: 1st Half (1–15)" },
    { value: "this_second_half", label: "This Month: 2nd Half (16–end)" },
    { value: "last_first_half", label: "Last Month: 1st Half (1–15)" },
    { value: "last_second_half", label: "Last Month: 2nd Half (16–end)" },
    { value: "this_month", label: "This Month (Full)" },
    { value: "last_month", label: "Last Month (Full)" },
    { value: "custom", label: "Custom Range" },
  ];

  const range = getRange();

  // Output Based Task rows (fixed_pay_tasks) get a checkbox and Approve
  // button; legacy va_task_assignment rows don't — they're always included,
  // no optional-include step exists for them. Split by whether the row was
  // last touched before the selected period's start, same as the Team page's
  // carry-over grouping, so a still-unpaid item from weeks ago never just
  // silently disappears behind the period picker.
  const outputTaskItems = preview?.fixedAssignments.filter((a) => a.source === "fixed_pay_task") ?? [];
  const currentPeriodOutputItems = range
    ? outputTaskItems.filter((a) => !a.date || a.date.slice(0, 10) >= range.start)
    : outputTaskItems;
  const carriedOverOutputItems = range
    ? outputTaskItems.filter((a) => a.date && a.date.slice(0, 10) < range.start)
    : [];
  const isOutputItemChecked = (item: FixedAssignment) => item.status === "completed" || includedOutputItemIds.has(item.id);
  const toggleIncludedOutputItem = (id: number) => {
    setIncludedOutputItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const handleApproveOutputItem = async (id: number) => {
    setApprovingId(id);
    try {
      const res = await fetch(`/api/fixed-pay-tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "completed" }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to approve.");
      }
      setIncludedOutputItemIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await handleCalculate({ resetOutputSelections: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to approve.");
    } finally {
      setApprovingId(null);
    }
  };

  // Work already paid some other way (a duplicate, an earlier paystub):
  // marks the task paid manually and appends the note to its Notes, then
  // recalculates so it drops off this list and the total.
  const handleMarkOutputItemPaid = async (id: number, note: string) => {
    setMarkingPaidId(id);
    try {
      const res = await fetch(`/api/fixed-pay-tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paid: true, paid_note: note }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to mark paid.");
      }
      setIncludedOutputItemIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await handleCalculate({ resetOutputSelections: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to mark paid.");
    } finally {
      setMarkingPaidId(null);
    }
  };

  // The server only ever bakes Completed items into totalGrossPay — it has
  // no way to know which optional items are checked right now, since
  // checking one doesn't round-trip to the server. This layers the live
  // checkbox state on top without needing to recalculate.
  const checkedOutputItemsTotal = outputTaskItems.filter(isOutputItemChecked).reduce((sum, item) => sum + item.amount, 0);
  const completedOutputItemsTotal = outputTaskItems
    .filter((item) => item.status === "completed")
    .reduce((sum, item) => sum + item.amount, 0);
  // Salary suggestion, recomputed here as days are excused or docked so the
  // figures move immediately. Same function the send route runs, so the
  // emailed paystub lands on the number shown here.
  const attendance = useMemo(() => {
    if (!preview?.isFixedPeriod || !preview.workDays) return null;
    return computeAttendancePay({
      monthlySalary: preview.payRate,
      periodStart: preview.periodStart ?? "",
      periodEnd: preview.periodEnd ?? "",
      workDays: preview.workDays,
      byDateMs: preview.byDate,
      decisions: dayDecisions,
    });
  }, [preview, dayDecisions]);

  // A day excused or docked changes the salary, and everything downstream of
  // it, before anything is sent.
  // What the calculation suggests, and what it's actually worth. They differ
  // whenever the logged time isn't the basis of the pay — hours logged short of
  // what was agreed, a flat amount, part of another cycle settled here. The
  // typed figure wins, and it's what goes on the stub, the email and the PDF.
  const suggestedGross = attendance ? attendance.suggestedGross : preview?.suggestedGross ?? preview?.grossPay ?? 0;
  const salaryGross = grossOverride !== "" && Number.isFinite(parseFloat(grossOverride))
    ? parseFloat(grossOverride)
    : suggestedGross;
  const effectiveTotalGrossPay = preview
    ? (preview.totalGrossPay ?? preview.grossPay) -
      (preview.grossPay ?? 0) +
      salaryGross +
      (checkedOutputItemsTotal - completedOutputItemsTotal)
    : 0;
  const effectiveFixedTotal = preview ? (preview.fixedTotal ?? 0) + (checkedOutputItemsTotal - completedOutputItemsTotal) : 0;

  // Ticking or unticking output tasks changes what's owed, so the credit that
  // fits this paystub follows it — up to the VA's whole waiting credit.
  useEffect(() => {
    const offered = Math.round(Math.min(creditAvailable, Math.max(0, effectiveTotalGrossPay)) * 100) / 100;
    setCreditOffered(offered);
    setCreditApplied(creditOn ? offered : 0);
  }, [creditAvailable, creditOn, effectiveTotalGrossPay]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-lg font-semibold text-bark">Send Paystub</h2>
        <p className="text-sm text-bark/60 mt-1">
          Calculate hours and gross pay for a VA, preview the paystub, then send it to their email.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Left: Inputs */}
        <div className="space-y-4">
          {/* VA Selector */}
          <div>
            <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
              Virtual Assistant
            </label>
            <select
              value={selectedUserId}
              onChange={(e) => { setSelectedUserId(e.target.value); setPreview(null); setDayDecisions({}); setGrossOverride(""); setSent(false); setDraftSaved(false); setPersonalMessage(""); }}
              className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
            >
              <option value="">— Select VA —</option>
              {eligibleProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.full_name} ({p.pay_rate > 0 ? formatPayRate(Number(p.pay_rate), p.pay_rate_type, p.pay_currency) : "no rate set"})
                </option>
              ))}
            </select>
          </div>

          {/* Period Preset */}
          <div>
            <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
              Pay Period
            </label>
            <select
              value={preset}
              onChange={(e) => { setPreset(e.target.value as PeriodPreset); setPreview(null); setDayDecisions({}); setGrossOverride(""); setSent(false); setDraftSaved(false); }}
              className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
            >
              {PRESET_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>

          {/* Custom date inputs */}
          {preset === "custom" && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">Start Date</label>
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => { setCustomStart(e.target.value); setPreview(null); setDayDecisions({}); setGrossOverride(""); setSent(false); setDraftSaved(false); }}
                  className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">End Date</label>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => { setCustomEnd(e.target.value); setPreview(null); setDayDecisions({}); setGrossOverride(""); setSent(false); setDraftSaved(false); }}
                  className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                />
              </div>
            </div>
          )}

          {/* Resolved range display */}
          {range && range.start && (
            <p className="text-xs text-bark/50">
              Period: <span className="font-medium text-bark/70">{range.label}</span>
            </p>
          )}

          {/* Company Name */}
          <div>
            <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
              Company Name <span className="normal-case font-normal text-bark/40">(shown on paystub)</span>
            </label>
            <input
              type="text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="e.g. MinuteFlow"
              className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
            />
          </div>

          {/* Calculate button */}
          <button
            onClick={() => handleCalculate()}
            disabled={loading || !selectedUserId}
            className="w-full py-2.5 rounded-lg bg-terracotta text-white text-sm font-semibold hover:bg-terracotta/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {loading ? "Calculating…" : "Calculate Paystub"}
          </button>

          {error && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>
          )}
        </div>

        {/* Right: Preview */}
        <div className="space-y-3">
          {!preview && !sent && (
            <div className="h-full min-h-48 flex items-center justify-center border border-dashed border-linen rounded-xl text-bark/30 text-sm">
              Select a VA and period, then click Calculate
            </div>
          )}

          {sent && (
            <div className="rounded-xl border border-sage/40 bg-sage-soft px-5 py-4 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <span className="text-xl">✅</span>
                <div>
                  <div className="text-sm font-semibold text-bark">Paystub sent!</div>
                  {preview && (
                    <div className="text-xs text-bark/60">
                      Sent to {preview.vaEmail} · {previewMoney((customAmount !== "" ? parseFloat(customAmount) : effectiveTotalGrossPay) + (parseFloat(miscAmount) || 0) + lineItemsTotal)}
                    </div>
                  )}
                </div>
              </div>
              <button
                onClick={() => { setPreview(null); setDayDecisions({}); setGrossOverride(""); setSent(false); setDraftSaved(false); setSelectedUserId(""); setPaymentWarning(null); setCustomLineItems([]); setFee(""); setPersonalMessage(""); setConfirmationNumber(""); lastMessageOwnerRef.current = null; }}
                className="text-xs text-terracotta underline underline-offset-2 shrink-0"
              >
                Send another
              </button>
            </div>
          )}

          {paymentWarning && (
            <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              ⚠️ {paymentWarning}
            </div>
          )}

          {preview && (
            <div className="rounded-xl border border-linen bg-white overflow-hidden">
              {/* Paystub preview header */}
              <div className="px-5 py-4 bg-parchment border-b border-linen flex items-center justify-between">
                <div>
                  <div className="text-xs text-bark/50 uppercase tracking-wide font-semibold">Paystub Preview</div>
                  <div className="text-sm font-bold text-bark mt-0.5">{preview.vaName}</div>
                </div>
                <div className="text-right">
                  <div className="text-xs text-bark/50">Period</div>
                  <div className="text-xs font-semibold text-bark">{preview.payPeriod}</div>
                </div>
              </div>

              {/* Custom Line Items */}
              <div className="px-5 py-3 border-b border-linen">
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide">
                    Custom Line Items <span className="normal-case font-normal text-bark/40">(optional)</span>
                  </label>
                  <button
                    type="button"
                    onClick={addLineItem}
                    className="text-xs text-terracotta font-semibold hover:underline"
                  >
                    + Add Line Item
                  </button>
                </div>
                {customLineItems.length > 0 && (
                  <div className="space-y-2">
                    {customLineItems.map((item, i) => {
                      const qty = parseFloat(item.quantity) || 0;
                      const rate = parseFloat(item.rate) || 0;
                      return (
                        <div key={i} className="flex items-center gap-2">
                          <input
                            type="text"
                            value={item.label}
                            onChange={(e) => updateLineItem(i, "label", e.target.value)}
                            placeholder="e.g. Monthly Salary"
                            className="flex-1 border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                          />
                          <div className="flex items-center gap-1 w-28">
                            <span className="text-sm font-semibold text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={item.rate}
                              onChange={(e) => updateLineItem(i, "rate", e.target.value)}
                              placeholder="Rate"
                              className="w-full border border-linen rounded-lg px-2 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                            />
                          </div>
                          <div className="flex items-center gap-1 w-20">
                            <span className="text-sm font-semibold text-bark/50">×</span>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={item.quantity}
                              onChange={(e) => updateLineItem(i, "quantity", e.target.value)}
                              placeholder="Qty"
                              className="w-full border border-linen rounded-lg px-2 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                            />
                          </div>
                          <span className="w-24 text-right text-xs text-bark/70 shrink-0">
                            <span className="block text-[10px] text-bark/40">
                              {qty > 1 ? `${qty}× ${previewMoney(rate)}` : previewMoney(rate)}
                            </span>
                            <span className="font-semibold">{previewMoney(lineItemAmount(item))}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => removeLineItem(i)}
                            className="text-bark/30 hover:text-red-500 text-sm px-1"
                            aria-label="Remove line item"
                          >
                            ✕
                          </button>
                        </div>
                      );
                    })}
                    <div className="flex justify-between items-center text-xs font-semibold text-bark/60 pt-1">
                      <span>Line Items Subtotal</span>
                      <span>{previewMoney(lineItemsTotal)}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* Daily breakdown */}
              <div className="px-5 py-3">
                <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Hours Breakdown</div>
                {Object.keys(preview.byDate).length === 0 ? (
                  <p className="text-xs text-bark/40 italic py-2">No time logged for this period.</p>
                ) : (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-bark/40 border-b border-linen">
                        <th className="text-left pb-1.5 font-semibold">Date</th>
                        <th className="text-right pb-1.5 font-semibold">Hours</th>
                        <th className="text-right pb-1.5 font-semibold">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(preview.byDate)
                        .sort(([a], [b]) => a.localeCompare(b))
                        .map(([date, ms]) => (
                          <tr key={date} className="border-b border-linen/50">
                            <td className="py-1.5 text-bark/70">{formatDateLabel(date)}</td>
                            <td className="py-1.5 text-right text-bark/70">
                              {/* h m first, as Team and Time Log show it; decimal is what's multiplied by the rate */}
                              {formatDuration(ms)} <span className="text-bark/40">· {formatHours(ms)}</span>
                            </td>
                            <td className="py-1.5 text-right text-bark/70">
                              {preview.isFixedPeriod
                                ? "—"
                                : previewMoney((ms / 3_600_000) * (preview.rateByDate?.[date] ?? preview.payRate))}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-linen font-semibold text-bark">
                        <td className="pt-2">Total</td>
                        <td className="pt-2 text-right">
                          {formatDuration(Object.values(preview.byDate).reduce((s, ms) => s + ms, 0))}{" "}
                          <span className="text-bark/40 font-normal">· {formatHours(Object.values(preview.byDate).reduce((s, ms) => s + ms, 0))}</span>
                        </td>
                        <td className="pt-2 text-right">
                          {preview.isFixedPeriod
                            ? "—"
                            : previewMoney(
                                Object.entries(preview.byDate).reduce(
                                  (s, [date, ms]) => s + (ms / 3_600_000) * (preview.rateByDate?.[date] ?? preview.payRate),
                                  0
                                )
                              )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </div>

              {/* Work Covered — what the pay was for. Hours alone say nothing
                  on a stub for someone paid per task, or for anyone whose
                  entries carry little duration. */}
              {(preview.taskBreakdown ?? []).length > 0 && (
                <div className="px-5 py-3 border-t border-linen">
                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Work Covered</div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-bark/40 border-b border-linen">
                        <th className="text-left pb-1.5 font-semibold">Task</th>
                        <th className="text-right pb-1.5 font-semibold">Times</th>
                        <th className="text-right pb-1.5 font-semibold">Hours</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(preview.taskBreakdown ?? []).map((t) => (
                        <tr key={t.task} className="border-b border-linen/50">
                          <td className="py-1.5 text-bark/70">{t.task}</td>
                          <td className="py-1.5 text-right text-bark/50">{t.entries}&times;</td>
                          <td className="py-1.5 text-right text-bark/70">{formatHours(t.ms)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-linen font-semibold text-bark">
                        <td className="pt-2">Total</td>
                        <td className="pt-2 text-right">{(preview.taskBreakdown ?? []).reduce((s, t) => s + t.entries, 0)}&times;</td>
                        <td className="pt-2 text-right">{formatHours((preview.taskBreakdown ?? []).reduce((s, t) => s + t.ms, 0))}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Output work already settled in this period — listed so the
                  stub shows what the money was for, not added to the total,
                  which would pay it a second time. */}
              {(preview.paidOutputItems ?? []).length > 0 && (
                <div className="px-5 py-3 border-t border-linen">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-bark/50 uppercase tracking-wide">Output Based Work — Already Paid</span>
                    <span className="text-xs font-semibold text-bark/70">{previewMoney(preview.paidOutputTotal ?? 0)}</span>
                  </div>
                  <table className="w-full text-xs">
                    <tbody>
                      {(preview.paidOutputItems ?? []).map((t) => (
                        <tr key={t.id} className="border-b border-linen/50">
                          <td className="py-1.5 text-bark/70">
                            {t.task_name}
                            {t.client_memo && <div className="text-[11px] text-bark/60 whitespace-pre-line">{t.client_memo}</div>}
                          </td>
                          <td className="py-1.5 text-right text-bark/40 whitespace-nowrap">{t.settled_on ?? "—"}</td>
                          <td className="py-1.5 text-right text-bark/70 w-20">{previewMoney(t.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Fixed-Rate Assignments (legacy va_task_assignments) — always
                  included, no checkbox: this flow only ever fetches
                  approved/completed, unconditionally paid. */}
              {preview.fixedAssignments.filter((a) => a.source === "va_task_assignment").length > 0 && (
                <div className="px-5 py-3 border-t border-linen">
                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Fixed-Rate Assignments</div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-bark/40 border-b border-linen">
                        <th className="text-left pb-1.5 font-semibold">Task</th>
                        <th className="text-left pb-1.5 font-semibold">Date</th>
                        <th className="text-right pb-1.5 font-semibold">Rate</th>
                        <th className="text-right pb-1.5 font-semibold">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.fixedAssignments.filter((a) => a.source === "va_task_assignment").map((a) => (
                        <tr key={a.id} className="border-b border-linen/50">
                          <td className="py-1.5 text-bark/70">
                            {a.task_name}
                            {a.account && <span className="text-bark/40 ml-1">· {a.account}</span>}
                          </td>
                          <td className="py-1.5 text-bark/70">
                            {a.date ? formatDateLabel(a.date.split("T")[0]) : "—"}
                          </td>
                          <td className="py-1.5 text-right text-bark/70">
                            {a.quantity > 1 ? `${a.quantity}× ${previewMoney(a.rate)}` : previewMoney(a.rate)}
                          </td>
                          <td className="py-1.5 text-right text-bark/70">{previewMoney(a.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-linen font-semibold text-bark">
                        <td className="pt-2" colSpan={3}>Total</td>
                        <td className="pt-2 text-right">
                          {previewMoney(preview.fixedAssignments.filter((a) => a.source === "va_task_assignment").reduce((s, a) => s + a.amount, 0))}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}

              {/* Output Based Tasks — Completed items are always included;
                  anything earlier gets a checkbox to include it this run
                  without changing its status, plus an Approve action that
                  moves it to Completed for good. */}
              {(currentPeriodOutputItems.length > 0 || carriedOverOutputItems.length > 0) && (
                <div className="px-5 py-3 border-t border-linen">
                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Output Based Tasks</div>
                  {currentPeriodOutputItems.length > 0 ? (
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-bark/40 border-b border-linen">
                          <th className="text-left pb-1.5 font-semibold w-6"></th>
                          <th className="text-left pb-1.5 font-semibold">Task</th>
                          <th className="text-left pb-1.5 font-semibold">Status</th>
                          <th className="text-left pb-1.5 font-semibold">First Submitted</th>
                          <th className="text-right pb-1.5 font-semibold">Amount</th>
                          <th className="text-right pb-1.5 font-semibold"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {currentPeriodOutputItems.map((item) => (
                          <OutputTaskRow
                            currency={preview.currency}
                            key={item.id}
                            item={item}
                            checked={isOutputItemChecked(item)}
                            onToggle={() => toggleIncludedOutputItem(item.id)}
                            onApprove={() => handleApproveOutputItem(item.id)}
                            approving={approvingId === item.id}
                            onMarkPaid={(note) => handleMarkOutputItemPaid(item.id, note)}
                            markingPaid={markingPaidId === item.id}
                          />
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="border-t-2 border-linen font-semibold text-bark">
                          <td className="pt-2" colSpan={4}>Total included in this paystub</td>
                          <td className="pt-2 text-right">
                            {previewMoney(currentPeriodOutputItems.filter(isOutputItemChecked).reduce((s, i) => s + i.amount, 0))}
                          </td>
                          <td></td>
                        </tr>
                      </tfoot>
                    </table>
                  ) : (
                    <p className="text-xs text-bark/40 italic py-1">No output-based items touched in this period.</p>
                  )}

                  {carriedOverOutputItems.length > 0 && (
                    <div className="mt-2">
                      {!showCarriedOverOutput ? (
                        <button
                          type="button"
                          onClick={() => setShowCarriedOverOutput(true)}
                          className="text-[11px] font-semibold text-terracotta hover:underline"
                        >
                          Include {carriedOverOutputItems.length} unpaid item{carriedOverOutputItems.length === 1 ? "" : "s"} from before this period
                        </button>
                      ) : (
                        <>
                          <div className="flex items-center justify-between mb-1 mt-2">
                            <div className="text-[10px] font-semibold uppercase tracking-wide text-bark/40">Carried Over — Before This Period</div>
                            <button
                              type="button"
                              onClick={() => setShowCarriedOverOutput(false)}
                              className="text-[10px] font-semibold text-bark/50 hover:text-bark"
                            >
                              Hide
                            </button>
                          </div>
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-bark/40 border-b border-linen">
                                <th className="text-left pb-1.5 font-semibold w-6"></th>
                                <th className="text-left pb-1.5 font-semibold">Task</th>
                                <th className="text-left pb-1.5 font-semibold">Status</th>
                                <th className="text-left pb-1.5 font-semibold">First Submitted</th>
                                <th className="text-right pb-1.5 font-semibold">Amount</th>
                                <th className="text-right pb-1.5 font-semibold"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {carriedOverOutputItems.map((item) => (
                                <OutputTaskRow
                                  currency={preview.currency}
                                  key={item.id}
                                  item={item}
                                  checked={isOutputItemChecked(item)}
                                  onToggle={() => toggleIncludedOutputItem(item.id)}
                                  onApprove={() => handleApproveOutputItem(item.id)}
                                  approving={approvingId === item.id}
                                  onMarkPaid={(note) => handleMarkOutputItemPaid(item.id, note)}
                                  markingPaid={markingPaidId === item.id}
                                />
                              ))}
                            </tbody>
                          </table>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Time off / short days in this period */}
              {periodTimeOff.length > 0 && (
                <div className="px-5 py-3 border-t border-linen">
                  <div className="text-[11px] font-bold text-bark uppercase tracking-wide mb-1.5">Time Off This Period</div>
                  <div className="space-y-1">
                    {periodTimeOff.map((t, i) => {
                      const partial = Boolean(t.start_time && t.end_time);
                      const range = t.end_date && t.end_date !== t.start_date ? `${t.start_date} – ${t.end_date}` : t.start_date;
                      return (
                        <div key={i} className="flex justify-between text-xs text-bark/70">
                          <span>{range}</span>
                          <span className="font-semibold">
                            {partial ? `Short Day (${fmtStubTime(t.start_time!)}–${fmtStubTime(t.end_time!)})` : "Time Off"}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Attendance — salaried VAs only. Each expected work day is an
                  equal share of the cycle; a day with no clock-in isn't paid
                  unless it's excused here. */}
              {attendance && (
                <div className="px-5 py-4 border-t border-linen">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-bark">Attendance</p>
                    <p className="text-[10px] text-bark/50">
                      {attendance.paidDays} paid · {attendance.missedDays} missed
                      {attendance.excusedDays > 0 ? ` · ${attendance.excusedDays} excused` : ""}
                    </p>
                  </div>
                  <div className="space-y-1">
                    {attendance.days.map((day) => {
                      const hrs = day.ms / 3_600_000;
                      return (
                        <div key={day.date} className="flex items-center justify-between gap-2 text-xs">
                          <span className={`flex-1 ${day.decision === "excused" ? "text-bark/40" : "text-bark"}`}>
                            {new Date(day.date + "T12:00:00Z").toLocaleDateString("en-US", {
                              weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
                            })}
                          </span>
                          <span className={`w-16 text-right ${day.worked ? "text-bark/70" : "text-terracotta"}`}>
                            {day.worked ? `${hrs.toFixed(2)} hrs` : "no clock-in"}
                          </span>
                          <select
                            value={day.decision}
                            onChange={(e) => {
                              const next = e.target.value as DayDecision;
                              setDayDecisions((prev) => {
                                const updated = { ...prev };
                                if (next === "auto") delete updated[day.date];
                                else updated[day.date] = next;
                                return updated;
                              });
                            }}
                            className="w-32 rounded-lg border border-sand bg-white px-2 py-1 text-[11px] text-espresso outline-none focus:border-terracotta cursor-pointer"
                          >
                            <option value="auto">{day.worked ? "Paid" : "Not paid"}</option>
                            <option value="excused">Excused</option>
                            <option value="unpaid">Don&apos;t pay</option>
                          </select>
                        </div>
                      );
                    })}
                  </div>
                  <p className="mt-2 text-[10px] text-bark/50">
                    Excused days drop out of the count entirely — neither paid nor deducted.
                    The Gross Pay below is a suggestion; the amount you actually send is yours to set.
                  </p>
                </div>
              )}

              {/* Totals */}
              <div className="px-5 py-4 border-t border-linen bg-parchment">
                <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                  <span>Total Hours</span>
                  <span>{preview.totalHours.toFixed(2)} hrs</span>
                </div>
                {preview.isFixedPeriod ? (
                  <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                    <span>Monthly Salary</span>
                    <span>{previewMoney(preview.payRate)}/mo</span>
                  </div>
                ) : preview.rateSegments && preview.rateSegments.length > 1 ? (
                  preview.rateSegments.map((s) => (
                    <div key={s.rate} className="flex justify-between items-center text-xs text-bark/60 mb-1">
                      <span>{s.hours.toFixed(2)}h @ {previewMoney(s.rate)}/hr</span>
                      <span>{previewMoney(s.amount)}</span>
                    </div>
                  ))
                ) : (
                  <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                    <span>Rate</span>
                    <span>{formatPayRate(preview.payRate, preview.payRateType, preview.currency)}</span>
                  </div>
                )}
                <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                  <span>
                    {attendance
                      ? `${attendance.baseLabel} · ${attendance.paidDays} of ${attendance.expectedDays} work days`
                      : preview.isFixedPeriod
                        ? `Prorated Pay (${preview.periodWeekdays} of ${preview.monthWeekdays} weekdays)`
                        : "Time-based Pay"}
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="text-bark/40">{payCurrencySymbol(preview?.currency)}</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={grossOverride}
                      onChange={(e) => setGrossOverride(e.target.value)}
                      placeholder={suggestedGross.toFixed(2)}
                      title="Calculated from the period. Type a figure to pay something else."
                      className="w-24 rounded-lg border border-sand bg-white px-2 py-1 text-right text-[12px] text-espresso outline-none focus:border-terracotta"
                    />
                  </span>
                </div>
                {/* Only worth saying when the two disagree — otherwise the
                    placeholder already shows the calculated figure. */}
                {grossOverride !== "" && Math.abs(salaryGross - suggestedGross) > 0.005 && (
                  <div className="flex justify-between items-center text-[10px] text-bark/40 mb-1">
                    <span>calculated from logged time</span>
                    <span className="flex items-center gap-2">
                      {previewMoney(suggestedGross)}
                      <button
                        onClick={() => setGrossOverride("")}
                        className="underline hover:text-terracotta cursor-pointer"
                      >
                        use this
                      </button>
                    </span>
                  </div>
                )}
                {effectiveFixedTotal > 0 && (
                  <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                    <span>Output Based Assignments</span>
                    <span>+ {previewMoney(effectiveFixedTotal)}</span>
                  </div>
                )}
                {lineItemsTotal > 0 && (
                  <div className="flex justify-between items-center text-xs text-bark/60 mb-1">
                    <span>Custom Line Items</span>
                    <span>+ {previewMoney(lineItemsTotal)}</span>
                  </div>
                )}
                <div className="flex justify-between items-center font-semibold text-bark border-t border-linen pt-2 mt-1">
                  <span className="text-sm">Gross Pay</span>
                  <span className="text-sm">{previewMoney(effectiveTotalGrossPay + lineItemsTotal)}</span>
                </div>
                {preview.previousTotal > 0 && (
                  <div className="flex justify-between items-center text-xs text-bark/50 mt-1">
                    <span>Previous Payments</span>
                    <span>− {previewMoney(preview.previousTotal)}</span>
                  </div>
                )}
                {creditApplied > 0 && (
                  <div className="flex justify-between items-center text-xs text-bark/50 mt-1">
                    <span>Credit from Previous Overpayment</span>
                    <span>− {previewMoney(creditApplied)}</span>
                  </div>
                )}
                <div className="text-xs text-bark/40 mt-1">To: {preview.vaEmail}</div>
              </div>

              {/* Previous Payments */}
              {preview.previousPayments.length > 0 && (
                <div className="px-5 py-3 border-t border-linen bg-amber-50/40">
                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Previous Payments This Period</div>
                  <div className="space-y-1">
                    {preview.previousPayments.map((p) => (
                      <div key={p.id} className="flex justify-between items-center text-xs text-bark/70">
                        <span>
                          {new Date(p.payment_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
                          {" · "}
                          <span className="capitalize">{p.payment_method.replace(/_/g, " ")}</span>
                          {p.notes ? <span className="text-bark/40"> · {p.notes}</span> : null}
                        </span>
                        <span className="font-semibold text-bark/80">{previewMoney(p.amount)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Already Sent (advance / split payment) — comes first, logically */}
              <div className="px-5 py-4 border-t border-linen">
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                  Already Sent <span className="normal-case font-normal text-bark/40">(advance / partial paid earlier — logged as a prior payment &amp; shown in Financials)</span>
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                    <input
                      type="number" min="0" step="0.01"
                      value={advanceAmount}
                      onChange={(e) => setAdvanceAmount(e.target.value)}
                      placeholder="0.00"
                      className="flex-1 min-w-0 border border-linen rounded-lg px-3 py-2 text-sm font-semibold text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                    />
                  </div>
                  <input
                    type="date"
                    value={advanceDate}
                    onChange={(e) => setAdvanceDate(e.target.value)}
                    title="Date the advance was sent"
                    className="min-w-0 border border-linen rounded-lg px-3 py-2 text-sm font-semibold text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  />
                  <input
                    type="text"
                    value={advanceConfirmation}
                    onChange={(e) => setAdvanceConfirmation(e.target.value)}
                    placeholder="Confirmation #"
                    title="Confirmation # of the advance"
                    className="min-w-0 border border-linen rounded-lg px-3 py-2 text-sm font-semibold text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  />
                </div>
                {advanceAmount !== "" && parseFloat(advanceAmount) > 0 && (() => {
                  const gross = effectiveTotalGrossPay;
                  const now = customAmount !== "" ? (parseFloat(customAmount) || 0) : gross;
                  const adv = parseFloat(advanceAmount) || 0;
                  const remaining = gross - creditApplied - adv - now;
                  return (
                    <div className="mt-2 rounded-lg bg-parchment border border-linen px-3 py-2 text-xs font-semibold text-bark space-y-1">
                      <div className="flex justify-between"><span>Already sent (advance)</span><span>{previewMoney(adv)}</span></div>
                      <div className="flex justify-between"><span>Paying now</span><span>{previewMoney(now)}</span></div>
                      {/* A negative remainder means the advance and this
                          payment together come to more than the paystub — an
                          overpayment, not a debt. Showing it as "Remaining
                          −$33.92" reads as money still owed, which is the
                          opposite of what happened. */}
                      <div className="flex justify-between border-t border-bark/10 pt-1">
                        <span>
                          {Math.abs(remaining) < 0.005
                            ? "Remaining after this"
                            : remaining < 0
                              ? "Overpaid by"
                              : "Remaining after this"}
                        </span>
                        <span className={Math.abs(remaining) < 0.005 ? "text-sage" : remaining < 0 ? "text-sage" : "text-terracotta"}>
                          {previewMoney(Math.abs(remaining))}
                        </span>
                      </div>
                    </div>
                  );
                })()}
                {advanceAmount !== "" && parseFloat(advanceAmount) > 0 && !advanceDate && (
                  <p className="text-xs text-terracotta mt-1">Enter the date this advance was sent.</p>
                )}
              </div>

              {/* Editable Payment Amount */}
              <div className="px-5 py-4 border-t border-linen">
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                  Amount to Pay
                  {preview.previousTotal > 0 && (
                    <span className="normal-case font-normal text-bark/40 ml-1">(adjusted for previous payments)</span>
                  )}
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={customAmount}
                    onChange={(e) => setCustomAmount(e.target.value)}
                    className="flex-1 border border-linen rounded-lg px-3 py-2 text-sm font-semibold text-terracotta bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  />
                </div>
                {customAmount !== "" && parseFloat(customAmount) !== effectiveTotalGrossPay - creditApplied && (
                  <p className="text-xs text-bark/40 mt-1">
                    Default: {previewMoney(effectiveTotalGrossPay - creditApplied)} · You entered: {previewMoney(parseFloat(customAmount) || 0)}
                  </p>
                )}

                {/* Credit carried from an earlier overpayment */}
                {creditOffered > 0 && (
                  <label className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-parchment border border-linen px-3 py-2 text-xs font-semibold text-bark">
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={creditApplied > 0}
                        onChange={(e) => {
                          const next = e.target.checked ? creditOffered : 0;
                          const base = customAmount !== "" ? parseFloat(customAmount) || 0 : effectiveTotalGrossPay;
                          setCustomAmount(Math.max(0, base + creditApplied - next).toFixed(2));
                          setCreditApplied(next);
                          setCreditOn(e.target.checked);
                        }}
                      />
                      Apply credit from previous overpayment
                    </span>
                    <span className="text-sage">− {previewMoney(creditOffered)}</span>
                  </label>
                )}

                {/* Paying more than is owed: carry the excess to the next paystub */}
                {(() => {
                  const paidNow = (customAmount !== "" ? parseFloat(customAmount) || 0 : effectiveTotalGrossPay) + (parseFloat(miscAmount) || 0);
                  // Same baseline as the Amount to Pay default, so paying that
                  // default never reads as an overpayment.
                  const owed = effectiveTotalGrossPay - creditApplied - (parseFloat(advanceAmount) || 0);
                  const excess = Math.round((paidNow - owed) * 100) / 100;
                  if (excess < 0.01 && !carryOverOn) return null;
                  return (
                    <div className="mt-2 rounded-lg bg-parchment border border-linen px-3 py-2 text-xs font-semibold text-bark space-y-1.5">
                      {excess >= 0.01 && (
                        <div className="flex justify-between">
                          <span>Overpaid by</span>
                          <span className="text-sage">{previewMoney(excess)}</span>
                        </div>
                      )}
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={carryOverOn}
                          onChange={(e) => {
                            setCarryOverOn(e.target.checked);
                            if (e.target.checked && carryOverAmount === "" && excess > 0) setCarryOverAmount(excess.toFixed(2));
                          }}
                        />
                        <span>Carry over</span>
                        <span className="text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={carryOverAmount}
                          onChange={(e) => { setCarryOverAmount(e.target.value); setCarryOverOn(true); }}
                          placeholder={excess > 0 ? excess.toFixed(2) : "0.00"}
                          className="w-24 rounded-lg border border-sand px-2 py-1 text-xs text-espresso outline-none bg-white"
                        />
                        <span>to next paystub</span>
                      </label>
                    </div>
                  );
                })()}
              </div>

              {/* Miscellaneous Amount */}
              <div className="px-5 pb-4">
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                  Miscellaneous <span className="normal-case font-normal text-bark/40">(optional add-on)</span>
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={miscAmount}
                    onChange={(e) => setMiscAmount(e.target.value)}
                    placeholder="0.00"
                    className="flex-1 border border-linen rounded-lg px-3 py-2 text-sm font-semibold text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  />
                </div>
                {(miscAmount !== "" && parseFloat(miscAmount) > 0) || lineItemsTotal > 0 ? (
                  <div className="mt-2 flex justify-between items-center rounded-lg bg-parchment border border-linen px-3 py-2 text-xs font-semibold text-bark">
                    <span>Total to Send</span>
                    <span className="text-terracotta">
                      {previewMoney((customAmount !== "" ? parseFloat(customAmount) : effectiveTotalGrossPay) + (parseFloat(miscAmount) || 0) + lineItemsTotal)}
                    </span>
                  </div>
                ) : null}
              </div>

              {/* Processing Fee */}
              <div className="px-5 pb-4">
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                  Processing Fee <span className="normal-case font-normal text-bark/40">(PayPal, Wise, bank transfer fees)</span>
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-bark/50">{payCurrencySymbol(preview?.currency)}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={fee}
                    onChange={(e) => setFee(e.target.value)}
                    placeholder="0.00"
                    className="flex-1 border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  />
                </div>
              </div>

              {/* Payment Details */}
              <div className="px-5 py-4 border-t border-linen space-y-3">
                <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide">Payment Details</div>
                <div>
                  <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                    Payment Method
                  </label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                  >
                    <option value="gcash">Gcash</option>
                    <option value="bank_deposit">Bank Deposit</option>
                    <option value="paypal">Paypal</option>
                    <option value="remittance">Remittance</option>
                  </select>
                </div>
                {/* Show stored account details for the selected method */}
                {(() => {
                  const accts = preview.paymentAccounts ?? {};
                  const details = accts[paymentMethod];
                  if (!details || !Object.values(details).some(Boolean)) {
                    return (
                      <p className="text-[11px] text-bark/40 italic">
                        No account details saved for this method. Go to Team → expand VA → Payment Accounts → Edit.
                      </p>
                    );
                  }
                  return (
                    <div className="rounded-lg bg-parchment border border-linen px-3 py-2 text-xs text-bark/70 space-y-0.5">
                      <div className="text-[10px] font-semibold uppercase tracking-wide text-bark/40 mb-1">Sending to</div>
                      {Object.entries(details).filter(([, v]) => v).map(([k, v]) => (
                        <div key={k} className="flex gap-2">
                          <span className="capitalize text-bark/50">{k.replace(/_/g, " ")}:</span>
                          <span className="font-medium text-bark">{v}</span>
                        </div>
                      ))}
                    </div>
                  );
                })()}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                      Confirmation #
                    </label>
                    <input
                      type="text"
                      value={confirmationNumber}
                      onChange={(e) => setConfirmationNumber(e.target.value)}
                      placeholder="e.g. TXN123456"
                      className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                      Payment Date
                    </label>
                    <input
                      type="date"
                      value={paymentDate}
                      onChange={(e) => setPaymentDate(e.target.value)}
                      className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                    />
                  </div>
                </div>
                {preview.currency === "PHP" && (() => {
                  // What Financials will count this payment as. Same total the
                  // Send button sends, converted at the rate typed here.
                  const total = (customAmount !== "" ? parseFloat(customAmount) : effectiveTotalGrossPay) + (parseFloat(miscAmount) || 0) + lineItemsTotal;
                  const usd = toUsd(total, "PHP", parsePhpPerUsd(exchangeRate));
                  return (
                    <div>
                      <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                        Exchange Rate <span className="normal-case font-normal text-bark/40">(₱ per $1 — for Financials only, the VA sees pesos)</span>
                      </label>
                      <div className="flex items-center gap-3">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={exchangeRate}
                          onChange={(e) => setExchangeRate(e.target.value)}
                          placeholder="e.g. 58.50"
                          className="w-32 border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                        />
                        <span className="text-xs text-bark/60">
                          {usd != null
                            ? <>{previewMoney(total)} ≈ <span className="font-semibold text-bark">{formatPayMoney(usd, "USD")}</span> in Financials</>
                            : "Enter a rate — no default Peso Rate is set on the Financial tab."}
                        </span>
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* Personal Message */}
              <div className="px-5 py-4 border-t border-linen">
                <label className="block text-xs font-semibold text-bark/60 uppercase tracking-wide mb-1.5">
                  Personal Message <span className="normal-case font-normal text-bark/40">(optional)</span>
                </label>
                <textarea
                  value={personalMessage}
                  onChange={(e) => setPersonalMessage(e.target.value)}
                  placeholder="e.g. Great work this pay period! Thank you for your hard work."
                  rows={3}
                  className="w-full border border-linen rounded-lg px-3 py-2 text-sm text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30 resize-none"
                />
              </div>

              {/* Save Draft + Send buttons */}
              <div className="px-5 py-4 border-t border-linen space-y-2">
                {!sent && (
                  <button
                    onClick={handleSaveDraft}
                    disabled={savingDraft}
                    className="w-full py-2 rounded-lg text-[13px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    {savingDraft ? "Saving…" : draftSaved ? "✓ Draft Saved — Save Again" : "Save as Draft"}
                  </button>
                )}
                {sent ? (
                  <div className="w-full py-2.5 rounded-lg bg-sage-soft border border-sage/40 text-center text-sm font-semibold text-bark/60">
                    ✓ Paystub Sent
                  </div>
                ) : (
                  <button
                    onClick={handleSend}
                    disabled={sending}
                    className="w-full py-2.5 rounded-lg bg-terracotta text-white text-sm font-semibold hover:bg-terracotta/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    {sending ? "Sending…" : `Send Paystub to ${preview.vaName}`}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Pending Paystub Drafts (auto-generated, awaiting review) */}
      <div className="mt-8">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="text-sm font-semibold text-bark">Paystub Drafts</h3>
            <p className="text-xs text-bark/50 mt-0.5">Auto-generated on the 1st &amp; 16th — waiting for your review. Click a row to review and send. VAs can&apos;t see these until you send.</p>
          </div>
          <button onClick={loadDrafts} className="text-xs text-bark/50 hover:text-bark transition-colors">↻ Refresh</button>
        </div>
        {draftsLoading ? (
          <div className="text-xs text-bark/40 animate-pulse">Loading drafts…</div>
        ) : drafts.length === 0 ? (
          <div className="rounded-xl border border-sand bg-white p-6 text-center text-[13px] text-bark/50">No paystub drafts waiting for review.</div>
        ) : (
          <div className="rounded-xl border border-sand bg-white overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                  <th className="px-4 py-3">Virtual Assistant</th>
                  <th className="px-3 py-3">Pay Period</th>
                  <th className="px-3 py-3 text-right">Hours</th>
                  <th className="px-3 py-3 text-right">Gross Pay</th>
                  <th className="px-3 py-3 text-right"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-parchment">
                {drafts.map((d) => (
                  <tr key={d.id} className="hover:bg-parchment/20 transition-colors">
                    <td className="px-4 py-3 font-semibold text-espresso">{d.full_name}</td>
                    <td className="px-3 py-3 text-bark">{d.pay_period_label || `${d.period_start} → ${d.period_end}`}</td>
                    <td className="px-3 py-3 text-right text-bark">{(Number(d.total_hours_ms) / 3_600_000).toFixed(2)} hrs</td>
                    <td className="px-3 py-3 text-right font-semibold text-espresso">{formatCurrency(Number(d.gross_pay), d.currency)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <button
                          onClick={() => editInGenerator(d)}
                          className="inline-block rounded-lg bg-terracotta px-3 py-1 text-[11px] font-semibold text-white hover:bg-terracotta/90 transition-colors"
                          title="Open in the generator above to review, add line items / fees / advances, then send"
                        >
                          Edit &amp; Send →
                        </button>
                        <button
                          onClick={() => dismissDraft(d)}
                          disabled={dismissingDraftId === d.id}
                          className="rounded-lg px-3 py-1 text-[11px] font-semibold bg-stone/10 text-stone hover:bg-terracotta-soft hover:text-terracotta transition-colors disabled:opacity-50"
                          title="Remove this draft — for test accounts or anyone who shouldn't get a paystub"
                        >
                          {dismissingDraftId === d.id ? "…" : "Delete"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                  <td className="px-4 py-3" colSpan={2}>
                    Total — {drafts.length} {drafts.length === 1 ? "draft" : "drafts"}
                  </td>
                  <td className="px-3 py-3 text-right">
                    {(drafts.reduce((s, d) => s + Number(d.total_hours_ms), 0) / 3_600_000).toFixed(2)} hrs
                  </td>
                  {/* Pesos and dollars can't be added, so each currency is totalled on its own. */}
                  <td className="px-3 py-3 text-right text-terracotta whitespace-nowrap">
                    {formatPayTotals(drafts.map((d) => ({ amount: Number(d.gross_pay), currency: d.currency })))}
                  </td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* Paystub History */}
      {selectedUserId && (
        <div className="mt-8">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h3 className="text-sm font-semibold text-bark">Paystub History</h3>
              <p className="text-xs text-bark/50 mt-0.5">All sent paystubs for this VA — click any row to view the daily breakdown.</p>
            </div>
            {historyLoading && (
              <span className="text-xs text-bark/40 animate-pulse">Loading…</span>
            )}
          </div>

          {!historyLoading && history.length === 0 && (
            <div className="border border-dashed border-linen rounded-xl py-8 text-center text-sm text-bark/30">
              No paystubs sent yet for this VA.
            </div>
          )}

          {history.length > 0 && (
            <div className="border border-linen rounded-xl overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-parchment border-b border-linen text-xs text-bark/50 uppercase tracking-wide">
                    <th className="text-left px-4 py-2.5 font-semibold">Pay Period</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Hours</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Gross Pay</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Amount Paid</th>
                    <th className="text-right px-4 py-2.5 font-semibold hidden sm:table-cell">Method</th>
                    <th className="text-right px-4 py-2.5 font-semibold hidden md:table-cell">Sent</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((snap) => {
                    const isExpanded = expandedId === snap.id;
                    const totalHrs = snap.total_hours_ms / 3_600_000;
                    const snapMoney = (n: number) => formatCurrency(n, snap.currency);
                    const outputItems = snap.output_items ?? [];
                    const outputTotal = snap.output_total ?? 0;
                    const earned = snap.gross_pay + outputTotal;
                    const earlierPayments = snap.earlier_payments ?? [];
                    const earlierTotal = earlierPayments.reduce((sum, p) => sum + p.amount, 0);
                    const creditIn = Number(snap.carryover_in) || 0;
                    const carryOut = Number(snap.carryover_out) || 0;
                    const totalPaid = snap.amount_paid + earlierTotal + creditIn - carryOut;
                    return (
                      <React.Fragment key={snap.id}>
                        <tr
                          onClick={() => setExpandedId(isExpanded ? null : snap.id)}
                          className="border-b border-linen/70 hover:bg-parchment/50 cursor-pointer transition-colors"
                        >
                          <td className="px-4 py-3 text-bark font-medium">
                            <div className="flex items-center gap-2">
                              <span className={`transition-transform text-bark/30 text-xs ${isExpanded ? "rotate-90" : ""}`}>▶</span>
                              {snap.pay_period_label}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right text-bark/70">{totalHrs.toFixed(2)} hrs</td>
                          <td className="px-4 py-3 text-right text-bark/70">{snapMoney(earned)}</td>
                          <td className="px-4 py-3 text-right font-semibold text-terracotta">
                            {snapMoney(snap.amount_paid)}
                            {earlierTotal > 0.005 && (
                              <div className="text-[10px] font-normal text-bark/40">+ {snapMoney(earlierTotal)} sent earlier</div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right text-bark/50 hidden sm:table-cell capitalize">
                            {snap.payment_method ? snap.payment_method.replace(/_/g, " ") : "—"}
                          </td>
                          <td className="px-4 py-3 text-right text-bark/40 text-xs hidden md:table-cell">
                            {new Date(snap.sent_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="border-b border-linen bg-parchment/30">
                            <td colSpan={6} className="px-6 py-4">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                {/* Daily breakdown */}
                                <div>
                                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Daily Breakdown</div>
                                  <table className="w-full text-xs">
                                    <thead>
                                      <tr className="text-bark/40 border-b border-linen">
                                        <th className="text-left pb-1 font-semibold">Date</th>
                                        <th className="text-right pb-1 font-semibold">Hours</th>
                                        <th className="text-right pb-1 font-semibold">Amount</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {Object.entries(snap.by_date)
                                        .map(([date, v]) => [date, normalizeByDateValue(v, snap.pay_rate)] as const)
                                        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
                                        .map(([date, { ms, rate }]) => (
                                          <tr key={date} className="border-b border-linen/40">
                                            <td className="py-1 text-bark/70">{formatDateLabel(date)}</td>
                                            <td className="py-1 text-right text-bark/70">{(ms / 3_600_000).toFixed(2)} hrs</td>
                                            <td className="py-1 text-right text-bark/70">{snapMoney((ms / 3_600_000) * (rate ?? snap.pay_rate))}</td>
                                          </tr>
                                        ))}
                                    </tbody>
                                  </table>
                                </div>

                                {/* Payment details */}
                                <div className="space-y-2">
                                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mb-2">Payment Details</div>
                                  <div className="space-y-1 text-xs text-bark/70">
                                    <div className="flex justify-between">
                                      <span className="text-bark/40">Rate</span>
                                      <span>{formatPayRate(snap.pay_rate, snap.pay_rate_type, snap.currency)}</span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-bark/40">Total Hours</span>
                                      <span>{totalHrs.toFixed(2)} hrs</span>
                                    </div>
                                    {outputTotal > 0 && (
                                      <>
                                        <div className="flex justify-between">
                                          <span className="text-bark/40">Time-based Pay</span>
                                          <span>{snapMoney(snap.gross_pay)}</span>
                                        </div>
                                        <div className="flex justify-between">
                                          <span className="text-bark/40">Output Based Work</span>
                                          <span>{snapMoney(outputTotal)}</span>
                                        </div>
                                      </>
                                    )}
                                    <div className="flex justify-between font-semibold border-t border-linen pt-1 mt-1">
                                      <span>Gross Pay</span>
                                      <span>{snapMoney(earned)}</span>
                                    </div>
                                    {/* What was sent before vs what this paystub paid,
                                        line by line, so the stub reconciles on its own. */}
                                    {earlierPayments.length > 0 && (
                                      <div className="border-t border-linen pt-1 mt-1 space-y-1">
                                        <div className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Sent Earlier</div>
                                        {earlierPayments.map((p, i) => (
                                          <div key={i} className="flex justify-between gap-3">
                                            <span className="text-bark/50">
                                              {p.payment_date
                                                ? new Date(p.payment_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
                                                : "—"}
                                              {p.payment_method && <span className="capitalize"> · {p.payment_method.replace(/_/g, " ")}</span>}
                                              {p.confirmation_number && <span> · {p.confirmation_number}</span>}
                                            </span>
                                            <span>{snapMoney(p.amount)}</span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    <div className="flex justify-between font-semibold text-terracotta border-t border-linen pt-1 mt-1">
                                      <span>{earlierPayments.length > 0 ? "Paid on This Paystub" : "Amount Paid"}</span>
                                      <span>{snapMoney(snap.amount_paid)}</span>
                                    </div>
                                    {creditIn > 0 && (
                                      <div className="flex justify-between">
                                        <span className="text-bark/40">Credit from Previous Overpayment</span>
                                        <span>{snapMoney(creditIn)}</span>
                                      </div>
                                    )}
                                    {carryOut > 0 && (
                                      <div className="flex justify-between">
                                        <span className="text-bark/40">Overpaid · Carried to Next Paystub</span>
                                        <span className="text-sage">{snapMoney(carryOut)}</span>
                                      </div>
                                    )}
                                    {earlierPayments.length > 0 && (
                                      <>
                                        <div className="flex justify-between font-semibold">
                                          <span>Total Paid for Period</span>
                                          <span>{snapMoney(totalPaid)}</span>
                                        </div>
                                        <div className="flex justify-between">
                                          <span className="text-bark/40">{earned - totalPaid < -0.005 ? "Overpaid" : "Remaining"}</span>
                                          <span>{snapMoney(Math.abs(earned - totalPaid))}</span>
                                        </div>
                                      </>
                                    )}
                                    <div className="flex justify-between pt-1">
                                      <span className="text-bark/40">Sent to</span>
                                      <span>{snap.email_sent_to}</span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-bark/40">Sent at</span>
                                      <span>{new Date(snap.sent_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} {new Date(snap.sent_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
                                    </div>
                                  </div>

                                  {/* Payment details — read-only or editable */}
                                  <div className="pt-3 mt-2 border-t border-linen space-y-2">
                                    {editingSnapId === snap.id ? (
                                      <>
                                        {/* Gross Pay (read-only) */}
                                        <div className="flex justify-between text-xs py-1 border-b border-linen">
                                          <span className="text-bark/50">Gross Pay</span>
                                          <span className="font-semibold text-bark">{snapMoney(snap.gross_pay)}</span>
                                        </div>
                                        {/* Additional Amount (editable) */}
                                        <div>
                                          <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Additional Amount ({payCurrencySymbol(snap.currency)})</label>
                                          <input
                                            type="number"
                                            step="0.01"
                                            min="0"
                                            value={getEditValues(snap).additional_amount}
                                            onChange={(e) =>
                                              setEditInputs((prev) => ({
                                                ...prev,
                                                [snap.id]: { ...getEditValues(snap), additional_amount: e.target.value },
                                              }))
                                            }
                                            className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                                          />
                                        </div>
                                        {/* Total (computed, read-only display) */}
                                        <div className="flex justify-between text-xs py-1.5 px-2 rounded-lg bg-parchment border border-linen">
                                          <span className="font-semibold text-bark">Total</span>
                                          <span className="font-bold text-terracotta">
                                            {snapMoney((snap.gross_pay ?? 0) + (parseFloat(getEditValues(snap).additional_amount) || 0))}
                                          </span>
                                        </div>
                                        <div>
                                          <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Payment Method</label>
                                          <select
                                            value={getEditValues(snap).payment_method}
                                            onChange={(e) =>
                                              setEditInputs((prev) => ({
                                                ...prev,
                                                [snap.id]: { ...getEditValues(snap), payment_method: e.target.value },
                                              }))
                                            }
                                            className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                                          >
                                            <option value="gcash">Gcash</option>
                                            <option value="bank_transfer">Bank Transfer</option>
                                            <option value="paypal">Paypal</option>
                                            <option value="check">Check</option>
                                            <option value="zelle">Zelle</option>
                                            <option value="venmo">Venmo</option>
                                            <option value="cash">Cash</option>
                                            <option value="other">Other</option>
                                          </select>
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                          <div>
                                            <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Confirmation #</label>
                                            <input
                                              type="text"
                                              value={getEditValues(snap).confirmation_number}
                                              onChange={(e) =>
                                                setEditInputs((prev) => ({
                                                  ...prev,
                                                  [snap.id]: { ...getEditValues(snap), confirmation_number: e.target.value },
                                                }))
                                              }
                                              className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                                            />
                                          </div>
                                          <div>
                                            <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Payment Date</label>
                                            <input
                                              type="date"
                                              value={getEditValues(snap).payment_date}
                                              onChange={(e) =>
                                                setEditInputs((prev) => ({
                                                  ...prev,
                                                  [snap.id]: { ...getEditValues(snap), payment_date: e.target.value },
                                                }))
                                              }
                                              className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                                            />
                                          </div>
                                        </div>
                                        <div>
                                          <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Processing Fee</label>
                                          <input
                                            type="number"
                                            min="0"
                                            step="0.01"
                                            placeholder="0.00"
                                            value={getEditValues(snap).fee}
                                            onChange={(e) =>
                                              setEditInputs((prev) => ({
                                                ...prev,
                                                [snap.id]: { ...getEditValues(snap), fee: e.target.value },
                                              }))
                                            }
                                            className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30"
                                          />
                                        </div>
                                        <div>
                                          <label className="block text-[10px] font-semibold text-bark/40 uppercase tracking-wide mb-1">Note</label>
                                          <textarea
                                            value={getEditValues(snap).personal_message}
                                            onChange={(e) =>
                                              setEditInputs((prev) => ({
                                                ...prev,
                                                [snap.id]: { ...getEditValues(snap), personal_message: e.target.value },
                                              }))
                                            }
                                            rows={2}
                                            className="w-full border border-linen rounded-lg px-2 py-1.5 text-xs text-bark bg-white focus:outline-none focus:ring-2 focus:ring-terracotta/30 resize-none"
                                          />
                                        </div>
                                        <div className="flex items-center gap-2 pt-1">
                                          <button
                                            onClick={() => handleSaveEdit(snap)}
                                            disabled={savingEditId === snap.id}
                                            className="px-3 py-1.5 rounded-lg bg-terracotta text-white text-xs font-semibold hover:bg-terracotta/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                          >
                                            {savingEditId === snap.id ? "Saving…" : "Save"}
                                          </button>
                                          <button
                                            onClick={() => setEditingSnapId(null)}
                                            disabled={savingEditId === snap.id}
                                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                                          >
                                            Cancel
                                          </button>
                                          {savedEditId === snap.id && (
                                            <span className="text-xs text-green-600 font-medium">✓ Saved</span>
                                          )}
                                        </div>
                                      </>
                                    ) : (
                                      <div className="space-y-1.5">
                                        <div className="flex justify-between text-xs">
                                          <span className="text-bark/50">Payment Method</span>
                                          <span className="text-bark capitalize">{snap.payment_method?.replace(/_/g, " ") || "—"}</span>
                                        </div>
                                        <div className="flex justify-between text-xs">
                                          <span className="text-bark/50">Confirmation #</span>
                                          <span className="text-bark">{snap.confirmation_number || "—"}</span>
                                        </div>
                                        <div className="flex justify-between text-xs">
                                          <span className="text-bark/50">Payment Date</span>
                                          <span className="text-bark">{snap.payment_date ? new Date(snap.payment_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—"}</span>
                                        </div>
                                        {snap.personal_message && (
                                          <div className="flex justify-between text-xs">
                                            <span className="text-bark/50">Note</span>
                                            <span className="text-bark text-right max-w-[60%]">{snap.personal_message}</span>
                                          </div>
                                        )}
                                        <div className="pt-1">
                                          <button
                                            onClick={() => setEditingSnapId(snap.id)}
                                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                                          >
                                            Edit
                                          </button>
                                          {savedEditId === snap.id && (
                                            <span className="ml-2 text-xs text-green-600 font-medium">✓ Saved</span>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {outputItems.length > 0 && (
                                <>
                                  <div className="text-xs font-semibold text-bark/50 uppercase tracking-wide mt-4 mb-2">Output Based Work Paid</div>
                                  <table className="w-full text-xs">
                                    <thead>
                                      <tr className="text-bark/40 border-b border-linen">
                                        <th className="text-left pb-1 font-semibold">First Submitted</th>
                                        <th className="text-left pb-1 font-semibold">Task</th>
                                        <th className="text-left pb-1 font-semibold">Client Memo</th>
                                        <th className="text-right pb-1 font-semibold">Amount</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {outputItems.map((t) => (
                                        <tr key={t.id} className="border-b border-linen/40 align-top">
                                          <td className="py-1.5 pr-2 text-bark/70 whitespace-nowrap">{t.submitted_label ?? <span className="text-bark/30">Not submitted</span>}</td>
                                          <td className="py-1.5 pr-2">
                                            <div className="font-medium text-espresso">{t.task_name}</div>
                                            {t.account && <div className="text-bark/40">{t.account}</div>}
                                          </td>
                                          <td className="py-1.5 pr-2 text-bark/70 whitespace-pre-line">
                                            {t.client_memo || <span className="text-bark/30">—</span>}
                                          </td>
                                          <td className="py-1.5 text-right text-bark/70">{snapMoney(t.amount)}</td>
                                        </tr>
                                      ))}
                                      <tr className="font-semibold text-bark">
                                        <td className="pt-1" colSpan={3}>{outputItems.length} task{outputItems.length === 1 ? "" : "s"}</td>
                                        <td className="pt-1 text-right">{snapMoney(outputTotal)}</td>
                                      </tr>
                                    </tbody>
                                  </table>
                                </>
                              )}

                              {/* Action buttons */}
                              <div className="mt-4 pt-4 border-t border-linen flex flex-wrap items-center gap-3">
                                {resendSuccessId === snap.id ? (
                                  <span className="text-xs text-sage-600 font-semibold text-green-700">✓ Resent to {snap.email_sent_to}</span>
                                ) : (
                                  <button
                                    onClick={() => handleResend(snap)}
                                    disabled={resendingId === snap.id}
                                    className="px-3 py-1.5 rounded-lg border border-linen bg-white text-xs font-semibold text-bark hover:bg-parchment disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                  >
                                    {resendingId === snap.id ? "Resending…" : "↩ Resend Email"}
                                  </button>
                                )}
                                <a
                                  href={`/api/paystub/print?id=${snap.id}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-3 py-1.5 rounded-lg border border-linen bg-white text-xs font-semibold text-bark hover:bg-parchment transition-colors"
                                >
                                  ↓ Download PDF
                                </a>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
