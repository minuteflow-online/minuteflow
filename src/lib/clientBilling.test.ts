import { describe, it, expect } from "vitest";
import { toClientInvoices, type InvoiceRowInput } from "./clientBilling";

const base: InvoiceRowInput = {
  id: 1, invoice_number: "MF-001", status: "sent", issue_date: "2026-11-01", due_date: "2026-11-15", paid_date: null,
  period_start: "2026-10-01", period_end: "2026-10-31", total: 500, previous_balance: 0, amount_paid: 0,
  currency: "USD", share_token: "tok1", carried_into_invoice_id: null,
};

describe("toClientInvoices", () => {
  it("shows only real bills — no drafts, ready-to-send, cancelled, trashed or archived", () => {
    const rows = ["draft", "ready_to_send", "cancelled", "trash", "archived", "sent", "paid", "partially_paid", "overdue"].map(
      (status, i) => ({ ...base, id: i + 1, status })
    );
    expect(toClientInvoices(rows).invoices.map((i) => i.status).sort()).toEqual(["overdue", "paid", "partially_paid", "sent"]);
  });

  it("owed = total + carried-in balance − paid; a paid or overpaid invoice owes nothing", () => {
    const { invoices, totalOwed } = toClientInvoices([
      { ...base, id: 1, total: 500, previous_balance: 100, amount_paid: 200, status: "partially_paid" },
      { ...base, id: 2, total: 300, amount_paid: 350, status: "paid", issue_date: "2026-10-01" },
    ]);
    expect(invoices.find((i) => i.id === 1)).toMatchObject({ total: 600, paid: 200, owed: 400 });
    expect(invoices.find((i) => i.id === 2)?.owed).toBe(0);
    expect(totalOwed).toBe(400);
  });

  it("a balance carried into a later invoice is owed there, not twice", () => {
    const { invoices, totalOwed } = toClientInvoices([
      { ...base, id: 1, invoice_number: "MF-001", total: 500, issue_date: "2026-10-01", carried_into_invoice_id: 2 },
      { ...base, id: 2, invoice_number: "MF-002", total: 400, previous_balance: 500, issue_date: "2026-11-01" },
    ]);
    expect(invoices.find((i) => i.id === 1)).toMatchObject({ owed: 0, carried: { kind: "balance", into: "MF-002" } });
    expect(totalOwed).toBe(900);
  });

  it("an overpayment carried forward reads as a credit, not an unpaid balance", () => {
    const { invoices } = toClientInvoices([
      { ...base, id: 1, invoice_number: "MF-002", status: "paid", total: 800, amount_paid: 1000, carried_into_invoice_id: 2 },
      { ...base, id: 2, invoice_number: "MF-003", status: "partially_paid", total: 1500, previous_balance: -200, amount_paid: 1250 },
    ]);
    expect(invoices.find((i) => i.id === 1)).toMatchObject({ owed: 0, carried: { kind: "credit", into: "MF-003" } });
    expect(invoices.find((i) => i.id === 2)?.owed).toBe(50);
  });

  it("an invoice marked paid owes nothing, even if its stored numbers don't add up", () => {
    const { invoices, totalOwed } = toClientInvoices([
      { ...base, status: "paid", total: 600, previous_balance: 900, amount_paid: 600 },
    ]);
    expect(invoices[0].owed).toBe(0);
    expect(totalOwed).toBe(0);
  });

  it("newest first, with a link to the invoice page", () => {
    const { invoices } = toClientInvoices([
      { ...base, id: 1, issue_date: "2026-09-01" },
      { ...base, id: 2, issue_date: "2026-11-01", share_token: null },
    ]);
    expect(invoices.map((i) => i.id)).toEqual([2, 1]);
    expect(invoices[1].viewUrl).toBe("https://minuteflow.click/invoice/view/tok1");
    expect(invoices[0].viewUrl).toBeNull();
  });
});
