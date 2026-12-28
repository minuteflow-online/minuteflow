"use client";

import { useEffect } from "react";
import { seedWorkPlace } from "@/hooks/useWorkPlace";
import { seedClientOnlyIds } from "@/lib/clientOnlyVas";
import type { WorkContextPayload } from "@/lib/workPlaceServer";

/**
 * Hands the staff layout's server-side answers to the browser: "Working for"
 * (useWorkPlace and the switcher) and the client-only VA ids (the dashboard's
 * team list). Rendered before the top bar and the page, so this effect runs
 * before theirs. Renders nothing.
 */
export default function WorkPlaceSeed({
  value,
  clientOnlyIds,
}: {
  value: WorkContextPayload | null;
  clientOnlyIds: string[] | null;
}) {
  useEffect(() => {
    if (value) seedWorkPlace(value);
    if (clientOnlyIds) seedClientOnlyIds(clientOnlyIds);
  }, [value, clientOnlyIds]);
  return null;
}
