"use client";

import { useEffect, useState } from "react";
import DashboardBoardView from "@/components/DashboardBoardView";
import { createClient } from "@/lib/supabase/client";
import type { Profile } from "@/types/database";
import { fetchClientTeamContext } from "@/lib/clientTeamContext";
import { sharedGet } from "@/lib/sharedGet";

/** `initialUserId`: the signed-in client, already known to the server page —
 *  skips a client-side auth.getUser(), which holds the auth lock and makes
 *  every other browser query on the page wait behind it. */
export default function ClientBoardPanel({ initialUserId }: { initialUserId?: string } = {}) {
  const [teamMembers, setTeamMembers] = useState<Profile[]>([]);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [orgTimezone, setOrgTimezone] = useState("UTC");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      try {
        const supabase = createClient();
        const [rosterRes, tzResult, userResult] = await Promise.all([
          // Shared with the Assigned Tasks panel's identical request.
          sharedGet("/api/organization-invites"),
          fetchClientTeamContext<{ timezone?: string; people?: Profile[] }>(),
          initialUserId ? Promise.resolve({ data: { user: { id: initialUserId } } }) : supabase.auth.getUser(),
        ]);
        setViewerId(userResult.data.user?.id ?? null);
        // Timezone + VA names from the server — a client can't read other
        // people's profiles or the company settings directly.
        const context = tzResult ?? {};
        if (context.timezone) setOrgTimezone(context.timezone);

        const rosterData = await rosterRes.json();
        interface MemberRow {
          status: "invited" | "active";
          va_id: string;
        }
        const activeVaIds = ((rosterData.members ?? []) as MemberRow[])
          .filter((m) => m.status === "active")
          .map((m) => m.va_id);

        const activeSet = new Set(activeVaIds);
        setTeamMembers((context.people ?? []).filter((p) => activeSet.has(p.id)));
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [initialUserId]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  if (teamMembers.length === 0 || !viewerId) {
    return (
      <div className="rounded-xl border border-sand bg-white p-4">
        <p className="text-sm font-medium text-espresso">No VAs yet</p>
        <p className="mt-1 text-xs text-stone">
          Invite a VA from Admin → Team to see their board and calendar here.
        </p>
      </div>
    );
  }

  return (
    <DashboardBoardView
      userId={viewerId}
      isAdmin
      readOnly
      teamMembers={teamMembers}
      orgTimezone={orgTimezone}
    />
  );
}
