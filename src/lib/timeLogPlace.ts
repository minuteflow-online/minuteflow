// Which places' time the Time Log shows (Toni's one-place rule, 2026-12-21,
// and the 2026-12-30 fix for admins looking at one person).
//
// - Your OWN log: every place together, with a picker to narrow it (PR #541/#544).
// - An admin looking at ONE person, while working for the agency: that
//   person's whole day — agency and every client team — with the same picker.
//   Before this, Toni opening a VA's log saw only the agency part (a VA's
//   6h 25m day read as 4h 09m) and had no way to see the rest, since she
//   isn't on every client team.
// - Everyone else (an admin's team view, or an admin working for a client
//   team): only the "Working for" place, no picker.
//
// Browser-safe: no server imports.

import type { StaffPlace } from "./workPlace";

export type TimeLogPlaceScope = {
  /** Place to filter the query to; null = no place filter (all places). */
  logsPlace: StaffPlace | null;
  /** Whether the "Show time for" picker applies. */
  pickerAllowed: boolean;
  /** An admin viewing someone else's log (not a team view, not their own). */
  personView: boolean;
};

export function timeLogPlaceScope(input: {
  isAdminOrManager: boolean;
  selectedVA: string;
  currentUserId: string | null;
  place: StaffPlace | null;
}): TimeLogPlaceScope {
  const { isAdminOrManager, selectedVA, currentUserId, place } = input;

  const ownLogs = !isAdminOrManager || (!!selectedVA && selectedVA === currentUserId);
  if (ownLogs) return { logsPlace: null, pickerAllowed: true, personView: false };

  // Only from the agency: an admin working for a client team stays on that team.
  // place?.agency is false while the place is still loading, so nothing widens early.
  const personView = !!selectedVA && place?.agency === true;
  if (personView) return { logsPlace: null, pickerAllowed: true, personView: true };

  return { logsPlace: place, pickerAllowed: false, personView: false };
}
