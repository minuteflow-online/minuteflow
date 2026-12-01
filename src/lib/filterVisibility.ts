/**
 * Whether a person belongs in a people filter dropdown ("All VAs", "All Team",
 * "All Members"...). Test accounts are ticked "Hide from filter lists" on the
 * admin Users panel so they stop crowding those lists; the account itself
 * keeps working everywhere else (assigning, payroll, sign-in).
 */
export function shownInFilters(p: { hidden_from_filters?: boolean | null }): boolean {
  return !p.hidden_from_filters;
}
