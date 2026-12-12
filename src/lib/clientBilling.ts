import { amountOwed, creditAmount, grandTotal } from "./invoiceBalance";

/*
 * Client Billing (Toni, 2026-12-11): a client company sees, in its own Admin
 * panel, the invoices MinuteFlow has billed it — what's paid and what it still
 * owes. Read-only; payment happens on the invoice's own page (its share link).
 *
 * Which invoices belong to a client company comes from
 * organization_billing_clients (organization → the billing client its
 * invoices are made out to). That table is private: only staff set it, so a
 * client can never point their Billing at someone else's invoices.
 */

/** Only real bills — never drafts, ready-to-send, cancelled, trashed or archived ones. */
export const CLIENT_VISIBLE_INVOICE_STATUSES = ["sent", "partially_paid", "overdue", "paid"] as const;

export interface InvoiceRowInput {
  id: number;
  invoice_number: string | null;
  status: string;
  issue_date: string | null;
  due_date: string | null;
  paid_date: string | null;
  period_start: string | null;
  period_end: string | null;
  total: number | string;
  previous_balance: number | string | null;
  amount_paid: number | string | null;
  currency: string | null;
  share_token: string | null;
  carried_into_invoice_id: number | null;
}

export interface ClientInvoice {
  id: number;
  number: string;
  status: string;
  issueDate: string | null;
  dueDate: string | null;
  paidDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  currency: string;
  /** This invoice's total, including any balance carried into it. */
  total: number;
  paid: number;
  /** Still owed on this invoice. 0 when paid, or when its balance moved onto a later invoice. */
  owed: number;
  /** Where this invoice's leftover went, if it was carried into a later one. */
  carried: { kind: "balance" | "credit"; into: string } | null;
  viewUrl: string | null;
}

const SITE = "https://minuteflow.click";

export function toClientInvoices(rows: InvoiceRowInput[]): { invoices: ClientInvoice[]; totalOwed: number; currency: string } {
  const numberOf = new Map(rows.map((r) => [r.id, r.invoice_number ?? `#${r.id}`]));
  const visible = rows.filter((r) => (CLIENT_VISIBLE_INVOICE_STATUSES as readonly string[]).includes(r.status));
  const invoices = visible.map((r) => {
    // Same rules as the staff Invoices totals (admin/page.tsx): a balance
    // carried into a later invoice is owed THERE — counting it on both would
    // bill the client twice — and an invoice staff marked paid owes nothing.
    const carried = r.carried_into_invoice_id != null;
    const into = carried ? (numberOf.get(r.carried_into_invoice_id!) ?? "a later invoice") : null;
    return {
      id: r.id,
      number: r.invoice_number ?? `#${r.id}`,
      status: r.status,
      issueDate: r.issue_date,
      dueDate: r.due_date,
      paidDate: r.paid_date,
      periodStart: r.period_start,
      periodEnd: r.period_end,
      currency: r.currency || "USD",
      total: grandTotal(r),
      paid: Math.round(Number(r.amount_paid || 0) * 100) / 100,
      owed: carried || r.status === "paid" ? 0 : amountOwed(r),
      carried: into ? { kind: creditAmount(r) > 0 ? ("credit" as const) : ("balance" as const), into } : null,
      viewUrl: r.share_token ? `${SITE}/invoice/view/${r.share_token}` : null,
    };
  });
  invoices.sort((a, b) => (b.issueDate ?? "").localeCompare(a.issueDate ?? "") || b.id - a.id);
  const totalOwed = Math.round(invoices.reduce((s, i) => s + i.owed, 0) * 100) / 100;
  return { invoices, totalOwed, currency: invoices[0]?.currency ?? "USD" };
}
