"use client";

import ClientLiveTeamMonitor from "@/components/ClientLiveTeamMonitor";

// The staff Team page is the live team monitor; this is the same monitor the
// client sees in Admin → Overview, scoped to their own VAs.
export default function ClientTeamPage() {
  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Team</h1>
          <p className="mt-0.5 text-[13px] text-bark">Who&apos;s working right now and what they&apos;re on</p>
        </div>
      </div>
      <ClientLiveTeamMonitor />
    </>
  );
}
