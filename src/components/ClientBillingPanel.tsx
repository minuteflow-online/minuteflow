"use client";

import { useEffect, useState } from "react";
import type { ClientInvoice } from "@/lib/clientBilling";

type BillingData = { linked: boolean; invoices: ClientInvoice[]; totalOwed: number; currency: string };

// Same colours and labels as the staff Invoices tab (admin/page.tsx statusBadge).
const STATUS_STYLE: Record<string, string> = {
  sent: "bg-slate-blue-soft text-slate-blue",
  paid: "bg-sage-soft text-sage",
  partially_paid: "bg-amber-soft text-amber",
  overdue: "bg-red-50 text-red-600",
};
const statusLabel = (s: string) => (s === "partially_paid" ? "Partial" : s.charAt(0).toUpperCase() + s.slice(1));

const money = (n: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n);

const day = (d: string | null) =>
  d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—";

/**
 * Admin → Billing for a client company (Toni, 2026-12-11): the invoices
 * MinuteFlow has billed them, what's paid and what's still owed. Read-only —
 * "View & pay" opens the invoice's own page, the same one the invoice email
 * links to.
 */
export default function ClientBillingPanel() {
  const [data, setData] = useState<BillingData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/billing", { cache: "no-store" })
      .then(async (r) => (r.ok ? ((await r.json()) as BillingData) : null))
      .then((d) => {
        if (cancelled) return;
        if (d) setData(d);
        else setFailed(true);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return (
      <div className="rounded-xl border border-sand bg-white p-6 text-center text-xs text-stone">
        Billing isn&apos;t available right now. Please try again in a moment.
      </div>
    );
  }
  if (!data) return <div className="h-48 animate-pulse rounded-xl border border-sand bg-white" />;

  if (!data.linked) {
    return (
      <div className="rounded-xl border border-sand bg-white p-6 text-center space-y-1">
        <p className="text-[13px] font-semibold text-espresso">No billing set up yet</p>
        <p className="text-xs text-stone">
          Once MinuteFlow connects your account to your billing, your invoices will show here.
        </p>
      </div>
    );
  }

  const unpaid = data.invoices.filter((i) => i.owed > 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-sand bg-white p-4">
          <p className="font-serif text-2xl font-bold text-espresso">{money(data.totalOwed, data.currency)}</p>
          <p className="text-[11px] font-semibold text-walnut">Balance due</p>
        </div>
        <div className="rounded-xl border border-sand bg-white p-4">
          <p className="font-serif text-2xl font-bold text-espresso">{unpaid.length}</p>
          <p className="text-[11px] font-semibold text-walnut">Unpaid invoices</p>
        </div>
        <div className="rounded-xl border border-sand bg-white p-4">
          <p className="font-serif text-2xl font-bold text-espresso">{data.invoices.length}</p>
          <p className="text-[11px] font-semibold text-walnut">Invoices in total</p>
        </div>
      </div>

      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Invoices</h3>
        {data.invoices.length === 0 ? (
          <p className="text-xs text-stone">No invoices yet.</p>
        ) : (
          <div className="space-y-1.5">
            {data.invoices.map((inv) => (
              <div
                key={inv.id}
                className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white hover:bg-cream transition-colors sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{inv.number}</span>
                    <span
                      className={`text-[10px] font-semibold px-2 py-[2px] rounded-full ${STATUS_STYLE[inv.status] ?? "bg-stone/10 text-stone"}`}
                    >
                      {statusLabel(inv.status)}
                    </span>
                  </div>
                  <div className="text-[11px] text-stone/80">
                    Issued {day(inv.issueDate)}
                    {inv.periodStart && inv.periodEnd && ` · For ${day(inv.periodStart)} – ${day(inv.periodEnd)}`}
                    {inv.owed > 0 && inv.dueDate && ` · Due ${day(inv.dueDate)}`}
                    {inv.status === "paid" && inv.paidDate && ` · Paid ${day(inv.paidDate)}`}
                  </div>
                  {inv.carried && (
                    <div className="text-[11px] text-bark">
                      {inv.carried.kind === "credit"
                        ? `Overpayment credited to ${inv.carried.into}`
                        : `Unpaid balance moved to ${inv.carried.into}`}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <div className="text-right">
                    <div className="text-[13px] font-semibold text-espresso">{money(inv.total, inv.currency)}</div>
                    <div className={`text-[11px] ${inv.owed > 0 ? "text-terracotta font-semibold" : "text-stone/80"}`}>
                      {inv.owed > 0 ? `${money(inv.owed, inv.currency)} due` : "Nothing due"}
                    </div>
                  </div>
                  {inv.viewUrl && (
                    <a
                      href={inv.viewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={
                        inv.owed > 0
                          ? "px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
                          : "px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                      }
                    >
                      {inv.owed > 0 ? "View & pay" : "View"}
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
