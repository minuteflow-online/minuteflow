/**
 * Fired in the browser when a client's team invite reaches this user — the
 * notification bell hears it over its existing live connection (or the user
 * clicks the invite in the bell), and the dashboard's Team Invites banner
 * re-checks so the invite shows without a page refresh.
 */
export const ORG_INVITE_EVENT = "minuteflow:org-invite";

export function announceOrgInvite() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ORG_INVITE_EVENT));
}

/** Fired after joining a client team, so the "Working for" menu picks up the new place without a refresh. */
export const ORG_JOINED_EVENT = "minuteflow:org-joined";
