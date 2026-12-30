// Work submissions for `assigned_tasks`.
//
// These live in `task_submissions`, the same append-only thread table the
// legacy `va_task_assignments` flow already uses — a row carries EITHER
// `va_task_assignment_id` (legacy) or `assigned_task_id` (this flow), never
// both, enforced by the `task_submissions_target_ck` check constraint.
//
// A submission is immutable to the VA who wrote it: the RLS update policy for
// role="va" was dropped, so once saved they can only append another row to the
// thread. Admin/CEO/Founder can still correct one, and the
// `task_submissions_stamp_edit` trigger stamps `edited_at`/`edited_by` when
// they do.

export type SubmissionMessageType =
  | "instruction"
  | "submission"
  | "revision"
  | "approval"
  /** Undoes a mistaken approval. Appended, never a delete — the approval stays
   *  in the record and the reversal sits after it. */
  | "approval_reversed"
  /** Undoes a mistaken revision request — same shape as approval_reversed,
   *  for the case where the request itself was the mistake (e.g. added to
   *  the wrong submission), not the work it was requesting a fix on. */
  | "revision_reversed"
  /** A reviewer declining the work outright rather than asking for changes —
   *  the task is not expected to come back for another round. Moves the task
   *  to "cancelled", the same terminal status used when a task is called off
   *  for any other reason. */
  | "rejection"
  /** Undoes a mistaken rejection. Same shape as approval_reversed /
   *  revision_reversed. */
  | "rejection_reversed"
  /** A reviewer's "hold on, I need to clarify this first" marker. Not a
   *  decision: it changes no status and costs the VA nothing. The VA is told
   *  about it and sees it, so the submission gets looked at first. */
  | "flag"
  /** Takes the flag back off, once the question is settled. */
  | "flag_cleared"
  | "comment";

export interface TaskSubmissionAttachment {
  id: number;
  filename: string;
  storage_path: string;
  file_size: number | null;
  mime_type: string | null;
  url: string | null;
  /** Which of the Submit modal's two drop zones this came from — "screenshot"
   *  (process shots) or "file" (the finished deliverable). Null on anything
   *  attached before this split existed, or through a path that doesn't set
   *  it (a note's attachment, the task editor's own upload). */
  kind: "screenshot" | "file" | null;
}

export interface TaskSubmission {
  id: number;
  assigned_task_id: number | null;
  user_id: string;
  message_type: SubmissionMessageType;
  content: string;
  submission_link: string | null;
  submission_comment: string | null;
  created_at: string;
  edited_at: string | null;
  edited_by: string | null;
  /** Revision only: not the VA's fault, so it cost them nothing. */
  no_fault?: boolean | null;
  /** Revision only: why it was asked for — see revisionReason.ts. */
  revision_reason?: string | null;
  attachments: TaskSubmissionAttachment[];
  profiles?: { id: string; full_name: string | null; username: string | null } | null;
}

/** A submission row joined to enough task context for the hub's list/calendar. */
export interface SubmissionFeedItem extends TaskSubmission {
  task: {
    id: number;
    task_name: string;
    account: string | null;
    project: string | null;
    project_id: string | null;
    /** "objective" | "operation", or null when the task belongs to no project. */
    project_kind: SubmissionScope | null;
    project_name: string | null;
  };
}

/**
 * Where a submitted task came from. "adhoc" is the absence of a link — a task
 * created outside any Objective or Operation (`assigned_tasks.project_id` is
 * null), which is why it can't be expressed as a project kind.
 */
export type SubmissionScope = "objective" | "operation";
export type SubmissionScopeFilter = SubmissionScope | "adhoc" | "all";

/**
 * Who may review a submission (approve / request revision) or correct a saved
 * one: "Admin and above" — Admin, Manager, CEO, Founder.
 *
 * This list is deliberately standalone and NOT an alias of hasModerationAccess()
 * or hasBroadAdminAccess(), even though it currently overlaps one of them. The
 * tier was chosen for this feature specifically, so retiering Feedback or Bug
 * Report moderation later must not silently change who can approve submitted
 * work. Change this list only when the answer for *submissions* changes.
 *
 * Note it excludes Coordinator and Specialist, and it does not grant on
 * department: an Accounting Specialist reaches financials via
 * hasFinancialAccess(), which is a separate question from reviewing work.
 */
export const SUBMISSION_REVIEW_ROLES = ["admin", "manager", "ceo", "founder"] as const;

export function canReviewSubmissions(
  profile?: { role?: string | null } | null
): boolean {
  if (!profile?.role) return false;
  return (SUBMISSION_REVIEW_ROLES as readonly string[]).includes(profile.role);
}

/**
 * Emptying the trash is the only destructive action in this feature: it
 * permanently removes submissions and their files, with no undo. Founder only
 * — deliberately narrower than SUBMISSION_REVIEW_ROLES, which can trash but
 * not destroy.
 */
export function canEmptySubmissionTrash(
  profile?: { role?: string | null } | null
): boolean {
  return profile?.role === "founder";
}

/** A message on its own has to say something — this is the bar. */
export const MIN_SUBMISSION_WORDS = 15;

export function countWords(text: string | null | undefined): number {
  return (text ?? "").trim().split(/\s+/).filter(Boolean).length;
}

/**
 * What counts as a real submission. A file or a link is evidence on its own,
 * so either passes alone. A message with nothing attached has to carry the
 * whole account of the work, which "Completed" plainly does not.
 */
export function submissionMeetsBar({
  message,
  link,
  fileCount,
}: {
  message?: string | null;
  link?: string | null;
  fileCount: number;
}): boolean {
  if (fileCount > 0) return true;
  if (link?.trim()) return true;
  return countWords(message) >= MIN_SUBMISSION_WORDS;
}

export const SUBMISSION_TYPE_LABELS: Record<SubmissionMessageType, string> = {
  instruction: "Instruction",
  submission: "Submission",
  revision: "Revision requested",
  approval: "Approved",
  approval_reversed: "Approval reversed",
  revision_reversed: "Revision reversed",
  rejection: "Rejected",
  rejection_reversed: "Rejection reversed",
  flag: "Flagged",
  flag_cleared: "Flag cleared",
  comment: "Note",
};

/** Badge classes per thread entry type, matching the app's status-badge shape. */
export const SUBMISSION_TYPE_BADGE: Record<SubmissionMessageType, string> = {
  instruction: "bg-slate-blue-soft text-slate-blue border-slate-blue/20",
  submission: "bg-sky-50 text-sky-600 border-sky-200",
  revision: "bg-amber-50 text-amber-600 border-amber-200",
  approval: "bg-emerald-50 text-emerald-600 border-emerald-200",
  approval_reversed: "bg-terracotta-soft text-terracotta border-terracotta/20",
  revision_reversed: "bg-terracotta-soft text-terracotta border-terracotta/20",
  rejection: "bg-red-50 text-red-500 border-red-200",
  rejection_reversed: "bg-terracotta-soft text-terracotta border-terracotta/20",
  flag: "bg-terracotta-soft text-terracotta border-terracotta/20",
  flag_cleared: "bg-stone/10 text-stone border-stone/20",
  comment: "bg-stone/10 text-stone border-stone/20",
};

/**
 * Builds the `content` column for a submission. It's NOT NULL and is what the
 * timeline shows as the entry's headline, so a submission that carries only a
 * link or only files still gets a readable one-liner instead of an empty cell.
 */
export function submissionSummary({
  message,
  link,
  fileCount,
}: {
  message?: string | null;
  link?: string | null;
  fileCount: number;
}): string {
  const trimmed = message?.trim();
  if (trimmed) return trimmed;
  if (link?.trim()) return link.trim();
  if (fileCount === 1) return "Submitted 1 attachment";
  if (fileCount > 1) return `Submitted ${fileCount} attachments`;
  return "Submitted";
}

/**
 * A submission's link field, split into its individual URLs. The column
 * itself is a single text field — this is what lets it hold several links
 * (one per line) without a schema change, the same way a textarea full of
 * pasted lines already worked before anything read it as more than one URL.
 */
export function splitSubmissionLinks(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Fetches the full thread for one assigned task, oldest first. */
export async function fetchSubmissions(assignedTaskId: number): Promise<TaskSubmission[]> {
  try {
    const res = await fetch(`/api/assigned-tasks/${assignedTaskId}/submissions`, {
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return data.submissions ?? [];
  } catch {
    return [];
  }
}
