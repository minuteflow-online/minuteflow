import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { hasAdminPanelAccess } from "@/lib/financialAccess";
import AdminClientAccountsTab from "@/components/AdminClientAccountsTab";

// Every client company on MinuteFlow, one click from the top menu (Toni: "a
// main portal that shows all the active clients"). Same view as Admin →
// Clients & Billing → Client Accounts; /api/admin/client-orgs decides what
// each admin may see (Founder/Accounting: all, other admins: assigned ones).
export default async function ClientsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const { data: profile } = await supabase.from("profiles").select("role, department").eq("id", user.id).single();
  if (!hasAdminPanelAccess(profile)) redirect("/dashboard");

  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Clients</h1>
          <p className="mt-0.5 text-[13px] text-bark">
            Every client company on MinuteFlow: who&apos;s active, who runs it, and help when they&apos;re stuck
          </p>
        </div>
      </div>
      <AdminClientAccountsTab />
    </>
  );
}
