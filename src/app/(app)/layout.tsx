import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import TopNav from "@/components/TopNav";
import SceAlertBanner from "@/components/SceAlertBanner";
import { ScreenCaptureProvider } from "@/contexts/ScreenCaptureProvider";
import { SessionProvider } from "@/contexts/SessionContext";
import { ToastProvider } from "@/contexts/ToastProvider";
import type { UserRole } from "@/types/database";
import AgencyOnlyNotice from "@/components/AgencyOnlyNotice";
import { activeCoadminOrgId, clientOnlyVaIds, serviceClient } from "@/lib/clientAdminAccess";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { getStaffPlace, getWorkContextPayload } from "@/lib/workPlaceServer";
import WorkPlaceSeed from "@/components/WorkPlaceSeed";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  // Fetch role from profiles table
  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, role, department, admin_permissions, avatar_url")
    .eq("id", user.id)
    .single();

  // The org timezone decides which day every clock-in and task is filed under.
  // Resolved here so the client never stamps a date before it has loaded —
  // until then SessionContext would fall back to UTC and file an evening-
  // Eastern clock-in under tomorrow.
  const { data: orgSettings } = await supabase
    .from("organization_settings")
    .select("timezone")
    .limit(1)
    .single();

  const fullName =
    profile?.full_name || user.user_metadata?.full_name || user.email?.split("@")[0] || "User";
  const role: UserRole = profile?.role || "va";

  // Clients get their own minimal view — none of the staff dashboard/portal
  // (internal messages, paystubs, team roster, etc.) belongs in front of them.
  if (role === "client") {
    redirect("/client");
  }

  // Admin is the agency's: hidden while working for a client team ("Working
  // for"). Only looked up for people who'd otherwise see the Admin tab.
  const mayUseAdmin = hasBroadAdminAccess(profile) || (profile?.admin_permissions?.length ?? 0) > 0;
  // Working for a client they co-admin (any role): Admin opens that client's Admin instead.
  // "Working for" is worked out here, next to the database, and sent with the
  // page (WorkPlaceSeed) — the top bar's switcher and every staff screen would
  // otherwise each wait ~1s on /api/work-context from the Philippines first.
  // If it fails the page still loads; they just ask for it the old way.
  const admin = serviceClient();
  // The client-only VA ids ride along the same way, for the dashboard's team list.
  const [workContext, coadminOrg, clientOnlyIds] = await Promise.all([
    getWorkContextPayload(admin, user.id).catch((err) => {
      console.error("[layout] work context:", err);
      return null;
    }),
    activeCoadminOrgId(admin, user.id),
    clientOnlyVaIds(admin).catch((err) => {
      console.error("[layout] client-only VAs:", err);
      return null;
    }),
  ]);
  const agencyPlace = workContext
    ? workContext.place.agency
    : mayUseAdmin
      ? await getStaffPlace(admin, user.id).then((p) => p.agency)
      : true;
  const adminLocked = mayUseAdmin && !agencyPlace;

  return (
    <ToastProvider>
      <WorkPlaceSeed value={workContext} clientOnlyIds={clientOnlyIds} />
      <AgencyOnlyNotice />
      <TopNav adminLocked={adminLocked} coadminOfPlace={Boolean(coadminOrg)} user={{ id: user.id, full_name: fullName, role, department: profile?.department, admin_permissions: profile?.admin_permissions, avatar_url: profile?.avatar_url }} />
      <ScreenCaptureProvider>
        <SceAlertBanner initialUserId={user.id} />
        <SessionProvider initialUserId={user.id} initialOrgTimezone={orgSettings?.timezone ?? undefined}>
          <main className="mx-auto w-full max-w-7xl flex-1 px-6 py-8">
            {children}
          </main>
        </SessionProvider>
      </ScreenCaptureProvider>
    </ToastProvider>
  );
}
