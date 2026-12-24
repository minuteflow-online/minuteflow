import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import TopNav from "@/components/TopNav";
import type { UserRole } from "@/types/database";
import { ToastProvider } from "@/contexts/ToastProvider";
import { activeCoadminOrgId, serviceClient } from "@/lib/clientAdminAccess";

/**
 * A client's Admin, opened by a co-admin from their own account (founder,
 * staff or VA — organization_coadmins, Toni 2026-12-24). Only while
 * "Working for" is set to that client; their own role is never touched.
 * Client logins use /client/admin instead.
 */
export default async function CoadminLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, role, department, admin_permissions, avatar_url")
    .eq("id", user.id)
    .single();
  if (profile?.role === "client") redirect("/client/admin");
  if (!profile || !(await activeCoadminOrgId(serviceClient(), user.id))) redirect("/dashboard");

  const fullName = profile.full_name || user.user_metadata?.full_name || user.email?.split("@")[0] || "User";
  const role: UserRole = profile.role || "va";

  return (
    <ToastProvider>
      <TopNav
        adminLocked
        coadminOfPlace
        user={{ id: user.id, full_name: fullName, role, department: profile.department, admin_permissions: profile.admin_permissions, avatar_url: profile.avatar_url }}
      />
      <main className="w-full flex-1">{children}</main>
    </ToastProvider>
  );
}
