// Why a revision was asked for, and when it's due back — the first building
// block of Toni's performance scoring draft (2026-12-30).
//
// - Accuracy (Quality) spends on every revision unless its reason is No fault,
//   so a reviewer picks one reason when asking for a revision.
// - Turnaround (Productivity) needs a "return by": it defaults to one working
//   day after the request, and the reviewer can change or clear it.
//
// "incomplete" is the Review window's Incomplete step (the completeness
// checklist). That counts toward Completeness, not Accuracy, so it carries its
// own tag rather than one of the four a reviewer picks.
//
// Browser-safe: no server imports.

export const REVISION_REASONS = ["error", "off_brand", "off_message", "no_fault"] as const;
export type PickedRevisionReason = (typeof REVISION_REASONS)[number];
export type RevisionReason = PickedRevisionReason | "incomplete";

export const REVISION_REASON_LABELS: Record<RevisionReason, string> = {
  error: "Error",
  off_brand: "Off-brand",
  off_message: "Off-message",
  no_fault: "No fault",
  incomplete: "Incomplete",
};

/** Short help shown next to each choice. */
export const REVISION_REASON_HINTS: Record<PickedRevisionReason, string> = {
  error: "A mistake in the work",
  off_brand: "Doesn't match the client's look or standards",
  off_message: "Doesn't say the right thing",
  no_fault: "Not their fault, e.g. the direction changed or new information came in",
};

export function isRevisionReason(value: unknown): value is RevisionReason {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REVISION_REASON_LABELS, value);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 0 = Sunday … 6 = Saturday, for an instant as seen in a timezone. */
function weekdayIn(date: Date, timeZone: string): number {
  const name = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(date);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
}

/**
 * The same time of day, `days` working days later (Saturday and Sunday
 * skipped, judged in the org's timezone). A request made on a weekend lands
 * on the first working day after the weekend plus the rest.
 */
export function addWorkingDays(from: Date, days: number, timeZone: string): Date {
  let at = new Date(from.getTime());
  let left = days;
  while (left > 0) {
    at = new Date(at.getTime() + DAY_MS);
    const wd = weekdayIn(at, timeZone);
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return at;
}

/** The default "return by" for a revision asked for at `now`. */
export function defaultReturnBy(now: Date, timeZone: string): Date {
  return addWorkingDays(now, 1, timeZone);
}

/** A Date as a `<input type="datetime-local">` value, in the browser's own time. */
export function toDateTimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
