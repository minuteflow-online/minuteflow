"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/* ── Types ───────────────────────────────────────────────── */

interface Invoice {
  id: string;
  invoice_number: string;
  from_name: string;
  from_phone: string | null;
  from_email: string | null;
  to_name: string;
  to_contact: string | null;
  to_email: string | null;
  to_phone: string | null;
  to_address: string | null;
  account_name: string | null;
  service_type: string | null;
  issue_date: string;
  due_date: string | null;
  subtotal: number;
  adjustment_amount: number | null;
  total: number;
  amount_paid: number | null;
  currency: string;
  notes: string | null;
  payment_link: string | null;
  payment_info: string | null;
  status: string;
  rate_amount: number | null;
  hours_not_billed: number | null;
  hours_not_billed_label: string | null;
  previous_balance: number | null;
  previous_balance_note: string | null;
  invoice_type?: string | null;
  custom_line_items?: string | null;
  period_start: string | null;
  period_end: string | null;
  allow_custom_amount?: boolean | null;
  payment_schedule?: Array<{ label: string; amount_type: "percentage" | "fixed"; value: number; due_date?: string }> | null;
  share_token?: string | null;
  dba?: string | null;
  amount_due?: number | null;
}

interface LineItem {
  description: string;
  va_name: string | null;
  quantity: number;
  unit_price: number;
  amount: number;
  project: string | null;
  account_name: string | null;
  client_memo: string | null;
  service_date: string | null;
  expense_id: number | null;
  sort_order: number;
}

interface OrgSettings {
  registered_business_name: string | null;
  dba: string | null;
  timezone: string | null;
}

type Tab = "summary" | "expenses" | "tasks" | "deliverables" | "time";

const ALL_TABS: { id: Tab; label: string; icon?: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "expenses", label: "Reimbursables" },
  { id: "tasks", label: "Task Summary" },
  { id: "deliverables", label: "Deliverables" },
  { id: "time", label: "Time Allocation", icon: "⏱" },
];

/* ── Helpers ─────────────────────────────────────────────── */

function formatCurrency(amount: number, currency = "USD") {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}

function fmtHours(h: number): string {
  const hrs = Math.floor(h);
  const mins = Math.round((h - hrs) * 60);
  return mins > 0 ? `${hrs} hrs ${mins} mins` : `${hrs} hrs`;
}

function statusLabel(s: string) {
  const map: Record<string, string> = {
    draft: "Draft",
    ready_to_send: "Ready to Send",
    sent: "Sent",
    paid: "Paid",
    overdue: "Overdue",
  };
  return map[s] || s;
}

function statusColor(s: string) {
  const map: Record<string, string> = {
    draft: "#9e9080",
    ready_to_send: "#6b8fc4",
    sent: "#5a4000",
    paid: "#2d6a4f",
    overdue: "#c0704e",
  };
  return map[s] || "#9e9080";
}

/* ── Public invoice fetch (client-side via API route) ─────── */

export default function InvoiceViewClient({ token }: { token: string }) {
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [orgSettings, setOrgSettings] = useState<OrgSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("summary");
  const [openExpenseNoteIdx, setOpenExpenseNoteIdx] = useState<number | null>(null);
  const [showPrevBalNote, setShowPrevBalNote] = useState(false);

  const activeTabRef = useRef<Tab>("summary");
  const timeTabStartRef = useRef<number | null>(null);

  useEffect(() => {
    if (!token) return;
    fetch(`/api/invoices/public/${token}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) {
          setError(data.error);
        } else {
          setInvoice(data.invoice);
          setLineItems(data.lineItems ?? []);
          setOrgSettings(data.orgSettings ?? null);
        }
        setLoading(false);
      })
      .catch(() => {
        setError("Failed to load invoice.");
        setLoading(false);
      });
  }, [token]);

  /* ── Tab time tracking ─────────────────────────────────── */

  const logTimeAllocationDuration = useCallback(() => {
    if (activeTabRef.current !== "time" || timeTabStartRef.current === null) return;
    const duration = Math.round((Date.now() - timeTabStartRef.current) / 1000);
    timeTabStartRef.current = null;
    if (duration < 1) return;
    try {
      navigator.sendBeacon(
        `/api/invoices/public/${token}/tab-view`,
        new Blob([JSON.stringify({ tab_name: "time_allocation", duration_seconds: duration })], {
          type: "application/json",
        })
      );
    } catch {
      // silently fail — tracking is non-critical
    }
  }, [token]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        logTimeAllocationDuration();
        if (activeTabRef.current === "time") {
          timeTabStartRef.current = Date.now();
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      logTimeAllocationDuration();
    };
  }, [logTimeAllocationDuration]);

  const handleTabClick = (tab: Tab) => {
    if (activeTabRef.current === "time" && tab !== "time") {
      logTimeAllocationDuration();
    }
    if (tab === "time" && activeTabRef.current !== "time") {
      timeTabStartRef.current = Date.now();
    }
    activeTabRef.current = tab;
    setActiveTab(tab);
  };

  /* ── Loading / Error states ──────────────────────────── */

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f5f0e8]">
        <div className="text-[#6b5e52]">Loading invoice…</div>
      </div>
    );
  }

  if (error || !invoice) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f5f0e8]">
        <div className="rounded-xl bg-white p-8 text-center shadow-sm">
          <div className="text-[18px] font-bold text-espresso mb-2">Invoice Not Found</div>
          <div className="text-[13px] text-[#6b5e52]">{error || "This link may have expired or the invoice no longer exists."}</div>
        </div>
      </div>
    );
  }

  /* ── Computed values ─────────────────────────────────── */

  const isCustomInvoice = invoice.invoice_type === "custom";
  const hasExpenses = lineItems.some((li) => li.expense_id);
  // Reimbursables get their own tab rather than a block under the Summary
  // breakdown, but only on invoices that actually carry expenses.
  const TABS = isCustomInvoice
    ? ALL_TABS.filter((t) => t.id === "summary")
    : ALL_TABS.filter((t) => t.id !== "expenses" || hasExpenses);

  // Separate time entries from expense line items
  const timeItems = lineItems.filter((li) => !li.expense_id);

  // Detailed Time Allocation is itemized: one row per entry, no summing.
  // Every minute figure on this table has to be findable in the invoice's
  // own line items — a merged row shows a number that appears nowhere in the
  // source list, which is unreadable next to the builder and drops the memos
  // of every entry but the first.

  // custom_line_items can come back as a non-empty JSON string, an empty
  // JSONB array ("[]"), or null depending on how the invoice was created —
  // guard the parse so a non-string value doesn't crash the whole page.
  let customLineItems: Array<{ description: string; amount: number }> = [];
  if (typeof invoice.custom_line_items === "string" && invoice.custom_line_items.trim()) {
    try {
      customLineItems = JSON.parse(invoice.custom_line_items);
    } catch {
      customLineItems = [];
    }
  }

  const grossHours = timeItems.reduce((s, li) => s + Number(li.quantity), 0);
  const notBilledHours = Number(invoice.hours_not_billed || 0);
  const totalHours = grossHours - notBilledHours;
  const adjustment = Number(invoice.adjustment_amount || 0);
  const prevBalance = Number(invoice.previous_balance || 0);
  const timezone = orgSettings?.timezone || "UTC";
  const orgRegisteredName = orgSettings?.registered_business_name || null;
  const orgDba = invoice?.dba || orgSettings?.dba || null;

  // Smart display: only show Final Amount if there's an adjustment
  const hasAdjustment = adjustment > 0;
  // Current balance: invoice total + any previous unpaid balance
  const currentBalance = Number(invoice.total) + prevBalance;
  // What the client has already paid, and what that leaves. This page used to
  // show the invoice amount as the balance due no matter how much had been
  // paid, so a part-paid invoice asked for the full sum a second time.
  const amountPaid = Number(invoice.amount_paid || 0);
  const remainingBalance = Math.round((currentBalance - amountPaid) * 100) / 100;

  // Header amount label + value — mirrors the email logic
  const hasSchedule = invoice.payment_schedule && invoice.payment_schedule.length > 0;
  let headerAmountLabel: string;
  let headerAmount: number;
  if (prevBalance !== 0 || amountPaid > 0) {
    // previous_balance carries in either direction: money still owed from an
    // earlier invoice, or a credit from one they overpaid. A credit bigger than
    // this month's work leaves nothing due and the remainder rolls on again.
    headerAmountLabel = remainingBalance < 0 ? "Credit Balance" : "Balance Due";
    headerAmount = Math.abs(remainingBalance);
  } else if (hasSchedule) {
    const firstItem = invoice.payment_schedule![0];
    headerAmountLabel = firstItem.label || "Amount Due";
    headerAmount = firstItem.amount_type === "percentage"
      ? Math.round((firstItem.value / 100) * Number(invoice.total) * 100) / 100
      : firstItem.value;
  } else {
    headerAmountLabel = "Invoice Amount";
    headerAmount = Number(invoice.total);
  }

  const issueDateFmt = new Date(invoice.issue_date + "T12:00:00Z").toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: timezone,
  });

  // Task summary (exclude expense items)
  const taskMap: Record<string, number> = {};
  timeItems.forEach((li) => {
    const k = li.description || "Other";
    taskMap[k] = (taskMap[k] || 0) + Number(li.quantity);
  });
  const taskSummary = Object.entries(taskMap).sort((a, b) => b[1] - a[1]);

  // Project summary (exclude expense items)
  const projMap: Record<string, number> = {};
  timeItems.forEach((li) => {
    const k = li.project || li.account_name || "Unassigned";
    projMap[k] = (projMap[k] || 0) + Number(li.quantity);
  });
  const projSummary = Object.entries(projMap).sort((a, b) => b[1] - a[1]);

  const hasPaymentInfo = invoice.payment_link || invoice.payment_info;

  /* ── Render ──────────────────────────────────────────── */

  return (
    <div className="min-h-screen bg-[#f5f0e8] py-8 px-4 font-sans">
      <div className="max-w-3xl mx-auto">

        {/* Print / Download button */}
        <div className="mb-4 flex justify-end print:hidden">
          <button
            onClick={() => window.print()}
            className="rounded-lg bg-[#2d3a4a] text-white text-[13px] font-bold px-5 py-2.5 hover:opacity-90 transition-opacity cursor-pointer"
          >
            Download / Print PDF
          </button>
        </div>

        {/* ── Yellow Header — 3 columns (stacked on mobile) ── */}
        <div className="rounded-t-xl bg-[#f5c842] px-6 py-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-0">

            {/* Col 1: Client Info */}
            <div className="flex flex-col sm:pr-5 pb-4 sm:pb-0 border-b sm:border-b-0 border-[#c9a820]">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5a4000] mb-1">BILL TO:</div>
              {invoice.account_name && (
                <div className="text-[18px] font-extrabold text-[#2d1a00] leading-tight mb-0.5">{invoice.account_name}</div>
              )}
              <div className={`font-extrabold text-[#2d1a00] leading-tight mb-1 ${invoice.account_name ? "text-[13px]" : "text-[18px]"}`}>
                {invoice.to_name}
              </div>
              {invoice.to_contact && <div className="text-[11px] text-[#5a4000]">{invoice.to_contact}</div>}
              {invoice.to_email && <div className="text-[11px] text-[#5a4000]">{invoice.to_email}</div>}
              {invoice.to_phone && <div className="text-[11px] text-[#5a4000]">{invoice.to_phone}</div>}
              {invoice.to_address && <div className="text-[10px] text-[#5a4000] mt-0.5">{invoice.to_address}</div>}
              <div className="mt-3">
                {hasSchedule ? (
                  <>
                    <div className="text-[9px] font-semibold uppercase tracking-wide text-[#5a4000] mb-1">Payment Schedule</div>
                    <div className="flex flex-col gap-1">
                      {invoice.payment_schedule!.map((item, i) => {
                        const amt = item.amount_type === "percentage"
                          ? Math.round((item.value / 100) * Number(invoice.total) * 100) / 100
                          : item.value;
                        return (
                          <div key={i} className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-[#1a5c3a]">
                              {item.label || `Installment ${i + 1}`}
                              {item.due_date && (
                                <span className="ml-1.5 text-[10px] font-normal text-[#5a4000]">
                                  Due {new Date(item.due_date + "T12:00:00Z").toLocaleDateString("en-US", {
                                    month: "short", day: "numeric", year: "numeric", timeZone: timezone,
                                  })}
                                </span>
                              )}
                            </span>
                            <span className="text-[13px] font-extrabold text-[#1a5c3a]">{formatCurrency(amt, invoice.currency)}</span>
                          </div>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-[9px] font-semibold uppercase tracking-wide text-[#5a4000]">{headerAmountLabel}</div>
                    <div className="text-[22px] font-extrabold text-[#2d1a00]">
                      {formatCurrency(headerAmount, invoice.currency)}
                    </div>
                  </>
                )}
                {invoice.service_type && (
                  <div className="text-[12px] font-semibold text-[#5a4000] mt-1">{invoice.service_type}</div>
                )}
                <div className="mt-2">
                  <div className="text-[9px] font-bold uppercase tracking-wider text-[#5a4000]">Invoice Date</div>
                  <div className="text-[18px] font-extrabold text-[#2d1a00]">
                    {invoice.period_start && invoice.period_end
                      ? `${new Date(invoice.period_start + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric" })} – ${new Date(invoice.period_end + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                      : issueDateFmt}
                  </div>
                </div>
              </div>
            </div>

            {/* Col 2: Invoice From */}
            <div className="flex flex-col border-x-0 sm:border-x border-[#c9a820] sm:px-5 py-4 sm:py-0 border-b sm:border-b-0">
              <div className="text-[9px] font-bold uppercase tracking-widest text-[#5a4000] mb-1">INVOICE FROM:</div>
              <div className="text-[14px] font-bold text-[#2d1a00]">{invoice.from_name}</div>
              {orgRegisteredName && <div className="text-[12px] font-semibold text-[#2d1a00] mt-1">{orgRegisteredName}</div>}
              {orgDba && <div className="text-[11px] text-[#5a4000] mt-0.5">DBA: {orgDba}</div>}
              {invoice.from_phone && <div className="text-[11px] text-[#5a4000] mt-0.5">{invoice.from_phone}</div>}
              {invoice.from_email && <div className="text-[11px] text-[#5a4000] mt-0.5">{invoice.from_email}</div>}
              <div className="mt-3">
                <div className="text-[11px] font-bold text-[#2d1a00]">#{invoice.invoice_number}</div>
                {invoice.due_date && (
                  <div className="text-[10px] text-[#5a4000] mt-0.5">
                    Due: {new Date(invoice.due_date + "T12:00:00Z").toLocaleDateString("en-US", {
                      month: "short", day: "numeric", year: "numeric", timeZone: timezone,
                    })}
                  </div>
                )}
                <div className="mt-1">
                  <span className="text-[9px] font-bold uppercase" style={{ color: statusColor(invoice.status) }}>
                    {statusLabel(invoice.status)}
                  </span>
                </div>
              </div>
            </div>

            {/* Col 3: Payment Methods */}
            <div className="flex flex-col items-start sm:items-end text-left sm:text-right sm:pl-5 pt-4 sm:pt-0">
              <div className="text-[9px] font-bold uppercase tracking-widest text-[#5a4000] mb-2">HOW TO PAY</div>
              {invoice.payment_info && (
                <div className="text-[11px] text-[#5a4000] whitespace-pre-line mb-2">{invoice.payment_info}</div>
              )}
              {/* Payment buttons — shown for all unpaid invoices */}
              {invoice.status !== "paid" && invoice.status !== "cancelled" && (
                <div className="mt-1 flex flex-col gap-2 items-start sm:items-end">
                  <a
                    href={`/invoice/pay/${token}?mode=full`}
                    className="inline-block bg-[#2d6a4f] text-white text-[12px] font-bold px-4 py-1.5 rounded hover:opacity-90 transition-opacity"
                  >
                    Pay with Card
                  </a>
                  <a
                    href={`/invoice/pay/${token}?method=ach`}
                    className="inline-block bg-[#2d3a4a] text-white text-[12px] font-bold px-4 py-1.5 rounded hover:opacity-90 transition-opacity"
                  >
                    🏦 Pay with Bank Transfer
                  </a>
                  {invoice.payment_schedule && invoice.payment_schedule.length > 0 && (
                    <a
                      href={`/invoice/pay/${token}?mode=split`}
                      className="inline-block bg-[#2d6a4f] text-white text-[12px] font-bold px-4 py-1.5 rounded hover:opacity-90 transition-opacity"
                    >
                      Split Payment Option
                    </a>
                  )}
                  <div className="text-[9px] text-[#5a4000]">Card 3% fee · Bank transfer 1% fee · Secured by Square</div>
                </div>
              )}
              {/* Legacy manual payment link (shown if a manual payment link is set and invoice is unpaid) */}
              {invoice.payment_link && invoice.status !== "paid" && invoice.status !== "cancelled" && (
                <div className="mt-1">
                  <a
                    href={invoice.payment_link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-block bg-[#2d1a00] text-[#f5c842] text-[12px] font-bold px-4 py-1.5 rounded hover:opacity-90 transition-opacity"
                  >
                    Pay Online
                  </a>
                  <div className="text-[9px] text-[#5a4000] mt-1">Card processing fee applies</div>
                </div>
              )}
              {!hasPaymentInfo && !(invoice.payment_schedule && invoice.payment_schedule.length > 0) && (
                <div className="text-[11px] text-[#7a6040] italic">Contact us for payment options</div>
              )}
            </div>
          </div>
        </div>

        {/* ── Tab Navigation ── */}
        <div className="bg-white border-x border-t border-[#e8e0d4] print:hidden">
          <div className="flex">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                onClick={() => handleTabClick(tab.id)}
                className={`flex-1 py-3 px-1 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer ${
                  activeTab === tab.id
                    ? "border-[#2d3a4a] text-[#2d3a4a] bg-white"
                    : "border-transparent text-[#9e9080] hover:text-[#6b5e52] bg-[#faf6f0]"
                }`}
              >
                {tab.label}
                {tab.icon && <span className="ml-1 text-[9px]">{tab.icon}</span>}
              </button>
            ))}
          </div>
        </div>

        {/* ── Tab: Summary ── */}
        <div className={`invoice-tab-section ${activeTab === "summary" ? "" : "hidden"}`}>
            {/* Financial Breakdown — responsive grid, only filled fields */}
            <div className="bg-white border-x border-[#e8e0d4] px-6 py-4">
              <div className="text-[10px] font-bold uppercase tracking-widest text-[#6b5e52] mb-3">Invoice Financial Breakdown</div>
              {(() => {
                type BItem = { label: string; value: string; accent?: boolean; tooltip?: string };
                const reimbTotal = lineItems.filter((li) => li.expense_id).reduce((s, li) => s + Number(li.amount), 0);

                // Hours cells — only non-empty values
                const hoursItems: BItem[] = [];
                if (!isCustomInvoice) {
                  if (invoice.rate_amount != null) {
                    hoursItems.push({ label: "Rate per hr", value: `${formatCurrency(invoice.rate_amount, invoice.currency)}/hr` });
                  }
                  if (notBilledHours > 0) {
                    hoursItems.push({ label: "Gross Hours", value: grossHours.toFixed(2) });
                    hoursItems.push({ label: invoice.hours_not_billed_label || "Unbilled Hours", value: notBilledHours.toFixed(2) });
                  }
                  hoursItems.push({ label: "Hours Billed", value: totalHours.toFixed(2) });
                }

                // Money cells — only non-empty values
                const moneyItems: BItem[] = [
                  { label: "Billing Month's Total", value: formatCurrency(Number(invoice.subtotal) - reimbTotal, invoice.currency) },
                  ...(reimbTotal > 0 ? [{ label: "Reimbursable Expenses", value: formatCurrency(reimbTotal, invoice.currency) }] : []),
                  ...(hasAdjustment ? [
                    { label: "Savings", value: `− ${formatCurrency(adjustment)}` },
                    { label: "Current Month's Amount", value: formatCurrency(Number(invoice.total), invoice.currency), accent: true },
                  ] : []),
                  ...(prevBalance > 0 ? [{ label: "Previous Balance", value: formatCurrency(prevBalance, invoice.currency), tooltip: invoice.previous_balance_note || "Balance carried over from a previous invoice" }] : []),
                  ...(prevBalance < 0 ? [{ label: "Credit Applied", value: `− ${formatCurrency(Math.abs(prevBalance), invoice.currency)}`, tooltip: invoice.previous_balance_note || "Credit carried over from an invoice you overpaid" }] : []),
                  ...(amountPaid > 0 ? [{ label: "Amount Paid", value: `− ${formatCurrency(amountPaid, invoice.currency)}`, tooltip: "Payments already received against this invoice" }] : []),
                ];

                const renderGrid = (items: BItem[]) => (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 mb-3">
                    {items.map(({ label, value, accent, tooltip }) => (
                      <div key={label} className="rounded-lg border border-[#e8e0d4] bg-[#faf6f0] p-3 text-center">
                        <div className="text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52] flex items-center justify-center gap-1">
                          {label}
                          {tooltip && (
                            <span className="relative inline-block flex-shrink-0">
                              <button
                                onClick={() => setShowPrevBalNote((v) => !v)}
                                className="w-3.5 h-3.5 rounded-full bg-[#e8d8a0] text-[#8a6a10] text-[8px] font-bold inline-flex items-center justify-center hover:bg-[#d4c070] cursor-pointer leading-none"
                              >?</button>
                              {showPrevBalNote && (
                                <div className="absolute z-20 left-4 top-0 bg-white border border-[#e8d8a0] rounded-lg shadow-lg p-2.5 text-[11px] text-[#3d2b1f] w-52 whitespace-pre-wrap text-left">
                                  {tooltip}
                                </div>
                              )}
                            </span>
                          )}
                        </div>
                        <div className={`text-[14px] font-bold mt-1 ${accent ? "text-[#c0704e]" : "text-[#3d2b1f]"}`}>{value}</div>
                      </div>
                    ))}
                  </div>
                );

                return (
                  <>
                    {hoursItems.length > 0 && renderGrid(hoursItems)}
                    {moneyItems.length > 1 && renderGrid(moneyItems)}
                    {remainingBalance < 0 ? (
                      /* Paid more than the bill, or a credit larger than this
                         month's work: nothing is due and the rest carries on. */
                      <div className="rounded-lg border-2 border-[#6b8f71] bg-[#f4f9f5] p-3 text-center">
                        <div className="text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52]">Credit Carried Forward</div>
                        <div className="text-[20px] font-extrabold text-[#6b8f71] mt-1">{formatCurrency(Math.abs(remainingBalance), invoice.currency)}</div>
                        <div className="text-[10px] text-[#6b5e52] mt-1">Nothing due this month</div>
                      </div>
                    ) : remainingBalance < 0.01 && amountPaid > 0 ? (
                      <div className="rounded-lg border-2 border-[#6b8f71] bg-[#f4f9f5] p-3 text-center">
                        <div className="text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52]">Paid in Full</div>
                        <div className="text-[20px] font-extrabold text-[#6b8f71] mt-1">{formatCurrency(0, invoice.currency)}</div>
                        <div className="text-[10px] text-[#6b5e52] mt-1">Thank you</div>
                      </div>
                    ) : (
                      <div className="rounded-lg border-2 border-[#c0704e] bg-[#fff8f5] p-3 text-center">
                        <div className="text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52]">
                          {amountPaid > 0 ? "Remaining Balance" : "Final Balance Due"}
                        </div>
                        <div className="text-[20px] font-extrabold text-[#c0704e] mt-1">{formatCurrency(remainingBalance, invoice.currency)}</div>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Manual/custom line items — shown on any invoice type that has them */}
            {customLineItems.length > 0 && (
              <div className="bg-white border-x border-[#e8e0d4] px-6 py-4">
                <h3 className="mb-3 font-semibold text-espresso">Invoice Items</h3>
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="border-b border-sand text-[11px] font-semibold uppercase text-bark">
                      <th className="pb-2 text-left">Description</th>
                      <th className="pb-2 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customLineItems.map((item, i) => (
                      <tr key={i} className="border-b border-parchment">
                        <td className="py-2 text-bark">{item.description}</td>
                        <td className="py-2 text-right font-medium text-espresso">${item.amount.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Notes */}
            {invoice.notes && (
              <div className="bg-white border-x border-[#e8e0d4] px-8 py-4">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[#6b5e52] mb-2">Notes</div>
                <div className="text-[13px] text-[#3d2b1f] whitespace-pre-line">{invoice.notes}</div>
              </div>
            )}

            {/* Bottom border */}
            <div className="bg-white border-x border-b border-[#e8e0d4] rounded-b-xl h-4" />
        </div>

        {/* ── Tab: Reimbursables ── */}
        {hasExpenses && (
          <div className={`invoice-tab-section ${activeTab === "expenses" ? "" : "hidden"}`}>
            <div className="bg-white border-x border-b border-[#e8e0d4] rounded-b-xl px-6 py-5">
              <div className="text-[10px] font-bold uppercase tracking-widest text-[#8a6a10] mb-3">Reimbursable Expenses</div>
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="border-b border-[#f0e8d0] text-[10px] font-semibold uppercase tracking-wider text-[#8a6a10]">
                    <th className="pb-2 text-left px-1">Date</th>
                    <th className="pb-2 text-left px-2">Description</th>
                    <th className="pb-2 text-right px-1">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {lineItems.filter((li) => li.expense_id).map((li, i) => (
                    <tr key={i} className="border-b border-[#faf6f0] last:border-0">
                      <td className="py-2 px-1 text-[#6b5e52] text-[11px] whitespace-nowrap">{li.service_date || "—"}</td>
                      <td className="py-2 px-2 text-[#3d2b1f]">
                        <span className="flex items-center gap-1">
                          {li.description}
                          {li.client_memo && (
                            <span className="relative inline-block flex-shrink-0">
                              <button
                                onClick={() => setOpenExpenseNoteIdx(openExpenseNoteIdx === i ? null : i)}
                                className="w-4 h-4 rounded-full bg-[#e8d8a0] text-[#8a6a10] text-[9px] font-bold inline-flex items-center justify-center hover:bg-[#d4c070] cursor-pointer leading-none"
                              >?</button>
                              {openExpenseNoteIdx === i && (
                                <div className="absolute z-20 left-5 top-0 bg-white border border-[#e8d8a0] rounded-lg shadow-lg p-2.5 text-[11px] text-[#3d2b1f] w-52 whitespace-pre-wrap">
                                  {li.client_memo}
                                </div>
                              )}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-2 px-1 text-right font-semibold text-[#3d2b1f]">{formatCurrency(Number(li.amount), invoice.currency)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-[#e8d8a0]">
                    <td colSpan={2} className="pt-2 px-1 text-[10px] font-semibold uppercase tracking-wide text-[#8a6a10]">Total Reimbursable</td>
                    <td className="pt-2 px-1 text-right font-bold text-[#3d2b1f]">
                      {formatCurrency(lineItems.filter((li) => li.expense_id).reduce((s, li) => s + Number(li.amount), 0), invoice.currency)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}

        {/* ── Tab: Task Summary ── */}
        <div className={`invoice-tab-section ${activeTab === "tasks" ? "" : "hidden"}`}>
          <div className="bg-[#2d3a4a] border-x border-b border-[#1a2535] rounded-b-xl px-8 py-6">
            <div className="text-[10px] font-bold uppercase tracking-widest text-[#f5c842] mb-4">Task Summary</div>
            <div className="space-y-2">
              {taskSummary.map(([task, hrs]) => (
                <div key={task} className="flex justify-between gap-4 border-b border-[#3d4f62] pb-2 last:border-0 last:pb-0">
                  <span className="text-[13px] text-[#e8e0d4]">{task}</span>
                  <span className="text-[13px] font-semibold text-white whitespace-nowrap">{fmtHours(hrs)}</span>
                </div>
              ))}
            </div>
            <div className="mt-4 pt-3 border-t border-[#3d4f62] flex justify-between">
              <span className="text-[11px] font-semibold text-[#a8b8c8] uppercase tracking-wide">Total Billed</span>
              <span className="text-[14px] font-bold text-[#f5c842]">{fmtHours(totalHours)}</span>
            </div>
          </div>
        </div>

        {/* ── Tab: Deliverables ── */}
        <div className={`invoice-tab-section ${activeTab === "deliverables" ? "" : "hidden"}`}>
          <div className="bg-[#1e2a38] border-x border-b border-[#1a2535] rounded-b-xl px-8 py-6">
            <div className="text-[10px] font-bold uppercase tracking-widest text-[#f5c842] mb-4">Deliverables / Objectives</div>
            <div className="space-y-2">
              {projSummary.map(([proj, hrs]) => (
                <div key={proj} className="flex justify-between gap-4 border-b border-[#2d3a4a] pb-2 last:border-0 last:pb-0">
                  <span className="text-[13px] text-[#e8e0d4]">{proj}</span>
                  <span className="text-[13px] font-semibold text-white whitespace-nowrap">{fmtHours(hrs)}</span>
                </div>
              ))}
            </div>
            <div className="mt-4 pt-3 border-t border-[#2d3a4a] flex justify-between">
              <span className="text-[11px] font-semibold text-[#a8b8c8] uppercase tracking-wide">Total Billed</span>
              <span className="text-[14px] font-bold text-[#f5c842]">{fmtHours(totalHours)}</span>
            </div>
          </div>
        </div>

        {/* ── Tab: Time Allocation ── */}
        <div className={`invoice-tab-section ${activeTab === "time" ? "" : "hidden"}`}>
            <div className="bg-[#faf6f0] border-x border-[#e8e0d4] px-6 py-3">
              <div className="flex items-center justify-between">
                <div className="text-[10px] font-bold uppercase tracking-widest text-[#6b5e52]">Detailed Time Allocation</div>
                <div className="text-[10px] text-[#9e9080]">{timeItems.length} entries · {fmtHours(grossHours)} gross</div>
              </div>
            </div>
            <div className="bg-white border-x border-b border-[#e8e0d4] rounded-b-xl overflow-hidden">
              <table className="w-full border-collapse">
                <thead>
                  <tr className="bg-[#faf6f0]">
                    <th className="px-3 py-2 text-right text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52] border-b border-[#e8e0d4] whitespace-nowrap">Mins</th>
                    <th className="px-3 py-2 text-left text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52] border-b border-[#e8e0d4]">Task</th>
                    <th className="px-3 py-2 text-left text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52] border-b border-[#e8e0d4]">Deliverable</th>
                    <th className="px-3 py-2 text-left text-[9px] font-semibold uppercase tracking-wide text-[#6b5e52] border-b border-[#e8e0d4]">Memo</th>
                  </tr>
                </thead>
                <tbody>
                  {timeItems.map((li, i) => (
                    <tr key={i} className={i % 2 === 0 ? "bg-white" : "bg-[#fafaf8]"}>
                      <td className="px-3 py-1.5 text-right text-[11px] font-semibold text-[#3d2b1f] border-b border-[#e8e0d4]">{Math.round(Number(li.quantity) * 60)}</td>
                      <td className="px-3 py-1.5 text-[11px] text-[#3d2b1f] border-b border-[#e8e0d4]">{li.description}</td>
                      <td className="px-3 py-1.5 text-[11px] text-[#6b5e52] border-b border-[#e8e0d4]">{li.project || li.account_name || "—"}</td>
                      <td className="px-3 py-1.5 text-[10px] text-[#6b5e52] border-b border-[#e8e0d4]">{li.client_memo || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
        </div>

        {/* Footer */}
        <div className="py-6 text-center">
          <div className="text-[11px] text-[#9e9080]">Sent by {invoice.from_name} · MinuteFlow</div>
        </div>

      </div>

      {/* Print styles */}
      <style>{`
        @media print {
          body { background: white !important; }
          .print\\:hidden { display: none !important; }
          .invoice-tab-section { display: block !important; }
        }
      `}</style>
    </div>
  );
}
