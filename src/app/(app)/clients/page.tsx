import { redirect } from "next/navigation";

// The top-menu "Clients" page is gone (Toni, 2026-12-11): it showed the same
// list as Admin → Clients & Billing → Client Accounts. Old links land there.
export default function ClientsPage() {
  redirect("/admin?tab=client_accounts");
}
