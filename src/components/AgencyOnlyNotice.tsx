"use client";

import { useEffect } from "react";
import { useToast } from "@/contexts/ToastProvider";
import { SWITCH_TO_AGENCY_FOR_ADMIN } from "@/lib/workPlace";

/**
 * Shows why someone landed back on the dashboard: Admin is agency-only, and
 * they're working for a client team ("Working for"). The Admin layout sends
 * them here with ?agencyOnly=admin; the note shows once and the URL is cleaned.
 */
export default function AgencyOnlyNotice() {
  const { showToast } = useToast();
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("agencyOnly") !== "admin") return;
    showToast("error", SWITCH_TO_AGENCY_FOR_ADMIN);
    url.searchParams.delete("agencyOnly");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, [showToast]);
  return null;
}
