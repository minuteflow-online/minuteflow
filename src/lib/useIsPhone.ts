"use client";

import { useSyncExternalStore } from "react";

// Below Tailwind's `md` breakpoint (768px): the width where the top bars and
// side menus switch to their phone layout. Matches `md:` in the class names.
const PHONE_QUERY = "(max-width: 767.98px)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(PHONE_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/**
 * True on a phone-width screen. Use only where a piece must exist once on the
 * page (it keeps its own state, like the "Working for" switcher) and so can't
 * just be shown or hidden with CSS. False during server render.
 */
export function useIsPhone(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false
  );
}
