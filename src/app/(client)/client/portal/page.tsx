"use client";

import { Suspense } from "react";
import ClientPortalPanel from "@/components/ClientPortalPanel";

// Same shell as the staff Portal: the panel carries its own sidebar and
// page title.
export default function ClientPortalPage() {
  // Suspense: the panel keeps its tab in ?tab= (useSearchParams).
  return (
    <Suspense>
      <ClientPortalPanel />
    </Suspense>
  );
}
