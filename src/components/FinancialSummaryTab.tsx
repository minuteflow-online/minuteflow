"use client";

import { useEffect, useState, useCallback, useMemo, Fragment } from "react";
import { createClient } from "@/lib/supabase/client";
import CSVUploadModal from "@/components/CSVUploadModal";
import { computeHourlyGross, formatPayMoney, normalizePayCurrency, parsePhpPerUsd, toUsd, type PayRateHistoryRow } from "@/lib/payroll";
import { isPayrollEligible } from "@/lib/payrollHours";
import { grandTotal } from "@/lib/invoiceBalance";
import { shiftHoursFromProfile, vaBudgetType, hourlyRateFromProfile } from "@/lib/budget";
import { shownInFilters } from "@/lib/filterVisibility";
import { withPayRates } from "@/lib/profilePayRate";


/* ── Types ──────────────────────────────────────────────── */

interface AccountRow {
  id: number;
  name: string;
  active: boolean;
  billing_rate: number | null;
}

interface AccountMapping {
  account_id: number;
  client_id: number;
  clients: { id: number; name: string } | null;
}

interface ProfileRow {
  id: string;
  full_name: string;
  hidden_from_filters?: boolean | null;
  pay_rate: number;
  pay_rate_type: "hourly" | "daily" | "monthly" | "per_task";
  // Pay amounts on this row are converted to USD at load (see fetchData);
  // pay_currency says what they were stored in.
  pay_currency: string | null;
  /** pay_rate before conversion, in pay_currency — set only on converted rows. */
  native_pay_rate?: number;
  role: string;
  is_active: boolean;
  position?: string;
  // Budget/shift config (from team management overview)
  shift_hours: number | null;
  shift_start: string | null;
  shift_end: string | null;
  daily_budget_limit: number | null;
  weekly_budget_limit: number | null;
  monthly_budget_limit: number | null;
}

interface LogRow {
  id: number;
  user_id: string;
  full_name: string;
  task_name: string;
  category: string;
  account: string | null;
  client_name: string | null;
  start_time: string;
  end_time: string | null;
  duration_ms: number;
  billable: boolean;
  form_fill_ms: number;
  billing_type: "hourly" | "fixed";
  task_rate: number | null;
  session_date: string | null;
}

interface VaFixedAssignment {
  va_id: string;
  task_name: string;
  account: string | null;
  project_name: string | null;
  rate: number;
  task_library_id: number;
  status: "not_started" | "submitted" | "revision_needed" | "approved";
}

interface CustomPaystubItem {
  label: string;
  rate: number;
  quantity: number;
  amount: number;
}

interface VaPaymentRow {
  id: number;
  va_id: string;
  amount: number;
  payment_date: string;
  payment_method: string;
  confirmation_number: string | null;
  period_start: string | null;
  period_end: string | null;
  notes: string | null;
  /** The VA's pay currency when this was paid; amount is in it. */
  currency: string | null;
  /** Pesos per $1 this payment was made at (PHP only). */
  exchange_rate: number | null;
  /** amount in dollars — what every Financials total uses. 0 when a peso
   *  payment has no usable rate (flagged, not guessed). */
  amount_usd: number;
}

interface ClientPaymentRow {
  id: number;
  account: string;
  client_name: string | null;
  amount: number;
  payment_date: string;
  payment_method: string;
  confirmation_number: string | null;
  notes: string | null;
  // "invoice": a real payment on a real invoice (invoice_payments) — edit or
  // delete it from the Invoices page, not here, since that's what keeps the
  // invoice's own amount_paid/status correct. "manual": a standalone entry
  // logged directly here (cash, misc income with no invoice) — those can be
  // deleted from this tab same as always.
  source: "invoice" | "manual";
}

interface ExpenseRow {
  id: number;
  account: string | null;
  description: string;
  amount: number;
  expense_date: string;
  category: string;
  is_reimbursable: boolean;
  reimbursed: boolean;
  notes: string | null;
  settled_date: string | null;
  date_recorded: string | null;
  date_billed: string | null;
  is_recurring: boolean;
  recurrence_end_date: string | null;
}

/* ── Constants ──────────────────────────────────────────── */

const UNPAID_CATEGORIES = ["Personal"];
const VIRTUAL_CONCIERGE = "Virtual Concierge";

// Categories where time is billed to Virtual Concierge (internal overhead)
const VC_BILLED_CATEGORIES = ["Break", "Planning", "Sorting Tasks", "Sorting"];

const PAYMENT_METHODS = [
  { value: "gcash", label: "GCash" },
  { value: "bank_deposit", label: "Bank Deposit" },
  { value: "paypal", label: "PayPal" },
  { value: "remittance", label: "Remittance" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "check", label: "Check" },
  { value: "zelle", label: "Zelle" },
  { value: "cash", label: "Cash" },
  { value: "venmo", label: "Venmo" },
  { value: "other", label: "Other" },
];

const EXPENSE_CATEGORIES = [
  { value: "tools", label: "Tools" },
  { value: "subscription", label: "Subscription" },
  { value: "software", label: "Software" },
  { value: "supplies", label: "Supplies" },
  { value: "travel", label: "Travel" },
  { value: "reimbursement", label: "Reimbursement" },
  { value: "other", label: "Other" },
];

const PROJECTED_FREQUENCIES = [
  { value: "one_time", label: "One-time" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
];

// Approx. periods used to annualise/monthlyise recurring projected costs.
const WEEKS_PER_MONTH = 4.33;

/* ── Projected Expenses ───────────────────────────────────── */
// Forward-looking spend estimates, kept in their own `projected_expenses`
// table (admin-only RLS), separate from actual financial_expenses.

interface ProjectedExpense {
  id: string;
  description: string;
  amount: number;      // per-unit amount
  quantity: number;
  category: string;
  account: string;     // "" = general / no client
  frequency: "one_time" | "weekly" | "monthly";
  start_date: string;  // ISO yyyy-mm-dd
  end_date: string;    // ISO yyyy-mm-dd or "" for single date
  notes: string;
}

/* ── Helpers ─────────────────────────────────────────────── */

function msToHours(ms: number): number {
  return ms / 3600000;
}

function fmtMoney(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function fmtHours(ms: number): string {
  const h = msToHours(ms);
  return h.toFixed(1) + "h";
}

/** Format a budget limit in its native unit ($ for output-based, hours otherwise). */
function fmtLimit(v: number | null, unit: "hours" | "dollars"): string {
  if (v == null) return "—";
  return unit === "dollars" ? fmtMoney(v) : `${v.toFixed(2)}h`;
}

/** First and last day of a calendar month, as plain YYYY-MM-DD. */
function monthRangeFor(year: number, month: number): { start: string; end: string } {
  const mm = String(month).padStart(2, "0");
  const lastDay = new Date(year, month, 0).getDate();
  return { start: `${year}-${mm}-01`, end: `${year}-${mm}-${String(lastDay).padStart(2, "0")}` };
}

/** Whole calendar year, as plain YYYY-MM-DD. */
function yearRangeFor(year: number): { start: string; end: string } {
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

// Built as date strings rather than local Dates put through toISOString():
// that conversion pushed the end of the month into the next day for anyone
// west of UTC, so "this month" ran to Oct 1 and quietly counted a day of
// October in September's figures.
function getMonthRange(): { start: string; end: string } {
  const now = new Date();
  return monthRangeFor(now.getFullYear(), now.getMonth() + 1);
}

function toDateInputValue(iso: string): string {
  return iso.slice(0, 10);
}

function fmtDate(dateStr: string, timezone = "UTC"): string {
  const d = new Date(dateStr + "T12:00:00Z");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: timezone });
}

function fmtDateFull(dateStr: string, timezone = "UTC"): string {
  const d = new Date(dateStr + "T12:00:00Z");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: timezone });
}

function methodLabel(method: string): string {
  return PAYMENT_METHODS.find((m) => m.value === method)?.label ?? method;
}

function fmtPeriodRange(start: string | null, end: string | null, timezone = "UTC"): string {
  if (!start || !end) return "—";
  const s = new Date(start + "T12:00:00Z");
  const e = new Date(end + "T12:00:00Z");
  const sMonth = s.toLocaleDateString("en-US", { month: "short", timeZone: timezone });
  const eMonth = e.toLocaleDateString("en-US", { month: "short", timeZone: timezone });
  const sDay = s.toLocaleDateString("en-US", { day: "numeric", timeZone: timezone });
  const eDay = e.toLocaleDateString("en-US", { day: "numeric", timeZone: timezone });
  const eYear = e.toLocaleDateString("en-US", { year: "numeric", timeZone: timezone });
  if (sMonth === eMonth) {
    return `${sMonth} ${sDay}–${eDay}, ${eYear}`;
  }
  return `${sMonth} ${sDay} – ${eMonth} ${eDay}, ${eYear}`;
}

/* ── Component ──────────────────────────────────────────── */

export default function FinancialSummaryTab({ timezone = "UTC" }: { timezone?: string }) {
  const supabase = createClient();

  // Date range (default: current month)
  const monthRange = useMemo(() => getMonthRange(), []);
  const [startDate, setStartDate] = useState(toDateInputValue(monthRange.start));
  const [endDate, setEndDate] = useState(toDateInputValue(monthRange.end));

  // Picking a month is what this filter is used for nearly every time, so
  // offer it directly instead of making both ends of the range be typed. The
  // From/To fields still work for anything that isn't a whole month, and the
  // dropdown falls back to "Custom range" when they're set to one.
  const periodValue = useMemo(() => {
    const [sYear, sMonth, sDay] = startDate.split("-");
    const [eYear, eMonth, eDay] = endDate.split("-");
    if (!sYear || !eYear || sDay !== "01") return "custom";
    if (sYear === eYear && sMonth === "01" && eMonth === "12" && eDay === "31") return `${sYear}-full`;
    const lastDay = String(new Date(Number(eYear), Number(eMonth), 0).getDate()).padStart(2, "0");
    if (sYear === eYear && sMonth === eMonth && eDay === lastDay) return `${sYear}-${sMonth}`;
    return "custom";
  }, [startDate, endDate]);

  const applyPeriod = (value: string) => {
    if (value === "custom") return;
    const year = Number(value.slice(0, 4));
    const range = value.endsWith("-full") ? yearRangeFor(year) : monthRangeFor(year, Number(value.slice(5, 7)));
    setStartDate(range.start);
    setEndDate(range.end);
  };

  // This year and the two before it, plus whatever year is currently selected
  // so a hand-typed range never falls off the end of the list.
  const periodYears = useMemo(() => {
    const current = new Date().getFullYear();
    const years = new Set([current, current - 1, current - 2]);
    const selected = Number(startDate.slice(0, 4));
    if (selected) years.add(selected);
    return Array.from(years).sort((a, b) => b - a);
  }, [startDate]);

  // How long the selected range actually is — projections (Budgeting and
  // Projected Expenses) used to always show a flat "typical month" figure
  // no matter what range was picked up top, which is exactly backwards from
  // every other section on this page scoping to it. Picking a full month
  // (the common case) lands within a rounding error of the old fixed
  // numbers; a shorter or longer range now scales proportionally instead of
  // silently ignoring the date picker.
  const rangeMetrics = useMemo(() => {
    const start = new Date(startDate + "T00:00:00Z");
    const end = new Date(endDate + "T00:00:00Z");
    const daysInRange = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
    let workDaysInRange = 0;
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const dow = d.getUTCDay();
      if (dow !== 0 && dow !== 6) workDaysInRange++;
    }
    const weeksInRange = daysInRange / 7;
    const monthFractionInRange = daysInRange / 30.44; // average month length
    return { daysInRange, workDaysInRange, weeksInRange, monthFractionInRange };
  }, [startDate, endDate]);

  // Filters
  const [filterVa, setFilterVa] = useState("");
  const [filterAccount, setFilterAccount] = useState("");
  const [expenseTypeFilter, setExpenseTypeFilter] = useState<"all" | "business" | "reimbursable">("all");
  const [expenseCategoryFilter, setExpenseCategoryFilter] = useState("");
  const [expenseDateFrom, setExpenseDateFrom] = useState("");
  const [expenseDateTo, setExpenseDateTo] = useState("");
  const [expenseSortField, setExpenseSortField] = useState<"date" | "amount" | "category">("date");
  const [expenseSortAsc, setExpenseSortAsc] = useState(false);

  // Data
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [mappings, setMappings] = useState<AccountMapping[]>([]);
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [vaPayments, setVaPayments] = useState<VaPaymentRow[]>([]);
  const [clientPayments, setClientPayments] = useState<ClientPaymentRow[]>([]);
  const [billedInvoices, setBilledInvoices] = useState<
    { account: string; amount: number }[]
  >([]);
  const [expenses, setExpenses] = useState<ExpenseRow[]>([]);
  const [vaFixedAssignments, setVaFixedAssignments] = useState<VaFixedAssignment[]>([]);
  // Custom paystub line items per VA (from paystub_snapshots) — fallback when a VA
  // has no fixed-rate task-list assignments for the period
  const [customPaystubByVa, setCustomPaystubByVa] = useState<Record<string, CustomPaystubItem[]>>({});
  const [rateHistories, setRateHistories] = useState<Record<string, (PayRateHistoryRow & { rate_type?: string })[]>>({});
  // Org default pesos per $1, and the PHP-paid VAs whose amounts couldn't be
  // converted for lack of one — shown as a warning, never counted as dollars.
  const [phpPerUsd, setPhpPerUsd] = useState<number | null>(null);
  // The default peso rate lives here, where the dollar figures it drives are —
  // edited from the top bar, saved via /api/peso-rate.
  const [pesoRateInput, setPesoRateInput] = useState("");
  const [savingPesoRate, setSavingPesoRate] = useState(false);
  const [pesoRateMsg, setPesoRateMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [unconvertedVaNames, setUnconvertedVaNames] = useState<string[]>([]);
  // Sent peso paystubs per VA — the rate each was paid at. Work a sent stub
  // covers is costed at that stub's rate, so changing the default later never
  // moves a period that's already paid.
  const [pesoStubsByVa, setPesoStubsByVa] = useState<Record<string, { start: string; end: string; label: string | null; rate: number }[]>>({});
  const [loading, setLoading] = useState(true);

  // Expand/collapse state
  const [expandedVas, setExpandedVas] = useState<Set<string>>(new Set());
  const [expandedAccounts, setExpandedAccounts] = useState<Set<string>>(new Set());
  const [expandedExpenses, setExpandedExpenses] = useState<Set<number>>(new Set());

  // Modal state
  const [showVaPaymentModal, setShowVaPaymentModal] = useState<string | null>(null); // va user_id
  const [editingVaPayment, setEditingVaPayment] = useState<VaPaymentRow | null>(null);
  const [showClientPaymentModal, setShowClientPaymentModal] = useState<string | null>(null); // account name
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [editingExpense, setEditingExpense] = useState<ExpenseRow | null>(null);
  const [showExpenseUpload, setShowExpenseUpload] = useState(false);
  const [showTimeLogUpload, setShowTimeLogUpload] = useState(false);

  // Projected expenses (localStorage-backed) + its modal
  const [projectedExpenses, setProjectedExpenses] = useState<ProjectedExpense[]>([]);
  const [showProjectedModal, setShowProjectedModal] = useState(false);
  const [editingProjected, setEditingProjected] = useState<ProjectedExpense | null>(null);

  // Inline Daily/Weekly/Monthly budget editing in the "Budgeting — Projected
  // VA Cost" table below — a quicker path to the same fields Team Management's
  // Budget and Limit editor writes, for whoever's already looking at this table.
  const [editingBudgetCell, setEditingBudgetCell] = useState<{ userId: string; field: "daily" | "weekly" | "monthly" } | null>(null);
  const [budgetEditValue, setBudgetEditValue] = useState("");
  const [savingBudgetCell, setSavingBudgetCell] = useState(false);
  const [budgetEditError, setBudgetEditError] = useState<string | null>(null);

  /* ── Toggle helpers ────────────────────────────────────── */

  const toggleVa = (userId: string) => {
    setExpandedVas((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const toggleExpense = (id: number) => {
    setExpandedExpenses((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAccount = (account: string) => {
    setExpandedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(account)) next.delete(account);
      else next.add(account);
      return next;
    });
  };

  /* ── Fetch Data ──────────────────────────────────────── */

  const fetchData = useCallback(async () => {
    setLoading(true);
    const rangeStart = `${startDate}T00:00:00.000Z`;
    const rangeEnd = `${endDate}T23:59:59.999Z`;

    const [accRes, profileRes, logRes, vaPayRes, clientPayRes, invoicePayRes, invoiceRes, expRes, vaFixedRes, fixedPayTasksRes, paystubSnapRes, projExpRes, orgRes, pesoStubRes] = await Promise.all([
      fetch("/api/accounts"),
      supabase
        .from("profiles")
        .select("id, full_name, pay_rate, pay_rate_type, pay_currency, role, is_active, hidden_from_filters, position, shift_hours, shift_start, shift_end, daily_budget_limit, weekly_budget_limit, monthly_budget_limit"),
      supabase
        .from("time_logs")
        .select(
          "id, user_id, full_name, task_name, category, account, client_name, start_time, end_time, duration_ms, billable, form_fill_ms, billing_type, task_rate, session_date"
        )
        .is("deleted_at", null)
        .gte("session_date", startDate)
        .lte("session_date", endDate)
        .not("end_time", "is", null)
        .gt("duration_ms", 0),
      supabase
        .from("va_payments")
        .select("id, va_id, amount, payment_date, payment_method, confirmation_number, period_start, period_end, notes, currency, exchange_rate")
        .gte("payment_date", startDate)
        .lte("payment_date", endDate)
        .order("payment_date", { ascending: false }),
      supabase
        .from("financial_payments")
        .select("id, account, client_name, amount, payment_date, payment_method, confirmation_number, notes")
        .gte("payment_date", startDate)
        .lte("payment_date", endDate)
        .order("payment_date", { ascending: false }),
      // Real payments on real invoices — the actual source of truth for what
      // clients have paid, whether by card (Square, via the client payment
      // link) or manually recorded. financial_payments only ever caught a
      // fraction of these (a "sync" step that silently failed for most
      // manually-recorded payments, and never existed at all for card
      // payments) — this is what "Collected from Clients" now sums instead.
      // Fetched unfiltered (not by payment_date) because attribution is by
      // the invoice's issue month, not when the cash happened to arrive —
      // filtered client-side below against invoices(issue_date).
      supabase
        .from("invoice_payments")
        .select("id, amount, payment_date, payment_method, reference_number, notes, invoices(account_name, to_name, issue_date)")
        .order("payment_date", { ascending: false }),
      // Real "billed" figure — the invoice's own total, not an hours×rate
      // estimate. Attributed by issue_date within the range, same as
      // "Collected" above and the Invoices page's own period filter, so the
      // two pages agree. Draft/trash invoices aren't real bills yet.
      supabase
        .from("invoices")
        .select("account_name, to_name, issue_date, total, previous_balance, status")
        .gte("issue_date", startDate)
        .lte("issue_date", endDate),
      supabase
        .from("financial_expenses")
        .select("id, account, description, amount, expense_date, category, is_reimbursable, reimbursed, notes, settled_date, date_recorded, date_billed, is_recurring, recurrence_end_date")
        .gte("expense_date", startDate)
        .lte("expense_date", endDate)
        .order("expense_date", { ascending: false }),
      // Fetch VA fixed-rate task assignments (for pending/earned fixed task display)
      supabase
        .from("va_task_assignments")
        .select(
          "va_id, billing_type, rate, status, project_task_assignments(task_library_id, project_tag_id, task_library(id, task_name), project_tags(id, account, project_name))"
        )
        .eq("billing_type", "fixed")
        .gt("rate", 0)
        .eq("assignment_type", "include"),
      // Output Based tasks created through the current TaskEditor flow (as
      // opposed to the legacy va_task_assignments above) — same "only counts
      // once approved" rule applies, via status === "completed" (this table
      // has no literal "approved" status; completed is where a reviewer
      // signs off). Cancelled tasks are excluded outright — nothing is ever
      // owed on those, not even a "pending" figure.
      supabase
        .from("fixed_pay_tasks")
        .select("claimed_by, assigned_to, task_name, account, project, rate, status, paid_at, paid_period_label")
        // Whoever claimed it, or else was assigned it. Claiming sets claimed_by
        // only, so filtering on assigned_to alone left every claimed task out.
        .or("claimed_by.not.is.null,assigned_to.not.is.null")
        .gt("rate", 0)
        .is("deleted_at", null)
        .neq("status", "cancelled"),
      // Custom paystub line items sent for pay periods overlapping the range
      supabase
        .from("paystub_snapshots")
        .select("user_id, custom_line_items, currency, exchange_rate")
        .not("custom_line_items", "is", null)
        .lte("period_start", endDate)
        .gte("period_end", startDate),
      // Projected expenses — forward-looking plans, not date-filtered
      supabase
        .from("projected_expenses")
        .select("id, description, amount, quantity, category, account, frequency, start_date, end_date, notes")
        .order("start_date", { ascending: true }),
      supabase.from("organization_settings").select("php_per_usd").limit(1).maybeSingle(),
      // Every sent peso paystub and its locked rate — not range-filtered, since
      // an output task paid on an older stub still needs that stub's rate.
      supabase
        .from("paystub_snapshots")
        .select("user_id, period_start, period_end, pay_period_label, exchange_rate")
        .eq("status", "sent")
        .eq("currency", "PHP")
        .not("exchange_rate", "is", null),
    ]);

    const accData = await accRes.json();
    setAccounts(accData.accounts ?? []);
    setMappings(accData.mappings ?? []);
    // ── Everything in Financials is dollars ──
    // A VA paid in pesos has every pay amount — rate, rate history, task
    // prices, paystub items, payments — converted to USD right here, once, so
    // no calculation below ever sees a peso. Payments use the rate saved on
    // them; everything else the org default. No usable rate means the amount
    // is left out and the VA is named in a warning, never counted as dollars.
    const defaultRate = parsePhpPerUsd(orgRes.data?.php_per_usd);
    setPhpPerUsd(defaultRate);
    setPesoRateInput(defaultRate != null ? String(defaultRate) : "");
    // Pay amounts come from the private pay table, not profiles.
    const rawProfiles = await withPayRates(supabase, (profileRes.data as ProfileRow[]) ?? []);
    const currencyByVa: Record<string, string | null> = Object.fromEntries(rawProfiles.map((p) => [p.id, p.pay_currency]));
    const unconverted = new Set<string>();
    const pesoStubs: Record<string, { start: string; end: string; label: string | null; rate: number }[]> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const s of (pesoStubRes.data ?? []) as any[]) {
      const rate = parsePhpPerUsd(s.exchange_rate);
      if (rate == null) continue;
      (pesoStubs[s.user_id] ??= []).push({ start: s.period_start, end: s.period_end, label: s.pay_period_label ?? null, rate });
    }
    setPesoStubsByVa(pesoStubs);
    const usdFactor = (vaId: string, currency = currencyByVa[vaId], rate = defaultRate): number => {
      const factor = toUsd(1, currency, rate);
      if (factor == null) { unconverted.add(vaId); return 0; }
      return factor;
    };
    const profileRows = rawProfiles.map((p) => {
      const f = usdFactor(p.id);
      if (f === 1) return p;
      // Output-based budget limits are money; time-based ones are hours.
      const scale = (v: number | null) => (v == null ? v : v * f);
      return {
        ...p,
        pay_rate: (Number(p.pay_rate) || 0) * f,
        native_pay_rate: Number(p.pay_rate) || 0,
        ...(vaBudgetType(p) === "output_based"
          ? {
              daily_budget_limit: scale(p.daily_budget_limit),
              weekly_budget_limit: scale(p.weekly_budget_limit),
              monthly_budget_limit: scale(p.monthly_budget_limit),
            }
          : {}),
      };
    });
    setProfiles(profileRows);

    // Per-user rate history via the admin pay-rates API — pay_rate_history RLS
    // is service-role-only, so a client-side select would return nothing.
    const historyEntries = await Promise.all(
      profileRows.map(async (p) => {
        try {
          const res = await fetch(`/api/pay-rates?user_id=${p.id}`);
          if (!res.ok) return [p.id, []] as const;
          const json = await res.json();
          return [p.id, (json.history ?? []) as (PayRateHistoryRow & { rate_type?: string })[]] as const;
        } catch {
          return [p.id, []] as const;
        }
      })
    );
    // Kept in the VA's own currency: the gross-pay calc converts each day at
    // the rate of the stub that paid it (see dayUsdFactor below).
    setRateHistories(Object.fromEntries(historyEntries.map(([id, rows]): [string, (PayRateHistoryRow & { rate_type?: string })[]] => [id, [...rows]])));
    setLogs(((logRes.data as LogRow[]) ?? []).map((l) => {
      const f = usdFactor(l.user_id);
      return f === 1 || l.task_rate == null ? l : { ...l, task_rate: Number(l.task_rate) * f };
    }));
    setVaPayments(((vaPayRes.data ?? []) as Omit<VaPaymentRow, "amount_usd">[]).map((p) => {
      const usd = toUsd(Number(p.amount), p.currency, p.exchange_rate ?? defaultRate);
      if (usd == null) unconverted.add(p.va_id);
      return { ...p, amount_usd: usd ?? 0 };
    }));
    // Legacy mirror rows (notes start "Invoice #...") were auto-inserted
    // alongside a real invoice_payments row by a since-removed sync step —
    // keeping them here too would double-count that same payment now that
    // it also arrives straight from invoice_payments below.
    const manualPayments: ClientPaymentRow[] = ((clientPayRes.data ?? []) as Omit<ClientPaymentRow, "source">[])
      .filter((p) => !p.notes?.startsWith("Invoice #"))
      .map((p) => ({ ...p, source: "manual" }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const invoicePaymentRows = (invoicePayRes.data ?? []) as any[];
    // Attributed by the invoice's issue month, not when the cash arrived —
    // a payment collected in August for a July-issued invoice counts toward
    // July, matching how "Paid" is defined on the Invoices page.
    const invoiceDerivedPayments: ClientPaymentRow[] = invoicePaymentRows
      .filter((ip) => {
        const issueDate = ip.invoices?.issue_date;
        return issueDate && issueDate >= startDate && issueDate <= endDate;
      })
      .map((ip) => ({
        id: -ip.id, // negative to never collide with a real financial_payments id
        account: ip.invoices?.account_name || ip.invoices?.to_name || "Personal / Unbilled",
        client_name: ip.invoices?.to_name ?? null,
        amount: Number(ip.amount) || 0,
        payment_date: ip.payment_date,
        payment_method: ip.payment_method || "",
        confirmation_number: ip.reference_number ?? null,
        notes: ip.notes ?? null,
        source: "invoice",
      }));
    setClientPayments([...manualPayments, ...invoiceDerivedPayments]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const invoiceRows = (invoiceRes.data ?? []) as any[];
    setBilledInvoices(
      invoiceRows
        .filter((inv) => ["sent", "paid", "partially_paid", "overdue", "archived"].includes(inv.status))
        .map((inv) => ({
          account: inv.account_name || inv.to_name || "Personal / Unbilled",
          // What the invoice actually asks for, which is its own total plus
          // whatever was carried into it — a credit from an invoice the client
          // overpaid reduces this, a shortfall adds to it. Using total alone
          // billed the client for a month they'd already partly paid for.
          amount: grandTotal(inv),
        }))
    );
    setExpenses((expRes.data as ExpenseRow[]) ?? []);

    // Parse VA fixed assignments into flat structure
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawFixed = (vaFixedRes.data ?? []) as any[];
    // Output Based tasks from the current fixed_pay_tasks flow, merged in
    // alongside the legacy va_task_assignments rows below — same shape, same
    // "earned means approved" rule the downstream calc already applies.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawFixedPayTasks = (fixedPayTasksRes.data ?? []) as any[];
    // The VA a task belongs to: who claimed it, else who it's assigned to —
    // the same rule the paystub (claimed_by) and the task lists use.
    const parsedFixedPayTasks: VaFixedAssignment[] = rawFixedPayTasks.map((row) => ({
      va_id: row.claimed_by ?? row.assigned_to,
      task_name: row.task_name ?? "Unknown Task",
      account: row.account ?? null,
      project_name: row.project ?? null,
      // Paid on a peso stub → that stub's locked rate; otherwise the default.
      rate: Number(row.rate) * (() => {
        const vaId = row.claimed_by ?? row.assigned_to;
        const stub = row.paid_period_label ? (pesoStubs[vaId] ?? []).find((s) => s.label === row.paid_period_label) : undefined;
        return stub ? 1 / stub.rate : usdFactor(vaId);
      })(),
      task_library_id: 0,
      // A paid task counts as earned regardless of its review status — real
      // money already went out for it, whether or not it was formally
      // approved first (an admin can pay a "submitted" task early; see
      // FixedPayTasksTab). Otherwise, unpaid still means completed-only.
      status: row.status === "completed" || row.paid_at ? "approved" : "not_started",
    }));
    const parsedFixed: VaFixedAssignment[] = rawFixed.map((row) => {
      const pta = row.project_task_assignments;
      const lib = pta?.task_library;
      const proj = pta?.project_tags;
      return {
        va_id: row.va_id,
        task_name: lib?.task_name ?? "Unknown Task",
        account: proj?.account ?? null,
        project_name: proj?.project_name ?? null,
        rate: Number(row.rate) * usdFactor(row.va_id),
        task_library_id: lib?.id ?? 0,
        status: row.status ?? "not_started",
      };
    });
    setVaFixedAssignments([...parsedFixed, ...parsedFixedPayTasks]);

    // Flatten custom paystub line items per VA. Older snapshots stored
    // { label, amount } only — normalized to rate = amount, quantity = 1.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snapRows = (paystubSnapRes.data ?? []) as any[];
    const customByVa: Record<string, CustomPaystubItem[]> = {};
    snapRows.forEach((snap) => {
      const items = Array.isArray(snap.custom_line_items) ? snap.custom_line_items : [];
      // A stub's items are in the currency it was sent in, at its own rate.
      const f = usdFactor(snap.user_id, snap.currency, parsePhpPerUsd(snap.exchange_rate) ?? defaultRate);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items.forEach((item: any) => {
        const hasRate = item?.rate != null;
        const rate = hasRate ? Number(item.rate) || 0 : Number(item?.amount) || 0;
        const quantity = hasRate ? Number(item.quantity) || 0 : 1;
        const amount = item?.amount != null ? Number(item.amount) || 0 : rate * quantity;
        if (!item?.label && !amount) return;
        if (!customByVa[snap.user_id]) customByVa[snap.user_id] = [];
        customByVa[snap.user_id].push({ label: String(item?.label ?? ""), rate: rate * f, quantity, amount: amount * f });
      });
    });
    setCustomPaystubByVa(customByVa);
    setUnconvertedVaNames(rawProfiles.filter((p) => unconverted.has(p.id)).map((p) => p.full_name));

    // Projected expenses — coerce numerics and null → "" for the form fields
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const projRows = (projExpRes.data ?? []) as any[];
    setProjectedExpenses(
      projRows.map((r) => ({
        id: String(r.id),
        description: r.description ?? "",
        amount: Number(r.amount) || 0,
        quantity: Number(r.quantity) || 0,
        category: r.category ?? "other",
        account: r.account ?? "",
        frequency: (r.frequency ?? "one_time") as ProjectedExpense["frequency"],
        start_date: r.start_date ?? "",
        end_date: r.end_date ?? "",
        notes: r.notes ?? "",
      }))
    );

    setLoading(false);
  }, [startDate, endDate, supabase]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  /* ── Derived Data ────────────────────────────────────── */

  const filteredLogs = useMemo(() => {
    let result = logs;
    if (filterVa) result = result.filter((l) => l.user_id === filterVa);
    if (filterAccount) result = result.filter((l) => l.account === filterAccount);
    return result;
  }, [logs, filterVa, filterAccount]);

  // Active accounts only
  const activeAccounts = useMemo(
    () => accounts.filter((a) => a.active !== false),
    [accounts]
  );

  // VA profiles (all active team members, regardless of role)
  const vaProfiles = useMemo(
    () => profiles.filter((p) => p.is_active !== false),
    [profiles]
  );

  // Build account → billing rate map (active accounts only)
  const accountRateMap = useMemo(() => {
    const map: Record<string, number | null> = {};
    activeAccounts.forEach((a) => {
      map[a.name] = a.billing_rate;
    });
    return map;
  }, [activeAccounts]);

  // Get clients linked to each account
  const accountClientMap = useMemo(() => {
    const map: Record<number, string[]> = {};
    mappings.forEach((m) => {
      if (m.clients) {
        if (!map[m.account_id]) map[m.account_id] = [];
        map[m.account_id].push(m.clients.name);
      }
    });
    return map;
  }, [mappings]);

  // Account name → linked client name (for expense form auto-tie)
  const accountNameToClientName = useMemo(() => {
    const map: Record<string, string> = {};
    mappings.forEach((m) => {
      const acc = accounts.find((a) => a.id === m.account_id);
      if (acc && m.clients) {
        map[acc.name] = m.clients.name;
      }
    });
    return map;
  }, [mappings, accounts]);

  // VA payments grouped by va_id
  const vaPaymentsByUser = useMemo(() => {
    const map: Record<string, VaPaymentRow[]> = {};
    vaPayments.forEach((p) => {
      if (!map[p.va_id]) map[p.va_id] = [];
      map[p.va_id].push(p);
    });
    return map;
  }, [vaPayments]);

  // Client payments grouped by account
  const clientPaymentsByAccount = useMemo(() => {
    const map: Record<string, ClientPaymentRow[]> = {};
    clientPayments.forEach((p) => {
      if (!map[p.account]) map[p.account] = [];
      map[p.account].push(p);
    });
    return map;
  }, [clientPayments]);

  // Real invoiced totals per account, issue-date attributed — see the
  // billedInvoices fetch above.
  const billedByAccount = useMemo(() => {
    const map: Record<string, number> = {};
    billedInvoices.forEach((inv) => {
      map[inv.account] = (map[inv.account] ?? 0) + inv.amount;
    });
    return map;
  }, [billedInvoices]);

  /* ── Revenue Calculation ─────────────────────────────── */
  // "Billed" = real invoice totals (billedByAccount), not an hours×rate
  // estimate — invoices don't always land on the same period their hours
  // were logged in. Hours are still tracked here for the hours column and
  // the "rate not set" hint. Break & Sorting Tasks get billed to Virtual
  // Concierge for that hours grouping.

  const revenueData = useMemo(() => {
    const accountTotals: Record<
      string,
      { ms: number; clients: Set<string> }
    > = {};

    filteredLogs.forEach((log) => {
      if (log.category === "Personal") {
        // Group personal time under "Personal / Unbilled"
        const key = "Personal / Unbilled";
        if (!accountTotals[key]) accountTotals[key] = { ms: 0, clients: new Set() };
        accountTotals[key].ms += log.duration_ms;
        return;
      }

      // Determine billing account
      let billingAccount = log.account || "Personal / Unbilled";
      if (VC_BILLED_CATEGORIES.includes(log.category)) {
        billingAccount = VIRTUAL_CONCIERGE;
      }

      if (!accountTotals[billingAccount]) {
        accountTotals[billingAccount] = { ms: 0, clients: new Set() };
      }
      accountTotals[billingAccount].ms += log.duration_ms;
      if (log.client_name) accountTotals[billingAccount].clients.add(log.client_name);
    });

    const rows = Object.entries(accountTotals)
      .map(([account, data]) => {
        const rate = accountRateMap[account] ?? null;
        const hours = msToHours(data.ms);
        const amount = billedByAccount[account] ?? null;
        const payments = clientPaymentsByAccount[account] ?? [];
        const collected = payments.reduce((s, p) => s + Number(p.amount), 0);
        return {
          account,
          clients: Array.from(data.clients).join(", ") || "—",
          ms: data.ms,
          hours,
          rate,
          amount,
          collected,
          balance: amount != null ? amount - collected : null,
          payments,
        };
      })
      .sort((a, b) => b.ms - a.ms);

    // An invoice or a payment can land on an account with no logged hours
    // this period at all — an invoice issued for older work, a late payment,
    // or one billed "by client" whose account name never matches a
    // time-logged account string. Without this, that money vanished from
    // both the table and the total instead of just having no hours to show.
    const accountsWithRows = new Set(rows.map((r) => r.account));
    const extraAccounts = new Set([
      ...Object.keys(clientPaymentsByAccount),
      ...Object.keys(billedByAccount),
    ]);
    const paymentOnlyRows = Array.from(extraAccounts)
      .filter((account) => !accountsWithRows.has(account))
      .map((account) => {
        const payments = clientPaymentsByAccount[account] ?? [];
        const amount = billedByAccount[account] ?? null;
        return {
          account,
          clients: "—",
          ms: 0,
          hours: 0,
          rate: null,
          amount,
          collected: payments.reduce((s, p) => s + Number(p.amount), 0),
          balance: amount != null ? amount - payments.reduce((s, p) => s + Number(p.amount), 0) : null,
          payments,
        };
      });
    const allRows = [...rows, ...paymentOnlyRows];

    const totalMs = rows.reduce((s, r) => s + r.ms, 0);
    const totalAmount = allRows.reduce((s, r) => s + (r.amount ?? 0), 0);
    const totalCollected = allRows.reduce((s, r) => s + r.collected, 0);
    const hasUnsetRates = rows.some((r) => r.rate == null);

    return { rows: allRows, totalMs, totalAmount, totalCollected, hasUnsetRates };
  }, [filteredLogs, accountRateMap, clientPaymentsByAccount, billedByAccount]);

  /* ── VA Costs Calculation (Enhanced with day breakdown + fixed tasks from assignments) ── */

  const vaCostData = useMemo(() => {
    // Group time logs by user_id
    const userTotals: Record<
      string,
      {
        totalMs: number;
        paidMs: number;
        categoryMs: Record<string, number>;
        dayBreakdown: Record<string, { ms: number; paidMs: number }>;
        loggedFixedTasks: Set<string>; // task names logged as fixed (for earned check)
      }
    > = {};

    const profileMap: Record<string, ProfileRow> = {};
    profiles.forEach((p) => (profileMap[p.id] = p));

    filteredLogs.forEach((log) => {
      if (!userTotals[log.user_id]) {
        userTotals[log.user_id] = {
          totalMs: 0,
          paidMs: 0,
          categoryMs: {},
          dayBreakdown: {},
          loggedFixedTasks: new Set(),
        };
      }
      const ut = userTotals[log.user_id];
      ut.totalMs += log.duration_ms;

      const day = log.session_date || log.start_time.slice(0, 10);
      // Payable eligibility mirrors the real paystub calc (lib/payrollHours.ts) —
      // NOT the client-billable flag, which is a different question.
      const isUnpaid = !isPayrollEligible(log, profileMap[log.user_id]?.position);

      if (!isUnpaid) {
        ut.paidMs += log.duration_ms;
      }

      if (!ut.categoryMs[log.category]) ut.categoryMs[log.category] = 0;
      ut.categoryMs[log.category] += log.duration_ms;

      // Day breakdown
      if (!ut.dayBreakdown[day]) ut.dayBreakdown[day] = { ms: 0, paidMs: 0 };
      ut.dayBreakdown[day].ms += log.duration_ms;
      if (!isUnpaid) {
        ut.dayBreakdown[day].paidMs += log.duration_ms;
      }

      // Track which fixed tasks were actually logged (for pending/earned status)
      if (log.billing_type === "fixed") {
        ut.loggedFixedTasks.add(log.task_name);
      }
    });

    // Build fixed tasks from VA assignments (not time_logs)
    // Group assignments by va_id
    const assignmentsByVa: Record<
      string,
      { task_name: string; account: string | null; project_name: string | null; rate: number; earned: boolean }[]
    > = {};

    vaFixedAssignments.forEach((a) => {
      if (!assignmentsByVa[a.va_id]) assignmentsByVa[a.va_id] = [];
      // Earned = admin approved the submission; pending = anything else
      const earned = a.status === "approved";
      assignmentsByVa[a.va_id].push({
        task_name: a.task_name,
        account: a.account,
        project_name: a.project_name,
        rate: a.rate,
        earned,
      });
    });

    const activeVaIds = new Set(vaProfiles.map((p) => p.id));

    // Collect all VA IDs that have time logs, fixed assignments, OR payments in the period
    // (so a VA who was paid but logged no time still appears with correct balance)
    const allVaIds = new Set([
      ...Object.keys(userTotals),
      ...Object.keys(assignmentsByVa),
      ...Object.keys(vaPaymentsByUser),
      ...Object.keys(customPaystubByVa),
    ]);

    const rows = Array.from(allVaIds)
      .map((userId) => {
        const profile = profileMap[userId];
        if (!profile || !activeVaIds.has(userId)) return null;

        const data = userTotals[userId] ?? {
          totalMs: 0,
          paidMs: 0,
          categoryMs: {},
          dayBreakdown: {},
          loggedFixedTasks: new Set<string>(),
        };

        // Fixed monthly salary (Toni, Neil, etc.) — cost is the flat monthly
        // amount from Team Management, NOT hours × rate. Full amount per month.
        const isMonthlyFixed = profile.pay_rate_type === "monthly";

        // Pay is worked out in the VA's own currency, then each day converted
        // to dollars at the rate of the sent paystub covering it — so a paid
        // period stays locked at the rate it was paid at — or, for work not
        // yet paid, today's default rate. Dollar VAs: every factor is 1.
        const isPeso = normalizePayCurrency(profile.pay_currency) === "PHP";
        const defaultFactor = isPeso ? toUsd(1, "PHP", phpPerUsd) ?? 0 : 1;
        const dayUsdFactor = (date: string): number => {
          if (!isPeso) return 1;
          const stub = (pesoStubsByVa[userId] ?? []).find((s) => s.start <= date && date <= s.end);
          return stub ? 1 / stub.rate : defaultFactor;
        };
        const nativePayRate = profile.native_pay_rate ?? profile.pay_rate;

        // A monthly salary is a flat amount per month, so it takes the average
        // rate across the days in range (half the month may be on a paid stub,
        // half not yet).
        let salaryFactor = defaultFactor;
        if (isMonthlyFixed && isPeso) {
          let sum = 0;
          let count = 0;
          for (let d = new Date(`${startDate}T12:00:00Z`); d <= new Date(`${endDate}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
            sum += dayUsdFactor(d.toISOString().slice(0, 10));
            count++;
          }
          salaryFactor = count > 0 ? sum / count : defaultFactor;
        }
        const monthlyFixedPay = isMonthlyFixed ? (Number(nativePayRate) || 0) * salaryFactor : 0;

        // Hourly rate in the VA's own currency (used for hourly/daily VAs)
        let nativeHourlyRate = nativePayRate;
        if (profile.pay_rate_type === "daily") nativeHourlyRate = nativePayRate / 8;
        if (profile.pay_rate_type === "monthly") nativeHourlyRate = nativePayRate / 160;
        // Shown as "$X/hr" — today's rate, for reference only.
        const hourlyRate = nativeHourlyRate * defaultFactor;

        // Rate-history-aware hourly pay: each day is paid at the rate in
        // effect that day (history converted to hourly equivalents).
        const history = (rateHistories[userId] ?? []).map((h) => ({
          ...h,
          rate_amount:
            h.rate_type === "daily" ? Number(h.rate_amount) / 8 :
            h.rate_type === "monthly" ? Number(h.rate_amount) / 160 :
            Number(h.rate_amount),
        }));
        const paidMsByDay: Record<string, number> = {};
        Object.entries(data.dayBreakdown).forEach(([d, v]) => {
          paidMsByDay[d] = v.paidMs;
        });
        const { rateByDate } = computeHourlyGross(
          paidMsByDay,
          history,
          nativeHourlyRate
        );
        // Each day's pay in dollars, at that day's rate (see dayUsdFactor).
        const dayUsd = (date: string, paidMs: number) =>
          msToHours(paidMs) * (rateByDate[date] ?? nativeHourlyRate) * dayUsdFactor(date);
        // Per-task staff earn nothing from hours — their pay is the fixed
        // tasks below, so the rate is never multiplied by time logged.
        const isPerTask = profile.pay_rate_type === "per_task";
        const hourlyPay = isPerTask ? 0 : Object.entries(paidMsByDay).reduce((s, [date, ms]) => s + dayUsd(date, ms), 0);

        // Fixed tasks come from assignments, not time_logs
        const fixedTasks = assignmentsByVa[userId] ?? [];
        const fixedPay = fixedTasks.reduce((s, t) => s + t.rate, 0);
        // Fallback: no task-list fixed data for this VA/period → show custom
        // paystub line items instead (display only — these were already paid
        // via the paystub send, so they don't add to grossPay/balance)
        const customItems = fixedTasks.length === 0 ? (customPaystubByVa[userId] ?? []) : [];
        const customTotal = customItems.reduce((s, t) => s + t.amount, 0);
        const earnedFixedPay = fixedTasks.filter((t) => t.earned).reduce((s, t) => s + t.rate, 0);
        // Monthly-fixed: cost is the flat salary (+ any earned fixed tasks).
        // Hourly/daily: hours × rate (+ earned fixed tasks).
        const grossPay = (isMonthlyFixed ? monthlyFixedPay : hourlyPay) + earnedFixedPay;

        // Payments made to this VA
        const payments = vaPaymentsByUser[userId] ?? [];
        const totalPaid = payments.reduce((s, p) => s + p.amount_usd, 0);

        // Build category breakdown string
        const breakdown = Object.entries(data.categoryMs)
          .sort((a, b) => b[1] - a[1])
          .map(([cat, ms]) => `${cat}: ${fmtHours(ms)}`)
          .join(", ");

        // Day breakdown sorted by date
        const days = Object.entries(data.dayBreakdown)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, d]) => ({
            date,
            ms: d.ms,
            paidMs: d.paidMs,
            amount: dayUsd(date, d.paidMs),
          }));

        return {
          userId,
          name: profile.full_name,
          totalMs: data.totalMs,
          paidMs: data.paidMs,
          hourlyRate,
          isMonthlyFixed,
          monthlyFixedPay,
          hourlyPay,
          fixedPay,
          earnedFixedPay,
          grossPay,
          totalPaid,
          balance: grossPay - totalPaid,
          breakdown,
          days,
          fixedTasks,
          customItems,
          customTotal,
          payments,
        };
      })
      .filter(Boolean) as {
      userId: string;
      name: string;
      totalMs: number;
      paidMs: number;
      hourlyRate: number;
      isMonthlyFixed: boolean;
      monthlyFixedPay: number;
      hourlyPay: number;
      fixedPay: number;
      earnedFixedPay: number;
      grossPay: number;
      totalPaid: number;
      balance: number;
      breakdown: string;
      days: { date: string; ms: number; paidMs: number; amount: number }[];
      fixedTasks: { task_name: string; account: string | null; project_name: string | null; rate: number; earned: boolean }[];
      customItems: CustomPaystubItem[];
      customTotal: number;
      payments: VaPaymentRow[];
    }[];

    rows.sort((a, b) => b.grossPay - a.grossPay);

    const totalCost = rows.reduce((s, r) => s + r.grossPay, 0);
    const totalPaidMs = rows.reduce((s, r) => s + r.paidMs, 0);
    const totalVaPaid = rows.reduce((s, r) => s + r.totalPaid, 0);

    return { rows, totalCost, totalPaidMs, totalVaPaid };
  }, [filteredLogs, profiles, vaProfiles, vaPaymentsByUser, vaFixedAssignments, rateHistories, customPaystubByVa, pesoStubsByVa, phpPerUsd, startDate, endDate]);

  /* ── Category Breakdown ──────────────────────────────── */

  const categoryData = useMemo(() => {
    const catMs: Record<string, number> = {};
    filteredLogs.forEach((log) => {
      if (!catMs[log.category]) catMs[log.category] = 0;
      catMs[log.category] += log.duration_ms;
    });

    const totalMs = Object.values(catMs).reduce((s, v) => s + v, 0);

    const rows = Object.entries(catMs)
      .map(([category, ms]) => ({
        category,
        ms,
        pct: totalMs > 0 ? (ms / totalMs) * 100 : 0,
        paid: !UNPAID_CATEGORIES.includes(category),
      }))
      .sort((a, b) => b.ms - a.ms);

    return { rows, totalMs };
  }, [filteredLogs]);

  /* ── Expenses Calculation ───────────────────────────── */

  const expenseData = useMemo(() => {
    // Totals from ALL expenses (unfiltered) for summary cards
    const totalExpenses = expenses.reduce((s, e) => s + Number(e.amount), 0);
    const reimbursableTotal = expenses
      .filter((e) => e.is_reimbursable)
      .reduce((s, e) => s + Number(e.amount), 0);
    const reimbursedTotal = expenses
      .filter((e) => e.reimbursed)
      .reduce((s, e) => s + Number(e.amount), 0);
    const businessTotal = expenses
      .filter((e) => !e.is_reimbursable)
      .reduce((s, e) => s + Number(e.amount), 0);

    // Apply filters
    let filtered = [...expenses];
    if (expenseTypeFilter === "business") filtered = filtered.filter((e) => !e.is_reimbursable);
    if (expenseTypeFilter === "reimbursable") filtered = filtered.filter((e) => e.is_reimbursable);
    if (expenseCategoryFilter) filtered = filtered.filter((e) => e.category === expenseCategoryFilter);
    if (expenseDateFrom) filtered = filtered.filter((e) => e.expense_date >= expenseDateFrom);
    if (expenseDateTo) filtered = filtered.filter((e) => e.expense_date <= expenseDateTo);

    // Apply sorting
    filtered.sort((a, b) => {
      let cmp = 0;
      if (expenseSortField === "date") cmp = a.expense_date.localeCompare(b.expense_date);
      else if (expenseSortField === "amount") cmp = Number(a.amount) - Number(b.amount);
      else if (expenseSortField === "category") cmp = a.category.localeCompare(b.category);
      return expenseSortAsc ? cmp : -cmp;
    });

    // Unique categories in current data
    const categories = Array.from(new Set(expenses.map((e) => e.category))).sort();

    return { rows: filtered, totalExpenses, reimbursableTotal, reimbursedTotal, businessTotal, categories };
  }, [expenses, expenseTypeFilter, expenseCategoryFilter, expenseDateFrom, expenseDateTo, expenseSortField, expenseSortAsc]);

  /* ── Profit Summary ──────────────────────────────────── */

  const profitData = useMemo(() => {
    const revenue = revenueData.totalAmount;
    const cost = vaCostData.totalCost;
    const expenseTotal = expenseData.totalExpenses;
    const net = revenue - cost - expenseTotal;
    const margin = revenue > 0 ? (net / revenue) * 100 : 0;
    const collected = revenueData.totalCollected;
    const receivable = revenueData.rows.reduce((sum, row) => sum + (row.balance ?? 0), 0); // sum the same row balances shown below
    const vaPaid = vaCostData.totalVaPaid;
    const vaPayable = cost - vaPaid; // what you still owe VAs
    // What the month billed, less what the month actually cost to run:
    // invoices issued this month, minus the VA payments and expenses paid out
    // this month. The old figure subtracted what VAs had *earned* rather than
    // what was paid them, so a month showed a cost that had not left the
    // account — August read $3,971.51 against $6,306.39 "earned" when $2,321.66
    // had gone out.
    const netCash = revenue - vaPaid - expenseTotal;
    const marginCash = revenue > 0 ? (netCash / revenue) * 100 : 0;
    return { revenue, cost, net, margin, expenseTotal, collected, receivable, vaPaid, vaPayable, netCash, marginCash };
  }, [revenueData, vaCostData, expenseData]);

  /* ── Budgeting — Projected VA Cost ───────────────────── */
  // Pulls each VA's assigned budget from their team-management overview and
  // derives an expected $ for the SELECTED RANGE so the admin can see what
  // to expect for whatever period they've picked up top — not always a flat
  // "typical month" figure regardless of the date filter. Time-based limits
  // (hours) are converted to $ via the VA's hourly-equivalent rate;
  // output-based VAs are already in dollars. Precedence for the projection:
  // monthly limit (scaled to the range) → weekly × weeks in range → daily ×
  // working days in range.
  const budgetData = useMemo(() => {
    const rows = vaProfiles
      .filter((p) => (filterVa ? p.id === filterVa : true))
      .map((p) => {
        const type = vaBudgetType(p);
        const outputBased = type === "output_based";
        // A monthly-salaried person with NO budget limits configured (e.g.
        // the Founder) isn't working against an hours cap at all — they're
        // paid the same amount regardless of hours, so there's no "budget"
        // to track, only their known salary. Being paid monthly alone isn't
        // enough to qualify: some VAs are paid a monthly rate but still have
        // a real hours budget configured (shift/daily/weekly/monthly limits)
        // — those stay hours-tracked like anyone else.
        const hasAnyLimit =
          shiftHoursFromProfile(p) != null ||
          p.daily_budget_limit != null ||
          p.weekly_budget_limit != null ||
          p.monthly_budget_limit != null;
        const salaried = !outputBased && p.pay_rate_type === "monthly" && !hasAnyLimit;
        const unit: "hours" | "dollars" = outputBased || salaried ? "dollars" : "hours";
        const hourlyRate = hourlyRateFromProfile(p);

        if (salaried) {
          const salary = p.pay_rate > 0 ? p.pay_rate : null;
          return {
            userId: p.id,
            name: p.full_name,
            type: "salaried" as const,
            unit,
            daily: null,
            weekly: null,
            monthly: salary,
            hourlyRate: null,
            projected: salary,
            hasLimit: true,
          };
        }

        // Limits in their native unit (hours for time-based, $ for output-based)
        const daily = outputBased ? p.daily_budget_limit ?? null : shiftHoursFromProfile(p);
        const weekly = p.weekly_budget_limit ?? null;
        const monthly = p.monthly_budget_limit ?? null;

        // Amount in the native unit for the SELECTED RANGE, using precedence
        const rangeNative =
          monthly != null ? monthly * rangeMetrics.monthFractionInRange
          : weekly != null ? weekly * rangeMetrics.weeksInRange
          : daily != null ? daily * rangeMetrics.workDaysInRange
          : null;

        // Convert to projected $ (time-based needs the hourly rate)
        let projected: number | null = null;
        if (rangeNative != null) {
          projected = outputBased
            ? rangeNative
            : hourlyRate != null
              ? rangeNative * hourlyRate
              : null;
        }

        return {
          userId: p.id,
          name: p.full_name,
          type,
          unit,
          daily,
          weekly,
          monthly,
          hourlyRate,
          projected,
          hasLimit: daily != null || weekly != null || monthly != null,
        };
      })
      .sort((a, b) => (b.projected ?? 0) - (a.projected ?? 0));

    const totalProjected = rows.reduce((s, r) => s + (r.projected ?? 0), 0);
    const anyMissingRate = rows.some((r) => r.hasLimit && r.projected == null);
    const configuredCount = rows.filter((r) => r.hasLimit).length;

    return { rows, totalProjected, anyMissingRate, configuredCount };
  }, [vaProfiles, filterVa, rangeMetrics]);

  const startEditingBudget = (userId: string, field: "daily" | "weekly" | "monthly", currentValue: number | null) => {
    setEditingBudgetCell({ userId, field });
    setBudgetEditValue(currentValue != null ? String(currentValue) : "");
    setBudgetEditError(null);
  };

  const cancelEditingBudget = () => {
    setEditingBudgetCell(null);
    setBudgetEditValue("");
    setBudgetEditError(null);
  };

  const saveBudgetEdit = async () => {
    if (!editingBudgetCell) return;
    const { userId, field } = editingBudgetCell;
    const profile = profiles.find((p) => p.id === userId);
    if (!profile) return;

    const trimmed = budgetEditValue.trim();
    const value = trimmed ? Number(trimmed) : null;
    if (value != null && !Number.isFinite(value)) {
      setBudgetEditError("Not a valid number.");
      return;
    }

    const outputBased = vaBudgetType(profile) === "output_based";
    const hasAnyLimit =
      shiftHoursFromProfile(profile) != null ||
      profile.daily_budget_limit != null ||
      profile.weekly_budget_limit != null ||
      profile.monthly_budget_limit != null;
    const salaried = !outputBased && profile.pay_rate_type === "monthly" && !hasAnyLimit;
    // A salaried VA has no budget cap to edit — the "Monthly" cell here IS
    // their salary, the same pay_rate Team Management edits, not a separate
    // limit. Daily/Weekly aren't editable for them (see renderBudgetCell).
    const updates: Record<string, number | string | null> =
      salaried
        ? { pay_rate: value }
        : field === "daily"
        ? outputBased
          ? { daily_budget_limit: value }
          // Direct-hours entry, same as Team Management's "Hours" mode — clears
          // any Time Range so the two never disagree (shift_hours takes
          // precedence, but a stale range left behind is just confusing).
          : { shift_hours: value, shift_start: null, shift_end: null }
        : field === "weekly"
          ? { weekly_budget_limit: value }
          : { monthly_budget_limit: value };

    setSavingBudgetCell(true);
    setBudgetEditError(null);
    if (salaried) {
      // The salary is a pay amount: it lives in the private pay table, which
      // only the server writes (finance-checked in /api/users).
      const res = await fetch("/api/users", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: userId, pay_rate: value }),
      }).catch(() => null);
      setSavingBudgetCell(false);
      if (!res?.ok) {
        const msg = res ? ((await res.json().catch(() => null)) as { error?: string } | null)?.error : null;
        setBudgetEditError(`Couldn't save: ${msg ?? "network error"}`);
        return;
      }
    } else {
      const { data, error } = await supabase.from("profiles").update(updates).eq("id", userId).select("id");
      setSavingBudgetCell(false);

      if (error) {
        setBudgetEditError(`Couldn't save: ${error.message}`);
        return;
      }
      if (!data || data.length === 0) {
        setBudgetEditError("Save didn't apply — you may not have permission to edit this profile.");
        return;
      }
    }

    setProfiles((prev) => prev.map((p) => (p.id === userId ? { ...p, ...updates } as ProfileRow : p)));
    cancelEditingBudget();
  };

  const renderBudgetCell = (row: (typeof budgetData.rows)[number], field: "daily" | "weekly" | "monthly") => {
    const value = field === "daily" ? row.daily : field === "weekly" ? row.weekly : row.monthly;
    const isEditing = editingBudgetCell?.userId === row.userId && editingBudgetCell.field === field;

    // Salaried VAs have no daily/weekly concept — only Monthly (their salary) is editable.
    if (row.type === "salaried" && field !== "monthly") {
      return <span className="text-bark/40">—</span>;
    }

    // A peso-paid VA's money limits are shown here converted to dollars, so
    // editing them in place would save dollars over pesos. Hours are fine.
    const pesoMoneyCell = row.unit === "dollars" && normalizePayCurrency(profiles.find((p) => p.id === row.userId)?.pay_currency) === "PHP";
    if (pesoMoneyCell) {
      return (
        <span className="text-bark" title="Paid in pesos — shown here in dollars. Edit it in Team Management.">
          {fmtLimit(value, row.unit)}
        </span>
      );
    }

    if (!isEditing) {
      return (
        <button
          onClick={() => startEditingBudget(row.userId, field, value)}
          className="cursor-pointer text-bark hover:text-terracotta hover:underline transition-colors"
          title="Click to edit"
        >
          {fmtLimit(value, row.unit)}
        </button>
      );
    }

    return (
      <div className="flex flex-col items-end gap-1">
        <div className="flex items-center gap-1">
          <input
            type="number"
            step="0.01"
            autoFocus
            value={budgetEditValue}
            onChange={(e) => setBudgetEditValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveBudgetEdit();
              if (e.key === "Escape") cancelEditingBudget();
            }}
            placeholder={row.unit === "dollars" ? "$" : "hours"}
            className="w-20 rounded border border-terracotta px-1.5 py-0.5 text-[11px] text-right outline-none"
          />
          <button onClick={saveBudgetEdit} disabled={savingBudgetCell} className="cursor-pointer text-sm font-bold text-sage disabled:opacity-50">
            {savingBudgetCell ? "…" : "✓"}
          </button>
          <button onClick={cancelEditingBudget} className="cursor-pointer text-sm text-bark hover:text-terracotta">&times;</button>
        </div>
        {budgetEditError && <p className="max-w-[160px] text-right text-[10px] text-terracotta">{budgetEditError}</p>}
      </div>
    );
  };

  /* ── Projected Expenses — Totals ─────────────────────── */
  // Scoped to the selected range like every other section: a one-time item
  // only counts if it's actually dated inside the range, a recurring one
  // only counts if it's active at some point during it, and the recurring
  // total is scaled to how much of it falls in the range rather than always
  // showing a flat "per month" number regardless of what's picked up top.
  const projectedExpenseData = useMemo(() => {
    const activeInRange = [...projectedExpenses]
      .filter((e) => {
        if (e.frequency === "one_time") {
          return Boolean(e.start_date) && e.start_date >= startDate && e.start_date <= endDate;
        }
        // Recurring: active if its own [start, end) overlaps the selected range.
        const startsBeforeRangeEnds = !e.start_date || e.start_date <= endDate;
        const endsAfterRangeStarts = !e.end_date || e.end_date >= startDate;
        return startsBeforeRangeEnds && endsAfterRangeStarts;
      })
      .sort((a, b) => (a.start_date || "").localeCompare(b.start_date || ""));
    const lineTotal = (e: ProjectedExpense) => (Number(e.amount) || 0) * (Number(e.quantity) || 0);
    // Recurring amounts scaled to how much of the selected range they cover;
    // one-time amounts count in full since they're already range-filtered above.
    const scaledTotal = (e: ProjectedExpense) => {
      const t = lineTotal(e);
      if (e.frequency === "monthly") return t * rangeMetrics.monthFractionInRange;
      if (e.frequency === "weekly") return t * rangeMetrics.weeksInRange;
      return t;
    };
    const total = activeInRange.reduce((s, e) => s + scaledTotal(e), 0);
    const monthlyRecurring = activeInRange
      .filter((e) => e.frequency === "monthly" || e.frequency === "weekly")
      .reduce((s, e) => s + scaledTotal(e), 0);
    const oneTimeTotal = activeInRange
      .filter((e) => e.frequency === "one_time")
      .reduce((s, e) => s + lineTotal(e), 0);
    return { rows: activeInRange, total, monthlyRecurring, oneTimeTotal, lineTotal, scaledTotal };
  }, [projectedExpenses, startDate, endDate, rangeMetrics]);

  /* ── Unique accounts for filter (active only) ──────────── */
  const activeAccountNames = useMemo(() => {
    const activeSet = new Set(activeAccounts.map((a) => a.name));
    return Array.from(activeSet).sort();
  }, [activeAccounts]);

  /* ── Save handlers ──────────────────────────────────── */

  const savePesoRate = async () => {
    const rate = parsePhpPerUsd(pesoRateInput);
    if (rate == null) { setPesoRateMsg({ type: "err", text: "Enter pesos per $1, e.g. 58.50." }); return; }
    setSavingPesoRate(true);
    setPesoRateMsg(null);
    // Saved server-side — the table's own update policy only admits role
    // 'admin', which silently rejected founders/accounting from the browser.
    let errorText: string | null = null;
    try {
      const res = await fetch("/api/peso-rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ php_per_usd: rate }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) errorText = json.error || "Couldn't save the peso rate.";
    } catch {
      errorText = "Network error — try again.";
    }
    setSavingPesoRate(false);
    if (errorText) {
      setPesoRateMsg({ type: "err", text: errorText });
      return;
    }
    setPesoRateMsg({ type: "ok", text: "Saved." });
    // Every peso amount is converted at load, so reload to apply it.
    fetchData();
  };

  const saveVaPayment = async (vaId: string, form: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; notes: string;
    period_start: string; period_end: string;
    exchange_rate?: string;
  }) => {
    const currency = normalizePayCurrency(profiles.find((p) => p.id === vaId)?.pay_currency);
    const { error } = await supabase.from("va_payments").insert({
      va_id: vaId,
      amount: parseFloat(form.amount),
      currency,
      exchange_rate: currency === "PHP" ? parsePhpPerUsd(form.exchange_rate) : null,
      payment_date: form.payment_date,
      payment_method: form.payment_method,
      confirmation_number: form.confirmation_number || null,
      period_start: startDate,
      period_end: endDate,
      notes: form.notes || null,
    });
    if (error) { alert("Error saving payment: " + error.message); return; }
    setShowVaPaymentModal(null);
    fetchData();
  };

  const saveClientPayment = async (account: string, form: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; client_name: string; notes: string;
  }) => {
    const { error } = await supabase.from("financial_payments").insert({
      account,
      client_name: form.client_name || null,
      amount: parseFloat(form.amount),
      payment_date: form.payment_date,
      payment_method: form.payment_method,
      confirmation_number: form.confirmation_number || null,
      notes: form.notes || null,
    });
    if (error) { alert("Error saving payment: " + error.message); return; }
    setShowClientPaymentModal(null);
    fetchData();
  };

  const saveExpense = async (form: {
    description: string; amount: string; expense_date: string;
    category: string; account: string; is_reimbursable: boolean; notes: string;
    settled_date: string; date_recorded: string; date_billed: string;
    is_recurring: boolean; recurrence_end_date: string;
  }) => {
    const payload = {
      account: form.account || null,
      description: form.description,
      amount: parseFloat(form.amount),
      expense_date: form.expense_date,
      category: form.category,
      is_reimbursable: form.is_reimbursable,
      notes: form.notes || null,
      settled_date: form.settled_date || null,
      date_recorded: form.date_recorded || null,
      date_billed: form.date_billed || null,
      is_recurring: form.is_recurring,
      recurrence_end_date: form.recurrence_end_date || null,
    };
    const { error } = editingExpense
      ? await supabase.from("financial_expenses").update(payload).eq("id", editingExpense.id)
      : await supabase.from("financial_expenses").insert({ ...payload, reimbursed: false });
    if (error) { alert("Error saving expense: " + error.message); return; }
    setShowExpenseModal(false);
    setEditingExpense(null);
    fetchData();
  };

  const startEditExpense = (exp: ExpenseRow) => {
    setEditingExpense(exp);
    setShowExpenseModal(true);
  };

  const deleteVaPayment = async (paymentId: number) => {
    if (!confirm("Delete this payment record?")) return;
    await supabase.from("va_payments").delete().eq("id", paymentId);
    fetchData();
  };

  const updateVaPayment = async (paymentId: number, form: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; notes: string;
    period_start: string; period_end: string;
    exchange_rate?: string;
  }) => {
    const existing = vaPayments.find((p) => p.id === paymentId);
    const { error } = await supabase.from("va_payments").update({
      amount: parseFloat(form.amount),
      ...(normalizePayCurrency(existing?.currency) === "PHP" ? { exchange_rate: parsePhpPerUsd(form.exchange_rate) } : {}),
      payment_date: form.payment_date,
      payment_method: form.payment_method,
      confirmation_number: form.confirmation_number || null,
      period_start: form.period_start || null,
      period_end: form.period_end || null,
      notes: form.notes || null,
    }).eq("id", paymentId);
    if (error) { alert("Error updating payment: " + error.message); return; }
    setEditingVaPayment(null);
    fetchData();
  };

  const deleteClientPayment = async (paymentId: number) => {
    if (!confirm("Delete this payment record?")) return;
    await supabase.from("financial_payments").delete().eq("id", paymentId);
    fetchData();
  };

  const deleteExpense = async (expenseId: number) => {
    if (!confirm("Delete this expense?")) return;
    await supabase.from("financial_expenses").delete().eq("id", expenseId);
    fetchData();
  };

  const toggleReimbursed = async (expenseId: number, current: boolean) => {
    await supabase.from("financial_expenses").update({ reimbursed: !current }).eq("id", expenseId);
    fetchData();
  };

  /* ── Projected Expense handlers (projected_expenses table) ── */

  const saveProjectedExpense = async (form: Omit<ProjectedExpense, "id">, id?: string) => {
    const payload = {
      description: form.description,
      amount: form.amount,
      quantity: form.quantity,
      category: form.category,
      account: form.account || null,
      frequency: form.frequency,
      start_date: form.start_date || null,
      end_date: form.end_date || null,
      notes: form.notes || null,
    };
    const { error } = id
      ? await supabase.from("projected_expenses").update({ ...payload, updated_at: new Date().toISOString() }).eq("id", id)
      : await supabase.from("projected_expenses").insert(payload);
    if (error) { alert("Error saving projected expense: " + error.message); return; }
    setShowProjectedModal(false);
    setEditingProjected(null);
    fetchData();
  };

  const deleteProjectedExpense = async (id: string) => {
    if (!confirm("Delete this projected expense?")) return;
    const { error } = await supabase.from("projected_expenses").delete().eq("id", id);
    if (error) { alert("Error deleting projected expense: " + error.message); return; }
    fetchData();
  };

  /* ── Render ──────────────────────────────────────────── */

  return (
    <div className="space-y-6">
      {unconvertedVaNames.length > 0 && (
        <div className="rounded-lg bg-terracotta-soft px-4 py-3 text-[13px] text-terracotta">
          Paid in pesos with no exchange rate, so left out of these dollar totals: {unconvertedVaNames.join(", ")}.
          Set the Peso Rate (₱ per $1) at the top of this page.
        </div>
      )}

      {/* ── Filters ──────────────────────────────────────── */}
      <div className="rounded-xl border border-sand bg-white p-5">
        <div className="flex flex-wrap items-end gap-4">
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              Period
            </label>
            <select
              value={periodValue}
              onChange={(e) => applyPeriod(e.target.value)}
              className="rounded-lg border border-sand bg-white px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta cursor-pointer"
            >
              {periodValue === "custom" && <option value="custom">Custom range</option>}
              {periodYears.map((year) => (
                <optgroup key={year} label={String(year)}>
                  <option value={`${year}-full`}>Full Year {year}</option>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((month) => (
                    <option key={month} value={`${year}-${String(month).padStart(2, "0")}`}>
                      {new Date(year, month - 1, 1).toLocaleString("en-US", { month: "long" })} {year}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              From
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="rounded-lg border border-sand px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta"
            />
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              To
            </label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="rounded-lg border border-sand px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta"
            />
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              VA
            </label>
            <select
              value={filterVa}
              onChange={(e) => setFilterVa(e.target.value)}
              className="rounded-lg border border-sand px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta"
            >
              <option value="">All VAs</option>
              {vaProfiles.filter(shownInFilters).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.full_name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              Account
            </label>
            <select
              value={filterAccount}
              onChange={(e) => setFilterAccount(e.target.value)}
              className="rounded-lg border border-sand px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta"
            >
              <option value="">All Accounts</option>
              {activeAccountNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <button
            onClick={() => {
              const m = getMonthRange();
              setStartDate(toDateInputValue(m.start));
              setEndDate(toDateInputValue(m.end));
              setFilterVa("");
              setFilterAccount("");
            }}
            className="rounded-lg border border-sand px-3 py-1.5 text-[11px] font-medium text-bark hover:border-terracotta hover:text-terracotta transition-colors cursor-pointer"
          >
            Reset
          </button>
          <div className="ml-auto">
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-bark">
              Peso Rate (₱ per $1)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                step="0.01"
                min="0"
                value={pesoRateInput}
                onChange={(e) => { setPesoRateInput(e.target.value); setPesoRateMsg(null); }}
                onKeyDown={(e) => { if (e.key === "Enter") savePesoRate(); }}
                placeholder="e.g. 58.50"
                className="w-28 rounded-lg border border-sand px-3 py-1.5 text-[13px] text-espresso outline-none focus:border-terracotta"
              />
              <button
                onClick={savePesoRate}
                disabled={savingPesoRate || pesoRateInput === (phpPerUsd != null ? String(phpPerUsd) : "")}
                className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
              >
                {savingPesoRate ? "Saving…" : "Save"}
              </button>
            </div>
            <p className={`mt-1 text-[10px] ${pesoRateMsg?.type === "err" ? "text-terracotta" : "text-stone"}`}>
              {pesoRateMsg?.text ?? "For VAs paid in pesos. Sent paystubs keep their own rate."}
            </p>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="space-y-4">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="h-48 animate-pulse rounded-xl border border-sand bg-white" />
          ))}
        </div>
      ) : (
        <>
          {/* ── Budgeting — Projected VA Cost ─────────────── */}
          <Section title="Budgeting — Projected VA Cost">
            <div className="px-5 pt-4">
              <p className="text-[11px] text-bark/70">
                Expected monthly cost from each VA&apos;s assigned budget. Hours-based limits are
                converted to $ using the VA&apos;s hourly-equivalent rate. Click any Daily/Weekly/Monthly
                value to edit it directly — same fields as Team Management&apos;s Budget and Limit.
                Salaried team members (Monthly pay rate) show their salary directly — click Monthly to
                update it, same field Team Management uses.
              </p>
            </div>
            {budgetData.rows.length === 0 ? (
              <EmptyState text="No active VAs to budget yet." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3">VA</th>
                      <th className="px-3 py-3">Type</th>
                      <th className="px-3 py-3 text-right">Daily</th>
                      <th className="px-3 py-3 text-right">Weekly</th>
                      <th className="px-3 py-3 text-right">Monthly</th>
                      <th className="px-3 py-3 text-right">Projected / mo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {budgetData.rows.map((row) => (
                      <tr key={row.userId} className="hover:bg-parchment/20 transition-colors">
                        <td className="px-4 py-3 font-semibold text-espresso">{row.name}</td>
                        <td className="px-3 py-3">
                          <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            row.type === "output_based"
                              ? "bg-plum-soft text-plum"
                              : row.type === "salaried"
                              ? "bg-amber-soft text-amber"
                              : "bg-slate-blue-soft text-slate-blue"
                          }`}>
                            {row.type === "output_based" ? "Output" : row.type === "salaried" ? "Salary" : "Time"}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-right text-bark">{renderBudgetCell(row, "daily")}</td>
                        <td className="px-3 py-3 text-right text-bark">{renderBudgetCell(row, "weekly")}</td>
                        <td className="px-3 py-3 text-right text-bark">{renderBudgetCell(row, "monthly")}</td>
                        <td className="px-3 py-3 text-right font-semibold">
                          {row.projected != null ? (
                            <span className="text-terracotta">{fmtMoney(row.projected)}</span>
                          ) : row.hasLimit && phpPerUsd == null && normalizePayCurrency(profiles.find((p) => p.id === row.userId)?.pay_currency) === "PHP" ? (
                            // Paid in pesos and no peso rate yet — the pay rate is fine,
                            // it just can't be shown in dollars until the rate is set.
                            <span className="italic text-terracotta" title="Paid in pesos — set the Peso Rate at the top of this page to see this in dollars">Set peso rate ↑</span>
                          ) : row.hasLimit ? (
                            <span className="italic text-bark/50" title="No pay rate set for this VA">Rate not set</span>
                          ) : (
                            <span className="italic text-bark/40">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" colSpan={5}>
                        Total Projected Monthly VA Cost
                        {budgetData.anyMissingRate && (
                          <span className="ml-2 text-[10px] font-normal text-amber-600">Some rates not set</span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right text-terracotta">{fmtMoney(budgetData.totalProjected)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Projected Expenses ─────────────────────────── */}
          <Section
            title="Projected Expenses"
            action={
              <button
                onClick={() => { setEditingProjected(null); setShowProjectedModal(true); }}
                className="rounded-lg bg-sage px-3 py-1 text-[11px] font-semibold text-white hover:bg-sage/80 transition-colors cursor-pointer"
              >
                + Add Projected Expense
              </button>
            }
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 p-5 pb-0">
              <SummaryCard
                label="Total Projected"
                value={fmtMoney(projectedExpenseData.total)}
                sub={projectedExpenseData.rows.length + " items"}
                color="text-amber-600"
              />
              <SummaryCard
                label="One-time"
                value={fmtMoney(projectedExpenseData.oneTimeTotal)}
                sub="non-recurring"
                color="text-slate-blue"
              />
              <SummaryCard
                label="Recurring / month"
                value={fmtMoney(projectedExpenseData.monthlyRecurring)}
                sub="monthly-equivalent"
                color="text-terracotta"
              />
            </div>
            {projectedExpenseData.rows.length === 0 ? (
              <EmptyState text="No projected expenses yet. Add one to plan what to expect." />
            ) : (
              <div className="overflow-x-auto mt-4">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3">Date</th>
                      <th className="px-3 py-3">Description</th>
                      <th className="px-3 py-3">Category</th>
                      <th className="px-3 py-3">Account</th>
                      <th className="px-3 py-3 text-center">Frequency</th>
                      <th className="px-3 py-3 text-right">Amount</th>
                      <th className="px-3 py-3 text-right">Qty</th>
                      <th className="px-3 py-3 text-right">Total</th>
                      <th className="px-3 py-3 w-8"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {projectedExpenseData.rows.map((e) => (
                      <tr key={e.id} className="hover:bg-parchment/20 transition-colors">
                        <td className="px-4 py-3 text-bark text-[11px]">
                          {e.start_date ? fmtDate(e.start_date, timezone) : "—"}
                          {e.end_date && e.end_date !== e.start_date ? ` – ${fmtDate(e.end_date, timezone)}` : ""}
                        </td>
                        <td className="px-3 py-3 text-espresso font-medium">
                          {e.description}
                          {e.notes && <span className="block text-[10px] text-bark/60">{e.notes}</span>}
                        </td>
                        <td className="px-3 py-3 text-bark capitalize">{e.category || "—"}</td>
                        <td className="px-3 py-3 text-bark">{e.account || "—"}</td>
                        <td className="px-3 py-3 text-center text-bark text-[11px]">
                          {PROJECTED_FREQUENCIES.find((f) => f.value === e.frequency)?.label ?? e.frequency}
                        </td>
                        <td className="px-3 py-3 text-right text-bark">{fmtMoney(Number(e.amount) || 0)}</td>
                        <td className="px-3 py-3 text-right text-bark">{e.quantity}</td>
                        <td className="px-3 py-3 text-right font-semibold text-amber-600">
                          {fmtMoney(projectedExpenseData.lineTotal(e))}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() => { setEditingProjected(e); setShowProjectedModal(true); }}
                              className="text-bark/40 hover:text-terracotta text-[10px] cursor-pointer"
                              title="Edit"
                            >
                              ✏️
                            </button>
                            <button
                              onClick={() => deleteProjectedExpense(e.id)}
                              className="text-red-400 hover:text-red-600 text-[10px] cursor-pointer"
                              title="Delete"
                            >
                              ✕
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" colSpan={7}>Total Projected</td>
                      <td className="px-3 py-3 text-right text-amber-600">{fmtMoney(projectedExpenseData.total)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Summary Cards — Organized by Paid/Collected vs Payable/Receivable ── */}
          <Section title="Financial Summary">
          <div className="space-y-3 p-5">
            {/* Row 1: What's been paid & collected (done) */}
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark/60 mb-2 px-1">Paid & Collected</div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <SummaryCard
                  label="Collected from Clients"
                  value={fmtMoney(profitData.collected)}
                  sub={`of ${fmtMoney(profitData.revenue)} billed`}
                  color="text-emerald-600"
                />
                <SummaryCard
                  label="Total VA Payments"
                  value={fmtMoney(profitData.vaPaid)}
                  sub={`of ${fmtMoney(profitData.cost)} earned`}
                  color="text-emerald-600"
                />
                <SummaryCard
                  label="Expenses Paid"
                  value={fmtMoney(profitData.expenseTotal)}
                  sub={expenses.length + " entries"}
                  color="text-amber-600"
                />
                <SummaryCard
                  // "Net Margin" and "Revenue" are the right accounting words
                  // and the wrong dashboard ones: revenue reads as takings
                  // after costs to most people, which is what profit is. Say
                  // which is which instead of assuming the vocabulary.
                  label="Net Profit"
                  value={fmtMoney(profitData.netCash)}
                  sub={
                    profitData.revenue <= 0
                      ? "nothing billed this month"
                      : profitData.vaPayable > 0.01
                        // Profit counts what actually went out this month, so
                        // work already done but not yet paid for isn't in it.
                        // Say so on the tile rather than leaving the figure to
                        // look like the final answer.
                        ? `${profitData.marginCash.toFixed(1)}% margin · ${fmtMoney(profitData.vaPayable)} still owed to VAs`
                        : `after VA pay & expenses · ${profitData.marginCash.toFixed(1)}% margin`
                  }
                  color={profitData.netCash >= 0 ? "text-sage" : "text-red-500"}
                />
              </div>
            </div>
            {/* Row 2: What's still owed (outstanding) */}
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-bark/60 mb-2 px-1">Payable & Receivable</div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <SummaryCard
                  label="Receivable from Clients"
                  value={fmtMoney(profitData.receivable)}
                  sub={profitData.receivable > 0 ? "clients still owe" : "all collected"}
                  color={profitData.receivable > 0 ? "text-amber-600" : "text-sage"}
                />
                <SummaryCard
                  // Paying more than the period's logged work comes to isn't
                  // "all paid up" — it's an overpayment, and printing it as a
                  // negative under that label hid it. Over a year it reached
                  // −$4,137.54: $12,001.66 paid against $7,864.12 earned,
                  // because logged hours fall well short of the work done.
                  label={profitData.vaPayable < -0.01 ? "Paid Ahead of Logged Work" : "Payable to VAs"}
                  value={fmtMoney(Math.abs(profitData.vaPayable))}
                  sub={
                    profitData.vaPayable > 0.01
                      ? "still owed to VAs"
                      : profitData.vaPayable < -0.01
                        ? "paid more than the hours logged"
                        : "all paid up"
                  }
                  color={profitData.vaPayable > 0.01 ? "text-amber-600" : profitData.vaPayable < -0.01 ? "text-amber-600" : "text-sage"}
                />
                <SummaryCard
                  label="Billed"
                  value={fmtMoney(profitData.revenue)}
                  sub={revenueData.hasUnsetRates ? "invoices issued · some rates not set" : "invoices issued, before costs"}
                  color="text-sage"
                />
                <SummaryCard
                  label="Total Hours"
                  value={fmtHours(categoryData.totalMs)}
                  sub={filteredLogs.length + " entries"}
                  color="text-slate-blue"
                />
              </div>
            </div>
          </div>
          </Section>

          {/* ── Reimbursable Expenses Summary ──── */}
          <Section title="Reimbursable Expenses — Summary">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 mb-4">
              <SummaryCard
                label="Total Reimbursable"
                value={fmtMoney(expenseData.reimbursableTotal)}
                sub={expenses.filter(e => e.is_reimbursable).length + " items"}
                color="text-amber-600"
              />
              <SummaryCard
                label="Settled"
                value={fmtMoney(expenseData.reimbursedTotal)}
                sub={expenses.filter(e => e.reimbursed).length + " items"}
                color="text-sage"
              />
              <SummaryCard
                label="Pending Settlement"
                value={fmtMoney(expenseData.reimbursableTotal - expenseData.reimbursedTotal)}
                sub={expenses.filter(e => e.is_reimbursable && !e.reimbursed).length + " items"}
                color={(expenseData.reimbursableTotal - expenseData.reimbursedTotal) > 0 ? "text-amber-600" : "text-sage"}
              />
              <SummaryCard
                label="Business Expenses"
                value={fmtMoney(expenseData.businessTotal)}
                sub={expenses.filter(e => !e.is_reimbursable).length + " items"}
                color="text-slate-600"
              />
            </div>
            {expenses.filter(e => e.is_reimbursable).length === 0 ? (
              <EmptyState text="No reimbursable expenses for this period." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3">Date</th>
                      <th className="px-3 py-3">Description</th>
                      <th className="px-3 py-3">Account</th>
                      <th className="px-3 py-3 text-right">Amount</th>
                      <th className="px-3 py-3 text-center">Settled</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {expenses.filter(e => e.is_reimbursable).map((exp) => (
                      <tr key={exp.id} className="hover:bg-parchment/20 transition-colors">
                        <td className="px-4 py-3 text-bark text-[11px]">{exp.expense_date}</td>
                        <td className="px-3 py-3 text-espresso font-medium">{exp.description}</td>
                        <td className="px-3 py-3 text-bark">{exp.account || "—"}</td>
                        <td className="px-3 py-3 text-right font-semibold text-amber-600">{fmtMoney(Number(exp.amount))}</td>
                        <td className="px-3 py-3 text-center">
                          {exp.reimbursed ? (
                            <span className="inline-block rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">Settled</span>
                          ) : (
                            <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">Pending</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" colSpan={3}>Total Reimbursable</td>
                      <td className="px-3 py-3 text-right text-amber-600">{fmtMoney(expenseData.reimbursableTotal)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Revenue (Client Collectibles) — Expandable ──── */}
          <Section
            title="Revenue — Client Collectibles"
            action={
              <button
                onClick={() => setShowClientPaymentModal("")}
                className="rounded-lg bg-sage px-3 py-1 text-[11px] font-semibold text-white hover:bg-sage/80 transition-colors cursor-pointer"
              >
                + Add Payment
              </button>
            }
          >
            {revenueData.rows.length === 0 ? (
              <EmptyState text="No time logs found for this period." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3 w-5"></th>
                      <th className="px-2 py-3">Account</th>
                      <th className="px-3 py-3">Clients</th>
                      <th className="px-3 py-3 text-right">Hours</th>
                      <th className="px-3 py-3 text-right">Rate</th>
                      <th className="px-3 py-3 text-right">Owed</th>
                      <th className="px-3 py-3 text-right">Collected</th>
                      <th className="px-3 py-3 text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {revenueData.rows.map((row) => (
                      <Fragment key={row.account}>
                        <tr
                          onClick={() => toggleAccount(row.account)}
                          className="hover:bg-parchment/20 transition-colors cursor-pointer"
                        >
                          <td className="px-4 py-3 text-bark">
                            <span className={`inline-block transition-transform ${expandedAccounts.has(row.account) ? "rotate-90" : ""}`}>
                              ▶
                            </span>
                          </td>
                          <td className="px-2 py-3 font-semibold text-espresso">{row.account}</td>
                          <td className="px-3 py-3 text-bark">{row.clients}</td>
                          <td className="px-3 py-3 text-right font-medium text-espresso">
                            {fmtHours(row.ms)}
                          </td>
                          <td className="px-3 py-3 text-right text-bark">
                            {row.rate != null ? `${fmtMoney(row.rate)}/hr` : (
                              <span className="italic text-bark/50">Not set</span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-semibold">
                            {row.amount != null ? (
                              <span className="text-sage">{fmtMoney(row.amount)}</span>
                            ) : (
                              <span className="italic text-bark/50">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-medium text-emerald-600">
                            {fmtMoney(row.collected)}
                          </td>
                          <td className="px-3 py-3 text-right font-semibold">
                            {row.balance != null ? (
                              <span className={row.balance > 0 ? "text-amber-600" : "text-sage"}>
                                {fmtMoney(row.balance)}
                              </span>
                            ) : (
                              <span className="italic text-bark/50">—</span>
                            )}
                          </td>
                        </tr>
                        {expandedAccounts.has(row.account) && (
                          <tr>
                            <td colSpan={8} className="bg-parchment/10 px-6 py-4">
                              <div className="space-y-3">
                                {/* Payment History */}
                                <div className="flex items-center justify-between">
                                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-bark">
                                    Payment History
                                  </h4>
                                  <button
                                    onClick={(e) => { e.stopPropagation(); setShowClientPaymentModal(row.account); }}
                                    className="rounded bg-sage px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-sage/80 cursor-pointer"
                                  >
                                    + Add Payment
                                  </button>
                                </div>
                                {row.payments.length === 0 ? (
                                  <p className="text-[11px] text-bark/50 italic">No payments recorded.</p>
                                ) : (
                                  <table className="w-full text-[11px]">
                                    <thead>
                                      <tr className="text-[9px] font-semibold uppercase tracking-wider text-bark/60">
                                        <th className="py-1 text-left">Date</th>
                                        <th className="py-1 text-left">Method</th>
                                        <th className="py-1 text-left">Confirmation #</th>
                                        <th className="py-1 text-right">Amount</th>
                                        <th className="py-1 text-left">Notes</th>
                                        <th className="py-1 w-8"></th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {row.payments.map((p) => (
                                        <tr key={p.id} className="border-t border-parchment/50">
                                          <td className="py-1.5 text-espresso">{fmtDateFull(p.payment_date, timezone)}</td>
                                          <td className="py-1.5 text-bark">{methodLabel(p.payment_method)}</td>
                                          <td className="py-1.5 text-bark">{p.confirmation_number || "—"}</td>
                                          <td className="py-1.5 text-right font-semibold text-emerald-600">{fmtMoney(Number(p.amount))}</td>
                                          <td className="py-1.5 text-bark/70 max-w-[150px] truncate">{p.notes || "—"}</td>
                                          <td className="py-1.5">
                                            {p.source === "manual" ? (
                                              <button
                                                onClick={(e) => { e.stopPropagation(); deleteClientPayment(p.id); }}
                                                className="text-red-400 hover:text-red-600 text-[10px] cursor-pointer"
                                                title="Delete"
                                              >
                                                ✕
                                              </button>
                                            ) : (
                                              <span className="text-bark/30 text-[9px]" title="Recorded on the invoice — edit or delete it from the Invoices page">
                                                invoice
                                              </span>
                                            )}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" />
                      <td className="px-2 py-3" colSpan={2}>
                        Total Revenue
                      </td>
                      <td className="px-3 py-3 text-right">{fmtHours(revenueData.totalMs)}</td>
                      <td className="px-3 py-3" />
                      <td className="px-3 py-3 text-right text-sage">
                        {fmtMoney(revenueData.totalAmount)}
                      </td>
                      <td className="px-3 py-3 text-right text-emerald-600">
                        {fmtMoney(revenueData.totalCollected)}
                      </td>
                      <td className="px-3 py-3 text-right">
                        {fmtMoney(revenueData.totalAmount - revenueData.totalCollected)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── VA Costs — Expandable ─────────────────────── */}
          <Section
            title="VA Costs — What You Pay"
            action={
              <button
                onClick={() => setShowTimeLogUpload(true)}
                className="rounded-lg border border-terracotta px-3 py-1 text-[11px] font-semibold text-terracotta hover:bg-terracotta/5 transition-colors cursor-pointer"
              >
                ↑ Upload Time Logs
              </button>
            }
          >
            {vaCostData.rows.length === 0 ? (
              <EmptyState text="No VA activity found for this period." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3 w-5"></th>
                      <th className="px-2 py-3">VA</th>
                      <th className="px-3 py-3 text-right">Paid Hours</th>
                      <th className="px-3 py-3 text-right">Rate</th>
                      <th className="px-3 py-3 text-right">Fixed Tasks</th>
                      <th className="px-3 py-3 text-right">Total Earned</th>
                      <th className="px-3 py-3 text-right">Paid</th>
                      <th className="px-3 py-3 text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {vaCostData.rows.map((row) => (
                      <Fragment key={row.userId}>
                        <tr
                          onClick={() => toggleVa(row.userId)}
                          className="hover:bg-parchment/20 transition-colors cursor-pointer"
                        >
                          <td className="px-4 py-3 text-bark">
                            <span className={`inline-block transition-transform ${expandedVas.has(row.userId) ? "rotate-90" : ""}`}>
                              ▶
                            </span>
                          </td>
                          <td className="px-2 py-3 font-semibold text-espresso">{row.name}</td>
                          <td className="px-3 py-3 text-right font-medium text-espresso">
                            {fmtHours(row.paidMs)}
                          </td>
                          <td className="px-3 py-3 text-right text-bark">
                            {row.isMonthlyFixed ? (
                              <span title="Fixed monthly salary from Team Management">{fmtMoney(row.monthlyFixedPay)}/mo</span>
                            ) : (
                              `${fmtMoney(row.hourlyRate)}/hr`
                            )}
                          </td>
                          <td className="px-3 py-3 text-right text-bark">
                            {row.fixedPay > 0 ? fmtMoney(row.fixedPay) : row.customTotal > 0 ? fmtMoney(row.customTotal) : "—"}
                          </td>
                          <td className="px-3 py-3 text-right font-semibold text-terracotta">
                            {fmtMoney(row.grossPay)}
                          </td>
                          <td className="px-3 py-3 text-right font-medium text-emerald-600">
                            {fmtMoney(row.totalPaid)}
                          </td>
                          <td className="px-3 py-3 text-right font-semibold">
                            <span className={row.balance > 0.01 ? "text-amber-600" : "text-sage"}>
                              {fmtMoney(row.balance)}
                            </span>
                          </td>
                        </tr>
                        {expandedVas.has(row.userId) && (
                          <tr>
                            <td colSpan={8} className="bg-parchment/10 px-6 py-4">
                              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                                {/* Day-by-day breakdown */}
                                <div>
                                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-bark mb-2">
                                    Daily Breakdown
                                  </h4>
                                  <table className="w-full text-[11px]">
                                    <thead>
                                      <tr className="text-[9px] font-semibold uppercase tracking-wider text-bark/60">
                                        <th className="py-1 text-left">Date</th>
                                        <th className="py-1 text-right">Total</th>
                                        <th className="py-1 text-right">Billed</th>
                                        <th className="py-1 text-right">Personal</th>
                                        <th className="py-1 text-right">Amount</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {row.days.map((d) => {
                                        const personalMs = d.ms - d.paidMs;
                                        return (
                                        <tr key={d.date} className="border-t border-parchment/50">
                                          <td className="py-1 text-espresso">{fmtDate(d.date, timezone)}</td>
                                          <td className="py-1 text-right text-bark">{fmtHours(d.ms)}</td>
                                          <td className="py-1 text-right text-sage font-medium">{fmtHours(d.paidMs)}</td>
                                          <td className="py-1 text-right text-clay-rose">{personalMs > 0 ? fmtHours(personalMs) : "—"}</td>
                                          <td className="py-1 text-right font-medium text-espresso">{fmtMoney(d.amount)}</td>
                                        </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>

                                  {/* Fixed tasks (from VA assignments — shows pending/earned) */}
                                  {row.fixedTasks.length > 0 && (
                                    <div className="mt-4">
                                      <h4 className="text-[11px] font-bold uppercase tracking-wider text-bark mb-2">
                                        Fixed Tasks
                                      </h4>
                                      <table className="w-full text-[11px]">
                                        <thead>
                                          <tr className="text-[9px] font-semibold uppercase tracking-wider text-bark/60">
                                            <th className="py-1 text-left">Task</th>
                                            <th className="py-1 text-left">Account</th>
                                            <th className="py-1 text-center">Status</th>
                                            <th className="py-1 text-right">Amount</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {row.fixedTasks.map((t, i) => (
                                            <tr key={i} className="border-t border-parchment/50">
                                              <td className="py-1 text-espresso">{t.task_name}</td>
                                              <td className="py-1 text-bark">{t.account || "—"}</td>
                                              <td className="py-1 text-center">
                                                {t.earned ? (
                                                  <span className="inline-block rounded-full bg-sage-soft px-2 py-0.5 text-[9px] font-semibold text-sage">
                                                    Earned
                                                  </span>
                                                ) : (
                                                  <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[9px] font-semibold text-amber-700">
                                                    Pending
                                                  </span>
                                                )}
                                              </td>
                                              <td className="py-1 text-right font-medium text-espresso">{fmtMoney(t.rate)}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                        <tfoot>
                                          <tr className="border-t border-bark/20 font-semibold">
                                            <td className="py-1" colSpan={3}>Total Fixed</td>
                                            <td className="py-1 text-right text-terracotta">{fmtMoney(row.fixedPay)}</td>
                                          </tr>
                                          {row.earnedFixedPay < row.fixedPay && (
                                            <tr className="text-[10px]">
                                              <td className="py-0.5 text-bark/60" colSpan={3}>Earned so far</td>
                                              <td className="py-0.5 text-right text-sage font-medium">{fmtMoney(row.earnedFixedPay)}</td>
                                            </tr>
                                          )}
                                        </tfoot>
                                      </table>
                                    </div>
                                  )}

                                  {/* Custom paystub line items (fallback when no fixed task-list data) */}
                                  {row.fixedTasks.length === 0 && row.customItems.length > 0 && (
                                    <div className="mt-4">
                                      <h4 className="text-[11px] font-bold uppercase tracking-wider text-bark mb-2">
                                        Custom Paystub Items
                                      </h4>
                                      <table className="w-full text-[11px]">
                                        <thead>
                                          <tr className="text-[9px] font-semibold uppercase tracking-wider text-bark/60">
                                            <th className="py-1 text-left">Description</th>
                                            <th className="py-1 text-right">Rate</th>
                                            <th className="py-1 text-right">Amount</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {row.customItems.map((t, i) => (
                                            <tr key={i} className="border-t border-parchment/50">
                                              <td className="py-1 text-espresso">{t.label || "—"}</td>
                                              <td className="py-1 text-right text-bark">
                                                {t.quantity > 1 ? `${t.quantity}× ${fmtMoney(t.rate)}` : fmtMoney(t.rate)}
                                              </td>
                                              <td className="py-1 text-right font-medium text-espresso">{fmtMoney(t.amount)}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                        <tfoot>
                                          <tr className="border-t border-bark/20 font-semibold">
                                            <td className="py-1" colSpan={2}>Total Custom Items</td>
                                            <td className="py-1 text-right text-terracotta">{fmtMoney(row.customTotal)}</td>
                                          </tr>
                                        </tfoot>
                                      </table>
                                    </div>
                                  )}
                                </div>

                                {/* Payment history + summary */}
                                <div>
                                  {/* Earned vs Paid summary */}
                                  <div className="rounded-lg border border-sand bg-white p-3 mb-3">
                                    <div className="grid grid-cols-3 gap-2 text-center">
                                      <div>
                                        <div className="text-[9px] font-semibold uppercase tracking-wider text-bark">Earned</div>
                                        <div className="text-sm font-bold text-terracotta">{fmtMoney(row.grossPay)}</div>
                                      </div>
                                      <div>
                                        <div className="text-[9px] font-semibold uppercase tracking-wider text-bark">Paid</div>
                                        <div className="text-sm font-bold text-emerald-600">{fmtMoney(row.totalPaid)}</div>
                                      </div>
                                      <div>
                                        <div className="text-[9px] font-semibold uppercase tracking-wider text-bark">Balance Due</div>
                                        <div className={`text-sm font-bold ${row.balance > 0.01 ? "text-amber-600" : "text-sage"}`}>
                                          {fmtMoney(row.balance)}
                                        </div>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-between mb-2">
                                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-bark">
                                      Payment History
                                    </h4>
                                    <button
                                      onClick={(e) => { e.stopPropagation(); setShowVaPaymentModal(row.userId); }}
                                      className="rounded bg-terracotta px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-terracotta/80 cursor-pointer"
                                    >
                                      + Add Payment
                                    </button>
                                  </div>
                                  {row.payments.length === 0 ? (
                                    <p className="text-[11px] text-bark/50 italic">No payments recorded yet.</p>
                                  ) : (
                                    <table className="w-full text-[11px]">
                                      <thead>
                                        <tr className="text-[9px] font-semibold uppercase tracking-wider text-bark/60">
                                          <th className="py-1 text-left">Paid On</th>
                                          <th className="py-1 text-left">Pay Period</th>
                                          <th className="py-1 text-left">Method</th>
                                          <th className="py-1 text-left">Conf #</th>
                                          <th className="py-1 text-right">Amount</th>
                                          <th className="py-1 w-8"></th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {row.payments.map((p) => (
                                          <tr key={p.id} className="border-t border-parchment/50">
                                            <td className="py-1.5 text-espresso">{fmtDateFull(p.payment_date, timezone)}</td>
                                            <td className="py-1.5 text-bark/80 font-medium">{fmtPeriodRange(p.period_start, p.period_end, timezone)}</td>
                                            <td className="py-1.5 text-bark">{methodLabel(p.payment_method)}</td>
                                            <td className="py-1.5 text-bark">{p.confirmation_number || "—"}</td>
                                            <td className="py-1.5 text-right font-semibold text-emerald-600">
                                              {fmtMoney(p.amount_usd)}
                                              {normalizePayCurrency(p.currency) === "PHP" && (
                                                <div className="text-[9px] font-normal text-bark/50">
                                                  {formatPayMoney(Number(p.amount), "PHP")} @ ₱{p.exchange_rate ?? phpPerUsd ?? "?"}/$1
                                                </div>
                                              )}
                                            </td>
                                            <td className="py-1.5">
                                              <div className="flex items-center gap-1.5">
                                                <button
                                                  onClick={(e) => { e.stopPropagation(); setEditingVaPayment(p); }}
                                                  className="text-bark/40 hover:text-terracotta text-[10px] cursor-pointer"
                                                  title="Edit"
                                                >
                                                  ✏️
                                                </button>
                                                <button
                                                  onClick={(e) => { e.stopPropagation(); deleteVaPayment(p.id); }}
                                                  className="text-red-400 hover:text-red-600 text-[10px] cursor-pointer"
                                                  title="Delete"
                                                >
                                                  ✕
                                                </button>
                                              </div>
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  )}

                                  {/* Category breakdown */}
                                  <div className="mt-3 text-[11px] text-bark/70">
                                    <span className="font-semibold text-bark">Categories:</span> {row.breakdown}
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" />
                      <td className="px-2 py-3">Total VA Cost</td>
                      <td className="px-3 py-3 text-right">
                        {fmtHours(vaCostData.totalPaidMs)}
                      </td>
                      <td className="px-3 py-3" />
                      <td className="px-3 py-3" />
                      <td className="px-3 py-3 text-right text-terracotta">
                        {fmtMoney(vaCostData.totalCost)}
                      </td>
                      <td className="px-3 py-3 text-right text-emerald-600">
                        {fmtMoney(vaCostData.totalVaPaid)}
                      </td>
                      <td className="px-3 py-3 text-right">
                        {fmtMoney(vaCostData.totalCost - vaCostData.totalVaPaid)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Expenses & Investments ─────────────────────── */}
          <Section
            title="Expenses & Investments"
            action={
              <div className="flex gap-2">
                <button
                  onClick={() => setShowExpenseUpload(true)}
                  className="rounded-lg border border-amber-600 px-3 py-1 text-[11px] font-semibold text-amber-600 hover:bg-amber-50 transition-colors cursor-pointer"
                >
                  ↑ Upload CSV
                </button>
                <button
                  onClick={() => { setEditingExpense(null); setShowExpenseModal(true); }}
                  className="rounded-lg bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-amber-700 transition-colors cursor-pointer"
                >
                  + Add Expense
                </button>
              </div>
            }
          >
            {/* Expense Filters */}
            <div className="border-b border-parchment px-5 py-3 flex flex-wrap items-center gap-3">
              <div className="flex rounded-lg border border-sand overflow-hidden text-[11px]">
                {(["all", "business", "reimbursable"] as const).map((type) => (
                  <button
                    key={type}
                    onClick={() => setExpenseTypeFilter(type)}
                    className={`px-3 py-1.5 font-medium capitalize transition-colors cursor-pointer ${
                      expenseTypeFilter === type
                        ? "bg-amber-600 text-white"
                        : "bg-white text-bark hover:bg-parchment"
                    }`}
                  >
                    {type}
                  </button>
                ))}
              </div>
              <select
                value={expenseCategoryFilter}
                onChange={(e) => setExpenseCategoryFilter(e.target.value)}
                className="rounded-lg border border-sand px-3 py-1.5 text-[11px] text-espresso outline-none focus:border-terracotta"
              >
                <option value="">All Categories</option>
                {expenseData.categories.map((c) => (
                  <option key={c} value={c}>{EXPENSE_CATEGORIES.find((ec) => ec.value === c)?.label ?? c}</option>
                ))}
              </select>
              <div className="flex items-center gap-1.5">
                <label className="text-[10px] font-semibold text-bark">From</label>
                <input
                  type="date"
                  value={expenseDateFrom}
                  onChange={(e) => setExpenseDateFrom(e.target.value)}
                  className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none focus:border-terracotta"
                />
                <label className="text-[10px] font-semibold text-bark">To</label>
                <input
                  type="date"
                  value={expenseDateTo}
                  onChange={(e) => setExpenseDateTo(e.target.value)}
                  className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none focus:border-terracotta"
                />
                {(expenseDateFrom || expenseDateTo) && (
                  <button
                    onClick={() => { setExpenseDateFrom(""); setExpenseDateTo(""); }}
                    className="text-[10px] text-terracotta hover:text-terracotta/70 font-medium cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="text-[10px] text-bark/60 ml-auto">
                {expenseData.rows.length} expense{expenseData.rows.length !== 1 ? "s" : ""}
                {expenseTypeFilter !== "all" || expenseCategoryFilter || expenseDateFrom || expenseDateTo ? " (filtered)" : ""}
              </div>
            </div>
            {expenseData.rows.length === 0 ? (
              <EmptyState text={expenseTypeFilter !== "all" || expenseCategoryFilter || expenseDateFrom || expenseDateTo ? "No expenses match your filters." : "No expenses recorded for this period."} />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-2 py-3 w-6"></th>
                      <th className="px-4 py-3 cursor-pointer hover:text-terracotta" onClick={() => { if (expenseSortField === "date") setExpenseSortAsc(!expenseSortAsc); else { setExpenseSortField("date"); setExpenseSortAsc(false); } }}>
                        Date {expenseSortField === "date" ? (expenseSortAsc ? "↑" : "↓") : ""}
                      </th>
                      <th className="px-3 py-3">Description</th>
                      <th className="px-3 py-3">Account</th>
                      <th className="px-3 py-3 cursor-pointer hover:text-terracotta" onClick={() => { if (expenseSortField === "category") setExpenseSortAsc(!expenseSortAsc); else { setExpenseSortField("category"); setExpenseSortAsc(true); } }}>
                        Category {expenseSortField === "category" ? (expenseSortAsc ? "↑" : "↓") : ""}
                      </th>
                      <th className="px-3 py-3 text-right cursor-pointer hover:text-terracotta" onClick={() => { if (expenseSortField === "amount") setExpenseSortAsc(!expenseSortAsc); else { setExpenseSortField("amount"); setExpenseSortAsc(false); } }}>
                        Amount {expenseSortField === "amount" ? (expenseSortAsc ? "↑" : "↓") : ""}
                      </th>
                      <th className="px-3 py-3 text-center">Reimbursable</th>
                      <th className="px-3 py-3 text-center">Settled</th>
                      <th className="px-3 py-3 w-8"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {expenseData.rows.map((exp) => {
                      const isExpanded = expandedExpenses.has(exp.id);
                      return (
                        <>
                          <tr key={exp.id} className="hover:bg-parchment/20 transition-colors">
                            <td className="px-2 py-3">
                              <button
                                onClick={() => toggleExpense(exp.id)}
                                className="text-bark/50 hover:text-terracotta transition-colors cursor-pointer"
                                title={isExpanded ? "Collapse" : "Expand details"}
                              >
                                <span className={`inline-block transition-transform text-[10px] ${isExpanded ? "rotate-90" : ""}`}>▶</span>
                              </button>
                            </td>
                            <td className="px-4 py-3 text-espresso">{fmtDateFull(exp.expense_date, timezone)}</td>
                            <td className="px-3 py-3 font-medium text-espresso max-w-[200px] truncate">{exp.description}</td>
                            <td className="px-3 py-3 text-bark">{exp.account || "General"}</td>
                            <td className="px-3 py-3 text-bark capitalize">{exp.category}</td>
                            <td className="px-3 py-3 text-right font-semibold text-amber-600">{fmtMoney(Number(exp.amount))}</td>
                            <td className="px-3 py-3 text-center">
                              {exp.is_reimbursable ? (
                                <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">Yes</span>
                              ) : (
                                <span className="text-bark/40 text-[10px]">No</span>
                              )}
                            </td>
                            <td className="px-3 py-3 text-center">
                              {exp.is_reimbursable ? (
                                <button
                                  onClick={() => toggleReimbursed(exp.id, exp.reimbursed)}
                                  className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold cursor-pointer ${
                                    exp.reimbursed
                                      ? "bg-sage-soft text-sage"
                                      : "bg-parchment text-bark hover:bg-amber-100 hover:text-amber-700"
                                  }`}
                                >
                                  {exp.reimbursed ? "Yes" : "No"}
                                </button>
                              ) : (
                                <span className="text-bark/40 text-[10px]">—</span>
                              )}
                            </td>
                            <td className="px-3 py-3 whitespace-nowrap">
                              <button
                                onClick={() => startEditExpense(exp)}
                                className="text-bark/40 hover:text-terracotta text-[10px] cursor-pointer mr-2"
                                title="Edit"
                              >
                                ✏️
                              </button>
                              <button
                                onClick={() => deleteExpense(exp.id)}
                                className="text-red-400 hover:text-red-600 text-[10px] cursor-pointer"
                                title="Delete"
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr key={`${exp.id}-detail`} className="bg-parchment/30">
                              <td colSpan={9} className="px-8 pb-4 pt-2">
                                <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-[11px] sm:grid-cols-4">
                                  <div>
                                    <p className="font-semibold uppercase tracking-wider text-bark/60 text-[9px] mb-0.5">Purchase Date</p>
                                    <p className="text-espresso">{exp.expense_date ? fmtDateFull(exp.expense_date, timezone) : "—"}</p>
                                  </div>
                                  <div>
                                    <p className="font-semibold uppercase tracking-wider text-bark/60 text-[9px] mb-0.5">Date Recorded</p>
                                    <p className="text-espresso">{exp.date_recorded ? fmtDateFull(exp.date_recorded, timezone) : "—"}</p>
                                  </div>
                                  <div>
                                    <p className="font-semibold uppercase tracking-wider text-bark/60 text-[9px] mb-0.5">Date Billed to Client</p>
                                    <p className="text-espresso">{exp.date_billed ? fmtDateFull(exp.date_billed, timezone) : "—"}</p>
                                  </div>
                                  <div>
                                    <p className="font-semibold uppercase tracking-wider text-bark/60 text-[9px] mb-0.5">Settled Date</p>
                                    <p className="text-espresso">{exp.settled_date ? fmtDateFull(exp.settled_date, timezone) : "—"}</p>
                                  </div>
                                  {exp.notes && (
                                    <div className="col-span-2 sm:col-span-4 mt-1">
                                      <p className="font-semibold uppercase tracking-wider text-bark/60 text-[9px] mb-0.5">Notes</p>
                                      <p className="text-espresso">{exp.notes}</p>
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3" colSpan={5}>Total Expenses</td>
                      <td className="px-3 py-3 text-right text-amber-600">{fmtMoney(expenseData.totalExpenses)}</td>
                      <td className="px-3 py-3 text-center text-[10px] text-bark/60">
                        {fmtMoney(expenseData.reimbursableTotal)} reimbursable
                      </td>
                      <td className="px-3 py-3 text-center text-[10px] text-bark/60">
                        {fmtMoney(expenseData.reimbursedTotal)} settled
                      </td>
                      <td className="px-3 py-3" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Category Breakdown ─────────────────────────── */}
          <Section title="Category Breakdown — Where Time Goes">
            {categoryData.rows.length === 0 ? (
              <EmptyState text="No time logs found for this period." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-parchment bg-parchment/30 text-[10px] font-semibold uppercase tracking-wider text-bark">
                      <th className="px-4 py-3">Category</th>
                      <th className="px-3 py-3 text-right">Hours</th>
                      <th className="px-3 py-3 text-right">% of Total</th>
                      <th className="px-3 py-3 text-center">Paid?</th>
                      <th className="px-3 py-3">Bar</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-parchment">
                    {categoryData.rows.map((row) => (
                      <tr key={row.category} className="hover:bg-parchment/20 transition-colors">
                        <td className="px-4 py-3 font-semibold text-espresso">{row.category}</td>
                        <td className="px-3 py-3 text-right font-medium text-espresso">
                          {fmtHours(row.ms)}
                        </td>
                        <td className="px-3 py-3 text-right text-bark">
                          {row.pct.toFixed(1)}%
                        </td>
                        <td className="px-3 py-3 text-center">
                          {row.paid ? (
                            <span className="inline-block rounded-full bg-sage-soft px-2 py-0.5 text-[10px] font-semibold text-sage">
                              Yes
                            </span>
                          ) : (
                            <span className="inline-block rounded-full bg-parchment px-2 py-0.5 text-[10px] font-semibold text-stone">
                              No
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <div className="h-2 w-full rounded-full bg-parchment">
                            <div
                              className={`h-2 rounded-full transition-all ${
                                row.paid ? "bg-sage" : "bg-stone"
                              }`}
                              style={{ width: `${Math.min(row.pct, 100)}%` }}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-espresso/20 bg-parchment/20 font-semibold text-espresso">
                      <td className="px-4 py-3">Total</td>
                      <td className="px-3 py-3 text-right">
                        {fmtHours(categoryData.totalMs)}
                      </td>
                      <td className="px-3 py-3 text-right">100%</td>
                      <td className="px-3 py-3" colSpan={2} />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>
        </>
      )}

      {/* ── VA Payment Modal ────────────────────────────── */}
      {showVaPaymentModal !== null && (
        <PaymentModal
          title={`Record Payment to ${vaProfiles.find((p) => p.id === showVaPaymentModal)?.full_name || "VA"}`}
          defaultDate={new Date().toISOString().slice(0, 10)}
          currency={profiles.find((p) => p.id === showVaPaymentModal)?.pay_currency}
          defaultRate={phpPerUsd}
          onClose={() => setShowVaPaymentModal(null)}
          onSave={(form) => saveVaPayment(showVaPaymentModal, form)}
        />
      )}

      {/* ── Edit VA Payment Modal ──────────────────────── */}
      {editingVaPayment !== null && (
        <PaymentModal
          title="Edit Payment"
          defaultDate={editingVaPayment.payment_date}
          currency={editingVaPayment.currency}
          defaultRate={editingVaPayment.exchange_rate ?? phpPerUsd}
          onClose={() => setEditingVaPayment(null)}
          onSave={(form) => updateVaPayment(editingVaPayment.id, form)}
          initialValues={{
            amount: String(editingVaPayment.amount),
            payment_date: editingVaPayment.payment_date,
            payment_method: editingVaPayment.payment_method,
            confirmation_number: editingVaPayment.confirmation_number ?? "",
            notes: editingVaPayment.notes ?? "",
            period_start: editingVaPayment.period_start ?? "",
            period_end: editingVaPayment.period_end ?? "",
          }}
        />
      )}

      {/* ── Client Payment Modal ────────────────────────── */}
      {showClientPaymentModal !== null && (
        <ClientPaymentModal
          title={showClientPaymentModal ? `Record Payment from ${showClientPaymentModal}` : "Record Client Payment"}
          defaultAccount={showClientPaymentModal}
          accounts={activeAccountNames}
          defaultDate={new Date().toISOString().slice(0, 10)}
          onClose={() => setShowClientPaymentModal(null)}
          onSave={(form) => saveClientPayment(form.account || showClientPaymentModal, form)}
        />
      )}

      {/* ── Expense Modal ───────────────────────────────── */}
      {showExpenseModal && (
        <ExpenseModal
          accounts={activeAccountNames}
          accountToClientName={accountNameToClientName}
          defaultDate={new Date().toISOString().slice(0, 10)}
          initialExpense={editingExpense}
          onClose={() => { setShowExpenseModal(false); setEditingExpense(null); }}
          onSave={saveExpense}
        />
      )}

      {/* ── Projected Expense Modal ─────────────────────── */}
      {showProjectedModal && (
        <ProjectedExpenseModal
          accounts={activeAccountNames}
          expenseCategories={EXPENSE_CATEGORIES}
          defaultDate={new Date().toISOString().slice(0, 10)}
          initial={editingProjected}
          onClose={() => { setShowProjectedModal(false); setEditingProjected(null); }}
          onSave={(form) => saveProjectedExpense(form, editingProjected?.id)}
        />
      )}

      {/* ── Expense CSV Upload Modal ─────────────────────── */}
      {showExpenseUpload && (
        <CSVUploadModal
          title="Upload Expenses (CSV)"
          type="expenses"
          columns={[
            { key: "description", label: "description", required: true, example: "Canva Pro subscription" },
            { key: "amount", label: "amount", required: true, example: "12.99" },
            { key: "expense_date", label: "expense_date", required: true, example: "2025-04-01" },
            { key: "category", label: "category", required: false, example: "subscription" },
            { key: "account", label: "account", required: false, example: "Virtual Concierge" },
            { key: "is_reimbursable", label: "is_reimbursable", required: false, example: "no" },
            { key: "notes", label: "notes", required: false, example: "Monthly renewal" },
          ]}
          onClose={() => setShowExpenseUpload(false)}
          onSuccess={() => fetchData()}
        />
      )}

      {/* ── Time Log CSV Upload Modal ────────────────────── */}
      {showTimeLogUpload && (
        <CSVUploadModal
          title="Upload Time Logs (CSV)"
          type="time_logs"
          columns={[
            { key: "va_name", label: "va_name", required: true, example: "Arianne Claire Rivera" },
            { key: "task_name", label: "task_name", required: true, example: "Social Media Post" },
            { key: "date", label: "date", required: true, example: "2025-04-01" },
            { key: "duration_hours", label: "duration_hours", required: false, example: "2.5" },
            { key: "start_time", label: "start_time", required: false, example: "09:00" },
            { key: "end_time", label: "end_time", required: false, example: "11:30" },
            { key: "category", label: "category", required: false, example: "Task" },
            { key: "account", label: "account", required: false, example: "Virtual Concierge" },
            { key: "project", label: "project", required: false, example: "Website Redesign" },
            { key: "client_name", label: "client_name", required: false, example: "Toni Colina" },
            { key: "billable", label: "billable", required: false, example: "yes" },
            { key: "client_memo", label: "client_memo", required: false, example: "Completed 5 posts" },
            { key: "internal_memo", label: "internal_memo", required: false, example: "Used Canva template" },
          ]}
          onClose={() => setShowTimeLogUpload(false)}
          onSuccess={() => fetchData()}
        />
      )}
    </div>
  );
}

/* ── Sub-components ────────────────────────────────────── */

function SummaryCard({
  label,
  value,
  sub,
  color,
}: {
  label: string;
  value: string;
  sub?: string;
  color: string;
}) {
  return (
    <div className="rounded-xl border border-sand bg-white p-5">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-bark">{label}</div>
      <div className={`mt-1 text-xl font-bold ${color}`}>{value}</div>
      {sub && <div className="mt-0.5 text-[11px] text-bark/70">{sub}</div>}
    </div>
  );
}

function Section({
  title,
  children,
  action,
  defaultOpen = true,
}: {
  title: string;
  children: React.ReactNode;
  action?: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-xl border border-sand bg-white overflow-hidden">
      <div className={`bg-parchment/20 px-5 py-3 flex items-center justify-between gap-3 ${open ? "border-b border-parchment" : ""}`}>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex items-center gap-2 flex-1 min-w-0 text-left cursor-pointer"
          aria-expanded={open}
        >
          <span className={`text-bark text-[11px] shrink-0 transition-transform ${open ? "rotate-90" : ""}`}>▶</span>
          <h3 className="text-sm font-bold text-espresso truncate">{title}</h3>
        </button>
        {action}
      </div>
      {open && <div>{children}</div>}
    </div>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="flex items-center justify-center py-12 text-[13px] text-bark/50">
      {text}
    </div>
  );
}

/* ── Payment Modal (for VA payments) ──────────────────── */

function PaymentModal({
  title,
  defaultDate,
  onClose,
  onSave,
  initialValues,
  currency,
  defaultRate,
}: {
  title: string;
  defaultDate: string;
  onClose: () => void;
  onSave: (form: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; notes: string;
    period_start: string; period_end: string;
    exchange_rate: string;
  }) => void;
  /** The VA's pay currency — the amount is typed in it. */
  currency?: string | null;
  /** Pesos per $1 to pre-fill for a peso payment. */
  defaultRate?: number | null;
  initialValues?: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; notes: string;
    period_start?: string; period_end?: string;
  };
}) {
  const [amount, setAmount] = useState(initialValues?.amount ?? "");
  const [paymentDate, setPaymentDate] = useState(initialValues?.payment_date ?? defaultDate);
  const [method, setMethod] = useState(initialValues?.payment_method ?? "gcash");
  const [confirmation, setConfirmation] = useState(initialValues?.confirmation_number ?? "");
  const [notes, setNotes] = useState(initialValues?.notes ?? "");
  const [periodStart, setPeriodStart] = useState(initialValues?.period_start ?? "");
  const [periodEnd, setPeriodEnd] = useState(initialValues?.period_end ?? "");
  const [saving, setSaving] = useState(false);
  const isEdit = !!initialValues;
  const isPeso = normalizePayCurrency(currency) === "PHP";
  const [rate, setRate] = useState(defaultRate != null ? String(defaultRate) : "");
  const usdPreview = isPeso ? toUsd(parseFloat(amount) || 0, "PHP", parsePhpPerUsd(rate)) : null;

  const handleSave = async () => {
    if (!amount || parseFloat(amount) <= 0) { alert("Please enter a valid amount."); return; }
    if (isPeso && parsePhpPerUsd(rate) == null) { alert("This VA is paid in pesos — enter the exchange rate (₱ per $1)."); return; }
    setSaving(true);
    await onSave({ amount, payment_date: paymentDate, payment_method: method, confirmation_number: confirmation, notes, period_start: periodStart, period_end: periodEnd, exchange_rate: rate });
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-sand bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-espresso mb-4">{title}</h3>
        <div className="space-y-3">
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Amount{isPeso ? " (₱)" : ""}</label>
            <input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="0.00" />
          </div>
          {isPeso && (
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Exchange Rate (₱ per $1)</label>
              <input type="number" step="0.01" min="0" value={rate} onChange={(e) => setRate(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="e.g. 58.50" />
              {usdPreview != null && <p className="mt-1 text-[11px] text-stone">≈ {formatPayMoney(usdPreview, "USD")} in Financials</p>}
            </div>
          )}
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Payment Date</label>
            <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Payment Method</label>
            <select value={method} onChange={(e) => setMethod(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
              {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Confirmation #</label>
            <input type="text" value={confirmation} onChange={(e) => setConfirmation(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
          {isEdit && (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Period Start</label>
                <input type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
              </div>
              <div>
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Period End</label>
                <input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
              </div>
            </div>
          )}
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Notes</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-sand px-4 py-2 text-[12px] font-medium text-bark hover:bg-parchment transition-colors cursor-pointer">
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="rounded-lg bg-terracotta px-4 py-2 text-[12px] font-semibold text-white hover:bg-terracotta/80 transition-colors disabled:opacity-50 cursor-pointer">
            {saving ? "Saving..." : isEdit ? "Update Payment" : "Save Payment"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Client Payment Modal ─────────────────────────────── */

function ClientPaymentModal({
  title,
  defaultAccount,
  accounts,
  defaultDate,
  onClose,
  onSave,
}: {
  title: string;
  defaultAccount: string;
  accounts: string[];
  defaultDate: string;
  onClose: () => void;
  onSave: (form: {
    amount: string; payment_date: string; payment_method: string;
    confirmation_number: string; client_name: string; notes: string; account: string;
  }) => void;
}) {
  const [account, setAccount] = useState(defaultAccount);
  const [amount, setAmount] = useState("");
  const [paymentDate, setPaymentDate] = useState(defaultDate);
  const [method, setMethod] = useState("bank_transfer");
  const [confirmation, setConfirmation] = useState("");
  const [clientName, setClientName] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (!amount || parseFloat(amount) <= 0) { alert("Please enter a valid amount."); return; }
    if (!account) { alert("Please select an account."); return; }
    setSaving(true);
    await onSave({ amount, payment_date: paymentDate, payment_method: method, confirmation_number: confirmation, client_name: clientName, notes, account });
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-sand bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-espresso mb-4">{title}</h3>
        <div className="space-y-3">
          {!defaultAccount && (
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Account</label>
              <select value={account} onChange={(e) => setAccount(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                <option value="">Select account...</option>
                {accounts.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Amount ($)</label>
            <input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="0.00" />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Date</label>
            <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Payment Method</label>
            <select value={method} onChange={(e) => setMethod(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
              {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Confirmation / Check #</label>
            <input type="text" value={confirmation} onChange={(e) => setConfirmation(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Client Name</label>
            <input type="text" value={clientName} onChange={(e) => setClientName(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Notes</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-sand px-4 py-2 text-[12px] font-medium text-bark hover:bg-parchment transition-colors cursor-pointer">
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="rounded-lg bg-sage px-4 py-2 text-[12px] font-semibold text-white hover:bg-sage/80 transition-colors disabled:opacity-50 cursor-pointer">
            {saving ? "Saving..." : "Save Payment"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Expense Modal ────────────────────────────────────── */

function ExpenseModal({
  accounts,
  accountToClientName,
  defaultDate,
  initialExpense,
  onClose,
  onSave,
}: {
  accounts: string[];
  accountToClientName: Record<string, string>;
  defaultDate: string;
  initialExpense?: ExpenseRow | null;
  onClose: () => void;
  onSave: (form: {
    description: string; amount: string; expense_date: string;
    category: string; account: string; is_reimbursable: boolean; notes: string;
    settled_date: string; date_recorded: string; date_billed: string;
    is_recurring: boolean; recurrence_end_date: string;
  }) => void;
}) {
  const isEditing = Boolean(initialExpense);
  const [description, setDescription] = useState(initialExpense?.description ?? "");
  const [amount, setAmount] = useState(initialExpense ? String(initialExpense.amount) : "");
  const [expenseDate, setExpenseDate] = useState(initialExpense?.expense_date ?? defaultDate);
  const [settledDate, setSettledDate] = useState(initialExpense?.settled_date ?? "");
  const [dateRecorded, setDateRecorded] = useState(initialExpense?.date_recorded ?? defaultDate);
  const [dateBilled, setDateBilled] = useState(initialExpense?.date_billed ?? "");
  const [category, setCategory] = useState(
    initialExpense && !EXPENSE_CATEGORIES.some((c) => c.value === initialExpense.category) ? "custom" : (initialExpense?.category ?? "other")
  );
  const [customCategory, setCustomCategory] = useState(
    initialExpense && !EXPENSE_CATEGORIES.some((c) => c.value === initialExpense.category) ? initialExpense.category : ""
  );
  const [account, setAccount] = useState(initialExpense?.account ?? "");
  const [isReimbursable, setIsReimbursable] = useState(initialExpense?.is_reimbursable ?? false);
  const [notes, setNotes] = useState(initialExpense?.notes ?? "");
  const [isRecurring, setIsRecurring] = useState(initialExpense?.is_recurring ?? false);
  const [recurrenceEndDate, setRecurrenceEndDate] = useState(initialExpense?.recurrence_end_date ?? "");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (!description) { alert("Please enter a description."); return; }
    if (!amount || parseFloat(amount) <= 0) { alert("Please enter a valid amount."); return; }
    const finalCategory = category === "custom" ? (customCategory.trim().toLowerCase() || "other") : category;
    if (category === "custom" && !customCategory.trim()) { alert("Please enter a custom category name."); return; }
    setSaving(true);
    await onSave({
      description, amount, expense_date: expenseDate, category: finalCategory, account, is_reimbursable: isReimbursable, notes,
      settled_date: settledDate, date_recorded: dateRecorded, date_billed: dateBilled,
      is_recurring: isRecurring, recurrence_end_date: isRecurring ? recurrenceEndDate : "",
    });
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-sand bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-espresso mb-4">{isEditing ? "Edit Expense" : "Add Expense"}</h3>
        <div className="space-y-3">
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Description</label>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="e.g. Canva Pro subscription" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Amount ($)</label>
              <input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="0.00" />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Purchase Date</label>
              <input type="date" value={expenseDate} onChange={(e) => setExpenseDate(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Date Recorded</label>
              <input type="date" value={dateRecorded} onChange={(e) => setDateRecorded(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Date Billed to Client</label>
              <input type="date" value={dateBilled} onChange={(e) => setDateBilled(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Settled Date</label>
              <input type="date" value={settledDate} onChange={(e) => setSettledDate(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Category</label>
              <select value={category} onChange={(e) => { setCategory(e.target.value); if (e.target.value !== "custom") setCustomCategory(""); }}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                {EXPENSE_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                <option value="custom">+ Custom Category</option>
              </select>
              {category === "custom" && (
                <input type="text" value={customCategory} onChange={(e) => setCustomCategory(e.target.value)}
                  className="w-full mt-1.5 rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
                  placeholder="Type custom category name" />
              )}
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Account (optional)</label>
              <select value={account} onChange={(e) => setAccount(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                <option value="">General (no client)</option>
                {accounts.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
              {account && accountToClientName[account] && (
                <p className="mt-1 text-[11px] text-sage">
                  Linked client: <span className="font-semibold">{accountToClientName[account]}</span>
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="reimbursable" checked={isReimbursable} onChange={(e) => setIsReimbursable(e.target.checked)}
              className="rounded border-sand" />
            <label htmlFor="reimbursable" className="text-[12px] text-bark cursor-pointer">
              This is reimbursable (can be billed to client)
            </label>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <input type="checkbox" id="recurring" checked={isRecurring} onChange={(e) => setIsRecurring(e.target.checked)}
                className="rounded border-sand" />
              <label htmlFor="recurring" className="text-[12px] text-bark cursor-pointer">
                Repeat monthly (auto-adds a new one on this same day each month)
              </label>
            </div>
            {isRecurring && (
              <div className="mt-2">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Stop repeating after (optional)</label>
                <input type="date" value={recurrenceEndDate} onChange={(e) => setRecurrenceEndDate(e.target.value)}
                  className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
              </div>
            )}
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Notes</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional" />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-sand px-4 py-2 text-[12px] font-medium text-bark hover:bg-parchment transition-colors cursor-pointer">
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="rounded-lg bg-amber-600 px-4 py-2 text-[12px] font-semibold text-white hover:bg-amber-700 transition-colors disabled:opacity-50 cursor-pointer">
            {saving ? "Saving..." : isEditing ? "Save Changes" : "Save Expense"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Projected Expense Modal ──────────────────────────── */

function ProjectedExpenseModal({
  accounts,
  expenseCategories,
  defaultDate,
  initial,
  onClose,
  onSave,
}: {
  accounts: string[];
  expenseCategories: { value: string; label: string }[];
  defaultDate: string;
  initial: ProjectedExpense | null;
  onClose: () => void;
  onSave: (form: Omit<ProjectedExpense, "id">) => void;
}) {
  const [description, setDescription] = useState(initial?.description ?? "");
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [quantity, setQuantity] = useState(initial ? String(initial.quantity) : "1");
  const knownCat = initial ? expenseCategories.some((c) => c.value === initial.category) : true;
  const [category, setCategory] = useState(initial ? (knownCat ? initial.category : "custom") : "other");
  const [customCategory, setCustomCategory] = useState(initial && !knownCat ? initial.category : "");
  const [account, setAccount] = useState(initial?.account ?? "");
  const [frequency, setFrequency] = useState<ProjectedExpense["frequency"]>(initial?.frequency ?? "one_time");
  const [startDate, setStartDate] = useState(initial?.start_date || defaultDate);
  const [endDate, setEndDate] = useState(initial?.end_date ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");

  const amt = parseFloat(amount) || 0;
  const qty = parseFloat(quantity) || 0;
  const lineTotal = amt * qty;

  const handleSave = () => {
    if (!description.trim()) { alert("Please enter a description."); return; }
    if (!amount || amt <= 0) { alert("Please enter a valid amount."); return; }
    if (!quantity || qty <= 0) { alert("Please enter a valid quantity."); return; }
    const finalCategory = category === "custom" ? (customCategory.trim().toLowerCase() || "other") : category;
    if (category === "custom" && !customCategory.trim()) { alert("Please enter a custom category name."); return; }
    if (endDate && startDate && endDate < startDate) { alert("End date can't be before the start date."); return; }
    onSave({
      description: description.trim(),
      amount: amt,
      quantity: qty,
      category: finalCategory,
      account,
      frequency,
      start_date: startDate,
      end_date: endDate,
      notes: notes.trim(),
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-sand bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-espresso mb-4">{initial ? "Edit Projected Expense" : "Add Projected Expense"}</h3>
        <div className="space-y-3">
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Description</label>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="e.g. New laptops for VAs" />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Amount ($)</label>
              <input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="0.00" />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Quantity</label>
              <input type="number" step="1" min="1" value={quantity} onChange={(e) => setQuantity(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="1" />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Total</label>
              <div className="w-full rounded-lg border border-sand bg-parchment/30 px-3 py-2 text-[13px] font-semibold text-amber-600">
                {fmtMoney(lineTotal)}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Category</label>
              <select value={category} onChange={(e) => { setCategory(e.target.value); if (e.target.value !== "custom") setCustomCategory(""); }}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                {expenseCategories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                <option value="custom">+ Custom Category</option>
              </select>
              {category === "custom" && (
                <input type="text" value={customCategory} onChange={(e) => setCustomCategory(e.target.value)}
                  className="w-full mt-1.5 rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta"
                  placeholder="Type custom category name" />
              )}
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Account (optional)</label>
              <select value={account} onChange={(e) => setAccount(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                <option value="">General (no client)</option>
                {accounts.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Frequency</label>
              <select value={frequency} onChange={(e) => setFrequency(e.target.value as ProjectedExpense["frequency"])}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta">
                {PROJECTED_FREQUENCIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Start Date</label>
              <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
            <div>
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">End Date</label>
              <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)}
                className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" />
            </div>
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-bark mb-1">Notes</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              className="w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta" placeholder="Optional (vendor, reason, etc.)" />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-sand px-4 py-2 text-[12px] font-medium text-bark hover:bg-parchment transition-colors cursor-pointer">
            Cancel
          </button>
          <button onClick={handleSave}
            className="rounded-lg bg-sage px-4 py-2 text-[12px] font-semibold text-white hover:bg-sage/80 transition-colors cursor-pointer">
            {initial ? "Save Changes" : "Add Projected Expense"}
          </button>
        </div>
      </div>
    </div>
  );
}
