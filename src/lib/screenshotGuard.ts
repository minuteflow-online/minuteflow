// Client switcher, Phase 3 (Toni, 2026-12-10): a screenshot must never land on
// the wrong client. /api/upload-screenshot runs this before anything reaches
// Google Drive; a non-null answer means the shot is dropped (and logged).

/** How far a capture may sit outside its task's start/end — clock drift between devices. */
export const SCREENSHOT_GRACE_MS = 2 * 60 * 1000;

export type ScreenshotLog = {
  user_id: string | null;
  start_time: string | null;
  end_time: string | null;
  organization_id: string | null;
};

/** Where the VA is working now: vaBoardScope's answer. */
export type BoardScope = { clientOnly: boolean; orgIds: string[] };

/**
 * Why a screenshot can't be attached to this task, or null when it can:
 * - the task must exist and be this VA's own;
 * - it must have been running when the shot was taken (an upload can arrive
 *   late from a queue, so this uses the capture time, not the upload time);
 * - while it's still running, it must belong to the place the VA is working
 *   in now ("Working for") — the agency, or that one client team.
 */
export function screenshotRefusal(input: {
  log: ScreenshotLog | null;
  userId: string;
  capturedAt: Date;
  now: Date;
  board: BoardScope | null;
}): string | null {
  const { log, userId, capturedAt, now, board } = input;
  if (!log) return "task not found";
  if (log.user_id !== userId) return "task belongs to someone else";

  const shot = capturedAt.getTime();
  const start = log.start_time ? Date.parse(log.start_time) : NaN;
  const end = log.end_time ? Date.parse(log.end_time) : now.getTime();
  if (!isNaN(start) && shot < start - SCREENSHOT_GRACE_MS) return "taken before the task started";
  if (shot > end + SCREENSHOT_GRACE_MS) return "taken after the task ended";

  if (!log.end_time && board) {
    const inPlace = log.organization_id ? board.orgIds.includes(log.organization_id) : !board.clientOnly;
    if (!inPlace) return "task isn't in the place the VA is working for";
  }
  return null;
}
