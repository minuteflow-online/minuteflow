import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";
import { CLIENT_VISIBLE_INVOICE_STATUSES, toClientInvoices, type InvoiceRowInput } from "@/lib/clientBilling";

export const dynamic = "force-dynamic";

/**
 * GET /api/client-admin/billing
 * The invoices MinuteFlow has billed this client company (Toni, 2026-12-11),
 * newest first, with what's paid and what's still owed. Read-only.
 *
 * Which billing client the company is comes from organization_billing_clients,
 * set by staff in Admin → Client Accounts — never by the client.
 */
export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;

  const admin = serviceClient();
  const { data: link, error: linkError } = await admin
    .from("organization_billing_clients")
    .select("client_id")
    .eq("organization_id", auth.organizationId)
    .maybeSingle();
  if (linkError) return Response.json({ error: "Billing isn't available right now." }, { status: 500 });
  if (!link) return Response.json({ linked: false, invoices: [], totalOwed: 0, currency: "USD" });

  const { data: rows, error } = await admin
    .from("invoices")
    .select(
      "id, invoice_number, status, issue_date, due_date, paid_date, period_start, period_end, total, previous_balance, amount_paid, currency, share_token, carried_into_invoice_id"
    )
    .eq("client_id", link.client_id)
    .in("status", [...CLIENT_VISIBLE_INVOICE_STATUSES]);
  if (error) return Response.json({ error: "Billing isn't available right now." }, { status: 500 });

  return Response.json({ linked: true, ...toClientInvoices((rows ?? []) as InvoiceRowInput[]) });
}
