"use client";

import ClientProgressPanel from "@/components/ClientProgressPanel";

export default function ClientProgressPage() {
  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-bold text-espresso">Progress</h1>
          <p className="mt-0.5 text-[13px] text-bark">How each VA spent their time on your work, vs the period before</p>
        </div>
      </div>
      <ClientProgressPanel />
    </>
  );
}
