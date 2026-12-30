import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { hasAdminPermission } from "@/lib/adminPermissions";
import {
  canReviewSubmissions,
  submissionSummary,
  submissionMeetsBar,
  MIN_SUBMISSION_WORDS,
  type SubmissionMessageType,
} from "@/lib/submissions";
import { sendTelegram, sendTelegramPhoto, sendTelegramDocument, telegramEnabled, esc, mention } from "@/lib/telegram";
import { reviewLinks, cheerApproval } from "@/lib/reviewLinks";
import { submissionCheer } from "@/lib/submissionCheer";
import { entryDurationMs, humanDuration } from "@/lib/shiftSummary";
import { notifyRecipients } from "@/lib/notifyRecipients";
import { notifyOne } from "@/lib/notifyOne";
import { notifyAssigneesOfApproval } from "@/lib/notifyApproval";
import { syncFixedPayTaskStatus } from "@/lib/fixedPayTaskSync";
import { reversalOf } from "@/lib/submissionThread";
import { isRevisionReason, type RevisionReason } from "@/lib/revisionReason";
import { cleanVarianceReason, type TaskVarianceInfo } from "@/lib/timeVariance";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

type CallerProfile = {
  role?: string | null;
  department?: string | null;
  admin_permissions?: string[] | null;
} | null;

/**
 * Categories that are logged rather than reviewed. Work in these completes the
 * moment it's submitted and stays out of the review queue — only "Task" work
 * is something a reviewer is expected to look at.
 */
const AUTO_COMPLETE_CATEGORIES = ["Communication", "Planning", "Collaboration"];

const SUBMISSION_SELECT =
  "id, assigned_task_id, user_id, message_type, content, submission_link, submission_comment, created_at, edited_at, edited_by, no_fault, revision_reason, profiles!task_submissions_user_id_profiles_fkey(id, full_name, username)";

function isAdminEquivalent(profile: CallerProfile) {
  return profile?.role === "admin" || profile?.role === "manager" || hasAdminPermission(profile, "task_management");
}

/** Same access rule as task attachments: admin-equivalent, or an assignee of the task. */
async function canAccessTask(
  supabase: Awaited<ReturnType<typeof createClient>>,
  taskId: string,
  userId: string,
  profile: CallerProfile
) {
  if (isAdminEquivalent(profile)) return true;

  const { data, error } = await supabase
    .from("assigned_task_assignees")
    .select("id")
    .eq("assigned_task_id", taskId)
    .eq("va_id", userId)
    .maybeSingle();

  if (error && error.code !== "PGRST116") throw error;
  return Boolean(data);
}

/**
 * Estimate vs actual for the Submit and review screens (Handling Time in the
 * scoring draft). Actual is every timed entry played against the task, a
 * running one counted up to now. Best-effort: null on any error, so a task's
 * thread never fails to load over this.
 */
async function taskVariance(admin: ReturnType<typeof adminClient>, taskId: string): Promise<TaskVarianceInfo | null> {
  try {
    const [{ data: task, error: taskError }, { data: logs, error: logError }] = await Promise.all([
      admin
        .from("assigned_tasks")
        .select("planned_minutes, original_planned_minutes, variance_reason, fixed_pay_task_id")
        .eq("id", taskId)
        .maybeSingle(),
      admin
        .from("time_logs")
        .select("duration_ms, start_time, end_time")
        .eq("assigned_task_id", taskId)
        .is("deleted_at", null),
    ]);
    if (taskError || logError || !task) return null;
    const now = Date.now();
    const actualMs = (logs ?? []).reduce(
      (sum, l) =>
        sum + entryDurationMs(l as { start_time: string; end_time: string | null; duration_ms: number | null }, now),
      0
    );
    return {
      plannedMinutes: (task.planned_minutes as number | null) ?? null,
      // Only set once an estimate is changed; until then the current one is the first.
      originalPlannedMinutes:
        (task.original_planned_minutes as number | null) ?? (task.planned_minutes as number | null) ?? null,
      actualMs,
      varianceReason: (task.variance_reason as string | null) ?? null,
      timed: task.fixed_pay_task_id == null,
    };
  } catch {
    return null;
  }
}

function adminClient() {
  return createAdminClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Attaches each submission's files, with signed URLs (1 hour), to its row. */
async function withAttachments(
  admin: ReturnType<typeof adminClient>,
  submissions: Array<Record<string, unknown> & { id: number }>
) {
  if (submissions.length === 0) return [];

  const { data: files } = await admin
    .from("assigned_task_attachments")
    .select("id, submission_id, filename, storage_path, file_size, mime_type, kind")
    .in(
      "submission_id",
      submissions.map((s) => s.id)
    );

  // Resolve every signed URL into a flat array first, then group in one
  // synchronous pass once they've all settled — grouping directly inside the
  // Promise.all (read the shared list, push, write back) races when two
  // files land on the same submission: whichever write lands second
  // silently drops the first file, since it read the list before the other
  // write happened.
  const bySubmission = new Map<number, Array<Record<string, unknown>>>();
  const signedFiles = await Promise.all(
    (files ?? []).map(async (file) => {
      const { data: signed } = await admin.storage
        .from("task-attachments")
        .createSignedUrl(file.storage_path as string, 3600);
      return { ...file, url: signed?.signedUrl ?? null };
    })
  );
  for (const file of signedFiles) {
    const list = bySubmission.get(file.submission_id as number) ?? [];
    list.push(file);
    bySubmission.set(file.submission_id as number, list);
  }

  return submissions.map((s) => ({ ...s, attachments: bySubmission.get(s.id) ?? [] }));
}

/**
 * Pulls the real links out of a submission's link field. Accepts full URLs
 * and scheme-less ones ("www.site.com", "site.com/page", which get https://
 * added), several per field, and ignores filler like "N/A" or "none".
 */
function extractLinks(raw: string): string[] {
  const found: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    const t = token.replace(/[)\].;]+$/, "");
    if (/^https?:\/\/\S+/i.test(t)) found.push(t);
    else if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/\S*)?$/i.test(t)) found.push(`https://${t}`);
  }
  return [...new Set(found)];
}

/** Enough to show the work without turning one submission into a wall of
 *  images. Anything past this stays in the admin panel. */
const MAX_FILES_POSTED = 5;

/**
 * Posts a submission's files into the submissions chat, under its alert.
 *
 * Images go as photos so they can be judged at a glance; everything else goes
 * as a document, which Telegram shows by filename with a download button.
 * sendPhoto rejects anything that is not an image, so the split is required
 * rather than cosmetic — a PDF sent as a photo simply fails.
 *
 * Entirely best-effort: the submission is saved and the alert delivered before
 * this runs, so a file that will not load costs nothing.
 */
async function postSubmissionFiles(
  admin: ReturnType<typeof adminClient>,
  submissionId: number,
  replyToMessageId?: number
): Promise<void> {
  try {
    const { data: files } = await admin
      .from("assigned_task_attachments")
      .select("filename, storage_path, mime_type")
      .eq("submission_id", submissionId)
      .limit(MAX_FILES_POSTED);

    for (const file of files ?? []) {
      // Five minutes is plenty to fetch it and hand it to Telegram, and short
      // enough that the URL is useless if it ever escaped a log.
      const { data: signed } = await admin.storage
        .from("task-attachments")
        .createSignedUrl(file.storage_path as string, 300);
      if (!signed?.signedUrl) continue;

      const res = await fetch(signed.signedUrl);
      if (!res.ok) continue;
      const bytes = Buffer.from(await res.arrayBuffer());
      const name = String(file.filename ?? "file");

      if (String(file.mime_type ?? "").startsWith("image/")) {
        await sendTelegramPhoto("submissions", bytes, name, { replyToMessageId });
      } else {
        await sendTelegramDocument("submissions", bytes, name, { replyToMessageId });
      }
    }
  } catch (err) {
    console.error("submission files to telegram failed:", err);
  }
}

/**
 * GET /api/assigned-tasks/[id]/submissions
 * The full thread for one task, oldest first.
 */
export async function GET(request: Request, { params }: RouteContext) {
  // Bearer-token fallback for the desktop app, same as POST below: its Submit
  // window reads the estimate vs actual from here. Same access rule applies.
  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || undefined;
  const supabase = await createClient(bearerToken);
  const {
    data: { user },
  } = await supabase.auth.getUser(bearerToken);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department, admin_permissions")
    .eq("id", user.id)
    .single();

  const { id } = await params;

  try {
    if (!(await canAccessTask(supabase, id, user.id, profile))) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Unable to verify access" },
      { status: 500 }
    );
  }

  const admin = adminClient();
  const { data, error } = await admin
    .from("task_submissions")
    .select(SUBMISSION_SELECT)
    .eq("assigned_task_id", id)
    .is("deleted_at", null)
    .order("created_at", { ascending: true });

  if (error) return Response.json({ error: error.message }, { status: 500 });

  const [submissions, variance] = await Promise.all([
    withAttachments(admin, (data ?? []) as never),
    taskVariance(admin, id),
  ]);
  return Response.json({ submissions, variance });
}

/**
 * POST /api/assigned-tasks/[id]/submissions
 *
 * Accepts multipart/form-data (`message`, `link`, and zero or more `file`) or
 * JSON (`{ message, link, message_type }`). Files land in the same
 * `task-attachments` bucket as regular task attachments and are tagged with
 * the new submission's id, which is what the "Submission" label in the task
 * editor keys off.
 *
 * This route does NOT move the task's status — the caller follows a successful
 * POST with setAssignedTaskStatus(), so every status write in the app keeps
 * going through that one path (see src/lib/assignedTaskStatus.ts).
 */
export async function POST(request: Request, { params }: RouteContext) {
  // Bearer-token fallback for the desktop app — see project-messages/route.ts's
  // identical comment and PR #167. GET above takes it too (the desktop Submit
  // window's estimate vs actual); PATCH/DELETE are admin-only surfaces the
  // desktop app doesn't call.
  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || undefined;
  const supabase = await createClient(bearerToken);
  const {
    data: { user },
  } = await supabase.auth.getUser(bearerToken);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department, admin_permissions")
    .eq("id", user.id)
    .single();

  const { id } = await params;

  try {
    if (!(await canAccessTask(supabase, id, user.id, profile))) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Unable to verify access" },
      { status: 500 }
    );
  }

  let message = "";
  let link = "";
  let messageType: SubmissionMessageType = "submission";
  let files: File[] = [];
  /**
   * Files the browser already uploaded straight to storage via
   * submissions/upload-url. Anything larger than a few MB can't come through
   * this request at all — Vercel caps the body at 4.5MB — so the bytes go
   * direct and only the paths arrive here.
   */
  let pendingAttachments: Array<{
    path: string;
    filename: string;
    size: number;
    mime_type: string | null;
    kind: string | null;
  }> = [];
  /** A revision may carry a new deadline for the rework. */
  let dueAt: string | null = null;
  /** A revision that isn't the VA's fault — no accuracy points taken, not
   *  counted toward revision_count (Toni's call, 2026-11-15). */
  let noFault = false;
  /** Why the revision was asked for (scoring draft, 2026-12-30). Optional
   *  here — the Telegram link and older callers don't send one — but the
   *  Review window requires it. No fault implies noFault above. */
  let rawRevisionReason: unknown = undefined;
  /**
   * The VA's own call on a "submission": still working ("in_progress", stays
   * on the dashboard) or done ("completed", same as every submission before
   * this). Defaults to "completed" so an older caller (desktop app, a stray
   * script) that never sends this keeps behaving exactly as it always has.
   */
  let progressStatus: "in_progress" | "completed" = "completed";
  /** Only meaningful on an in_progress submission — the VA's own escape
   *  hatch asking for Toni's eyes on this one instead of auto-approving. */
  let reviewRequested = false;
  /** How long the Submit Work modal was open for, ms — folded into the
   *  task's most recent time log's form_fill_ms (Toni's call, 2026-11-13),
   *  same "Wizard Time" column the Log an Activity form already writes. */
  let formFillMs = 0;
  /** Submit only: why the task ran more than 10% over its estimate. Saved on
   *  the task, not the submission (scoring draft: "saved on the task"). */
  let varianceReason: string | null = null;
  /**
   * On an approval, the reviewer can opt to file the reviewed submission's
   * links and attachments into its objective/operation's Docs & Files. Off
   * unless explicitly ticked — submissions are no longer collected there
   * automatically.
   */
  let fileSubmissionId: number | null = null;

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return Response.json({ error: "Invalid form data" }, { status: 400 });
    }
    message = String(formData.get("message") ?? "").trim();
    link = String(formData.get("link") ?? "").trim();
    const rawType = String(formData.get("message_type") ?? "submission");
    messageType = rawType as SubmissionMessageType;
    files = formData.getAll("file").filter((entry): entry is File => entry instanceof File);
    if (String(formData.get("progress_status") ?? "") === "in_progress") progressStatus = "in_progress";
    reviewRequested = String(formData.get("review_requested") ?? "") === "true";
  } else {
    const body = await request.json().catch(() => ({}));
    dueAt = typeof body.due_at === "string" && body.due_at ? body.due_at : null;
    noFault = body.no_fault === true;
    rawRevisionReason = body.revision_reason;
    message = String(body.message ?? "").trim();
    link = String(body.link ?? "").trim();
    messageType = (body.message_type ?? "submission") as SubmissionMessageType;
    if (body.progress_status === "in_progress") progressStatus = "in_progress";
    reviewRequested = body.review_requested === true;
    formFillMs = Number.isFinite(Number(body.form_fill_ms)) ? Math.max(0, Math.floor(Number(body.form_fill_ms))) : 0;
    varianceReason = cleanVarianceReason(body.variance_reason);
    if (body.file_to_project === true && Number.isInteger(body.file_submission_id)) {
      fileSubmissionId = body.file_submission_id as number;
    }

    // Only paths under this task's own folder — the upload-url route is what
    // hands those out, and a caller must not be able to claim someone else's
    // file by naming its path here.
    const prefix = `tasks/${id}/submissions/`;
    pendingAttachments = (Array.isArray(body.attachments) ? body.attachments : [])
      .filter(
        (a: unknown): a is { path: string; filename?: string; size?: number; mime_type?: string; kind?: string } =>
          Boolean(a) &&
          typeof (a as { path?: unknown }).path === "string" &&
          (a as { path: string }).path.startsWith(prefix)
      )
      .map((a: { path: string; filename?: string; size?: number; mime_type?: string; kind?: string }) => ({
        path: a.path,
        filename: String(a.filename ?? a.path.split("/").pop() ?? "attachment"),
        size: Number(a.size ?? 0),
        mime_type: a.mime_type ?? null,
        kind: a.kind === "screenshot" || a.kind === "file" ? a.kind : null,
      }));
  }

  // Only Admin/CEO/Founder can post review outcomes; everyone with task access
  // can submit work or append a note.
  const reviewTypes: SubmissionMessageType[] = [
    "instruction",
    "revision",
    "approval",
    "approval_reversed",
    "revision_reversed",
    "rejection",
    "rejection_reversed",
    "flag",
    "flag_cleared",
  ];
  if (reviewTypes.includes(messageType) && !canReviewSubmissions(profile)) {
    return Response.json(
      { error: `Only Admin, CEO, or Founder can post '${messageType}'` },
      { status: 403 }
    );
  }

  let revisionReason: RevisionReason | null = null;
  if (messageType === "revision" && rawRevisionReason != null && rawRevisionReason !== "") {
    if (!isRevisionReason(rawRevisionReason)) {
      return Response.json({ error: "Unknown revision reason" }, { status: 400 });
    }
    revisionReason = rawRevisionReason;
    if (revisionReason === "no_fault") noFault = true;
  }

  // A screenshot or file is evidence on its own — a note attaching one
  // shouldn't also demand typed text to go with it.
  const noteFileCount = files.length + pendingAttachments.length;
  if (messageType !== "submission" && !message && !link && noteFileCount === 0) {
    return Response.json({ error: "A message or an attachment is required" }, { status: 400 });
  }

  const admin = adminClient();

  const { data: task, error: taskError } = await admin
    .from("assigned_tasks")
    .select("id, category, review_required, task_name, task_detail, account, project, organization_id, assigned_by, created_by, fixed_pay_task_id")
    .eq("id", id)
    .single();
  if (taskError || !task) {
    return Response.json({ error: "Task not found" }, { status: 404 });
  }

  // The evidence bar exists so a reviewer has something to judge. A task
  // flagged review_required = false is never read by one, so demanding 15
  // words of it is friction with no reader — it only needs to not be empty,
  // so the submission record still says something happened.
  if (messageType === "submission") {
    const fileCount = files.length + pendingAttachments.length;
    const needsEvidence = task.review_required !== false;
    const ok = needsEvidence
      ? submissionMeetsBar({ message, link, fileCount })
      : Boolean(message.trim() || link.trim() || fileCount > 0);
    if (!ok) {
      return Response.json(
        {
          error: needsEvidence
            ? `Add an attachment or a link, or describe the work in at least ${MIN_SUBMISSION_WORDS} words.`
            : "Add an attachment, a message, or a link before submitting.",
        },
        { status: 400 }
      );
    }
  }

  const { data: submission, error: insertError } = await admin
    .from("task_submissions")
    .insert({
      assigned_task_id: Number(id),
      va_task_assignment_id: null,
      user_id: user.id,
      message_type: messageType,
      due_at: dueAt,
      ...(messageType === "revision" && noFault ? { no_fault: true } : {}),
      ...(revisionReason ? { revision_reason: revisionReason } : {}),
      ...(messageType === "submission"
        ? { progress_status: progressStatus, review_requested: progressStatus === "in_progress" && reviewRequested }
        : {}),
      content: submissionSummary({
        message,
        link,
        fileCount: files.length + pendingAttachments.length,
      }),
      submission_link: link || null,
      submission_comment: message || null,
    })
    .select(SUBMISSION_SELECT)
    .single();

  if (insertError || !submission) {
    // Files the browser already put in storage have nothing to hang off now.
    if (pendingAttachments.length > 0) {
      await admin.storage.from("task-attachments").remove(pendingAttachments.map((a) => a.path));
    }
    return Response.json(
      { error: insertError?.message ?? "Unable to save submission" },
      { status: 400 }
    );
  }

  // The VA's reason for running over the estimate. Best-effort, like the
  // wizard time below: the submission itself is already saved.
  if (messageType === "submission" && varianceReason) {
    await admin.from("assigned_tasks").update({ variance_reason: varianceReason }).eq("id", Number(id));
  }

  // Submit Work's own wizard time, folded into the task's most recent time
  // log — additive, since a task-switch wizard may already have put time on
  // that same row. Best-effort: never blocks the submission itself.
  if (messageType === "submission" && formFillMs > 0) {
    const { data: recentLog } = await admin
      .from("time_logs")
      .select("id, form_fill_ms")
      .eq("assigned_task_id", Number(id))
      .eq("user_id", user.id)
      .order("start_time", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recentLog) {
      await admin
        .from("time_logs")
        .update({ form_fill_ms: (recentLog.form_fill_ms ?? 0) + formFillMs })
        .eq("id", recentLog.id);
    }
  }

  // Upload files last: if any of them fails the whole submission is rolled
  // back, so a VA never ends up with a half-recorded submission they can't
  // edit their way out of.
  const uploadedPaths: string[] = pendingAttachments.map((a) => a.path);
  try {
    // Already in storage — they only need their row.
    for (const attachment of pendingAttachments) {
      const { error: attachError } = await admin.from("assigned_task_attachments").insert({
        assigned_task_id: Number(id),
        submission_id: submission.id,
        filename: attachment.filename,
        storage_path: attachment.path,
        file_size: attachment.size || null,
        mime_type: attachment.mime_type,
        uploaded_by: user.id,
        kind: attachment.kind,
      });
      if (attachError) throw new Error(attachError.message);
    }

    for (const [index, file] of files.entries()) {
      if (file.size > 52428800) throw new Error("File too large (max 50MB)");

      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const storagePath = `tasks/${id}/submissions/${submission.id}/${Date.now()}-${index}-${safeName}`;

      const { error: uploadError } = await admin.storage
        .from("task-attachments")
        .upload(storagePath, await file.arrayBuffer(), {
          contentType: file.type || "application/octet-stream",
          upsert: false,
        });
      if (uploadError) throw new Error(uploadError.message);
      uploadedPaths.push(storagePath);

      const { error: attachError } = await admin.from("assigned_task_attachments").insert({
        assigned_task_id: Number(id),
        submission_id: submission.id,
        filename: file.name,
        storage_path: storagePath,
        file_size: file.size,
        mime_type: file.type || null,
        uploaded_by: user.id,
      });
      if (attachError) throw new Error(attachError.message);
    }
  } catch (error) {
    await admin.from("assigned_task_attachments").delete().eq("submission_id", submission.id);
    if (uploadedPaths.length > 0) {
      await admin.storage.from("task-attachments").remove(uploadedPaths);
    }
    // The append-only rule is for VAs via RLS; the service role can still undo
    // its own failed write, which is the only case this delete covers.
    await admin.from("task_submissions").delete().eq("id", submission.id);
    return Response.json(
      { error: error instanceof Error ? error.message : "Unable to save attachments" },
      { status: 500 }
    );
  }

  // Auto-attach this task's own screenshots to the submission — a glanceable
  // record of what was happening while it ran, with no extra step for the
  // VA. Screenshots stay in Google Drive (the hard rule); this only adds a
  // pointer, the same way task_screenshots already links to time_logs via
  // log_id. Scoped to screenshots not already claimed by an earlier
  // submission on this task (submission_id is null), so a second round only
  // picks up what's new since then. Best-effort: a screenshot that fails to
  // link costs nothing the submission itself doesn't already have (Phase 3,
  // Toni's call, 2026-11-02).
  if (messageType === "submission") {
    try {
      const { data: taskLogs } = await admin
        .from("time_logs")
        .select("id")
        .eq("assigned_task_id", id);
      const logIds = (taskLogs ?? []).map((l) => l.id as number);
      if (logIds.length > 0) {
        await admin
          .from("task_screenshots")
          .update({ submission_id: submission.id })
          .in("log_id", logIds)
          .is("submission_id", null);
      }
    } catch (err) {
      console.error("submission screenshot linking failed:", err);
    }
  }

  // ── Auto-outcome ─────────────────────────────────────────────────────────
  // Some submissions never need a human decision:
  //   * Communication / Planning / Collaboration work is logged, not reviewed
  //     — it completes on submit.
  //   * A task flagged review_required = false is approved on submit, and an
  //     approval entry is written so the thread still records why it closed.
  // review_required === true always wins over the category rule above — an
  // output-based task under an account/project the Communication/Planning/
  // Collaboration auto-category rule matches (autoCategoryForTask, e.g. any
  // Virtual Concierge task filed under "Team Development") would otherwise
  // auto-complete on submit with nobody ever reviewing it, silently ignoring
  // the "Review Required: Yes" the task was explicitly created with.
  // Decided here rather than in the browser so it can't be skipped, and so the
  // approval entry can be written by the system without the caller needing
  // reviewer rights. The status move itself still goes through the client's
  // setAssignedTaskStatus, keeping one status-write path.
  let autoStatus: string | null = null;

  // An in_progress submission is a status report, not a handoff — Toni's
  // call (2026-11-02): the dashboard holds onto the task either way,
  // regardless of whether review was requested. autoStatus = "on_queue" in
  // both branches below keeps it inside AssignedTasksWidget's
  // VA_VISIBLE_STATUSES (which only hides "submitted"/"approved"/"completed"
  // etc. — "on_queue" stays visible and startable). What differs between the
  // two branches is only whether Toni sees it in her review queue: with no
  // companion approval row, the submission falls through to the ordinary
  // "awaiting" state (src/app/api/submissions/route.ts's reviewState), same
  // as any other unreviewed submission; with one, it reads "approved" and
  // drops out of her queue, same companion-approval-row pattern the
  // review_required === false branch below already uses. Checked first and
  // unconditionally — unlike the category/review_required rule below, this
  // one isn't about whether the task itself needs review, it's about what
  // the VA just reported.
  if (messageType === "submission" && progressStatus === "in_progress") {
    autoStatus = "on_queue";
    if (!reviewRequested) {
      await admin.from("task_submissions").insert({
        assigned_task_id: Number(id),
        va_task_assignment_id: null,
        user_id: user.id,
        message_type: "approval",
        content: "Auto approved — in-progress update, no review requested",
        submission_comment: "Auto approved — in-progress update, no review requested",
      });
    }
  } else if (messageType === "submission" && task.review_required !== true) {
    // Reuses the row fetched for the existence check above. The previous
    // version issued a second lookup and ignored its error, so any failure
    // there silently skipped the whole auto-outcome — which is exactly how
    // tasks 314 and 315 ended up sitting in the queue.
    if (AUTO_COMPLETE_CATEGORIES.includes((task.category ?? "").trim())) {
      autoStatus = "completed";
    } else if (task.review_required === false) {
      autoStatus = "approved";
      await admin.from("task_submissions").insert({
        assigned_task_id: Number(id),
        va_task_assignment_id: null,
        user_id: user.id,
        message_type: "approval",
        content: "Auto approved — this task does not require review",
        submission_comment: "Auto approved — this task does not require review",
      });
    }
  }

  // autoStatus alone can't tell the Telegram block below whether a human
  // decision is still pending: the in_progress + review_requested branch
  // above sets autoStatus = "on_queue" (so the dashboard still holds the
  // task) even though nobody has approved anything yet. This is the one
  // case where autoStatus being set doesn't mean the submission is settled.
  const pendingReview =
    messageType === "submission" &&
    (autoStatus === null || (progressStatus === "in_progress" && reviewRequested));

  // Write the auto-outcome status here rather than leaving it to the caller.
  // The browser still moves the status for a normal submission, but an auto
  // outcome must not depend on it: a stale tab or a dropped response would
  // leave the thread saying "auto approved" while the task sat in the review
  // queue. Observed on task 313, which stayed `submitted` with no approval.
  if (autoStatus) {
    const stamp = new Date().toISOString();
    await admin
      .from("assigned_task_assignees")
      .update({ status: autoStatus, updated_at: stamp })
      .eq("assigned_task_id", id);
    await admin
      .from("assigned_tasks")
      .update({ status: autoStatus, updated_at: stamp })
      .eq("id", id);
    await syncFixedPayTaskStatus(admin, id, autoStatus);
  }

  // Only an approval somebody actually made. An approval posted from the admin
  // panel arrives here as message_type "approval"; the Telegram button calls
  // this from its own route. Congratulating from both matters, or the cheer
  // would depend on which screen the reviewer happened to use.
  //
  // Auto-approval is deliberately excluded. A task with review_required = false
  // closes on submit without anyone looking at it, so "signed off and approved,
  // well done" is congratulating a rule rather than a person — and it arrived
  // in the same breath as the submission notice, which read as the bot talking
  // to itself.
  let fileError: string | null = null;
  if (messageType === "approval" && fileSubmissionId != null) {
    // Scoped to this task so a caller can't flag another task's submission.
    const { data: filed, error } = await admin
      .from("task_submissions")
      .update({ filed_to_project: true })
      .eq("id", fileSubmissionId)
      .eq("assigned_task_id", Number(id))
      .select("id");
    if (error) fileError = error.message;
    else if (!filed || filed.length === 0) fileError = "Submission not found on this task";
  }

  if (messageType === "approval") {
    await cheerApproval(Number(id));

    // And tell the person who did the work, the same way a revision request
    // does: bell entry plus a private Telegram message. Runs after the
    // approval is recorded and never throws, so it can't undo or fail it.
    const { data: aProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    await notifyAssigneesOfApproval(admin, {
      taskId: Number(id),
      taskName: task.task_name,
      reviewerId: user.id,
      reviewerName: aProf?.full_name || aProf?.username || "A reviewer",
      note: message,
      submissionId: submission.id as number,
    });
  }

  // Telegram alert on every submission, including the ones that close on
  // submit — those still represent work handed in, and Toni wants to see them
  // land. The auto-outcome is named in the message so a submission needing
  // review is still distinguishable at a glance.
  //
  // Best-effort: the submission is already committed and must not fail on a
  // Telegram problem.
  // Role-based routing: submissions notify the Founder (Toni), in-app + Telegram.
  //
  // Except work a client assigned (organization_id set): that client is the
  // reviewer, so the notice goes to them — not to Toni, the reviewer chat or
  // the team chat, none of which should see another business's work.
  const clientOrgTask = Boolean(task.organization_id);
  if (messageType === "submission" && clientOrgTask) {
    const clientId = (task.assigned_by || task.created_by) as string | null;
    // The org's Managers (VAs the client promoted) hear about it too.
    const { data: managers } = await admin
      .from("organization_members")
      .select("va_id")
      .eq("organization_id", task.organization_id as string)
      .eq("status", "active")
      .eq("role", "manager");
    const targets = new Map<string, string>();
    if (clientId) targets.set(clientId, "/client/productivity/submissions");
    for (const m of managers ?? []) {
      // No review screen for them yet (Phase 2), so no deep link.
      if (m.va_id && !targets.has(m.va_id as string)) targets.set(m.va_id as string, "");
    }
    targets.delete(user.id);
    if (targets.size > 0) {
      const { data: sProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
      const submitter = sProf?.full_name || sProf?.username || "Your VA";
      for (const [targetUserId, linkPath] of targets) {
        await notifyOne(admin, {
          targetUserId,
          senderId: user.id,
          content: `${submitter} submitted: ${task.task_name ?? "a task"}`,
          telegram: `📤 <b>New submission</b> from ${esc(submitter)}`,
          topic: "submissions",
          assignedTaskId: Number(id),
          submissionId: submission.id as number,
          linkPath: linkPath || null,
        });
      }
    }
  }
  if (messageType === "submission" && !clientOrgTask) {
    const { data: sProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    const submitter = sProf?.full_name || sProf?.username || "A VA";
    await notifyRecipients({
      roles: ["founder"],
      actorId: user.id,
      content: `${submitter} submitted: ${task.task_name ?? "a task"}`,
      telegramMessage: `📤 <b>New submission</b> from ${esc(submitter)}`,
      topic: "submissions",
      assignedTaskId: Number(id),
      submissionId: submission.id as number,
    });
  }

  // A note/comment on the thread notifies everyone involved in the task — the
  // assignee(s) and the creator — except whoever wrote it, so a comment doesn't
  // sit unseen. Bell + Telegram, best-effort.
  if (messageType === "comment") {
    const { data: cProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    const commenter = cProf?.full_name || cProf?.username || "Someone";
    const [{ data: assignees }, { data: taskRow }] = await Promise.all([
      admin.from("assigned_task_assignees").select("va_id").eq("assigned_task_id", id),
      admin.from("assigned_tasks").select("created_by").eq("id", id).single(),
    ]);
    const targets = new Set<string>();
    for (const a of assignees ?? []) if (a.va_id && a.va_id !== user.id) targets.add(a.va_id as string);
    if (taskRow?.created_by && taskRow.created_by !== user.id) targets.add(taskRow.created_by as string);
    const snippet = message && message.length > 160 ? `${message.slice(0, 160)}…` : (message || "");
    for (const target of targets) {
      await notifyOne(admin, {
        targetUserId: target,
        senderId: user.id,
        content: `${commenter} commented on “${task.task_name ?? "a task"}”${snippet ? `: ${snippet}` : ""}`,
        telegram: `💬 <b>${esc(commenter)}</b> commented on <b>${esc(task.task_name ?? "a task")}</b>${snippet ? `\n\n${esc(snippet)}` : ""}`,
        topic: "submissions",
        assignedTaskId: Number(id),
        submissionId: submission.id as number,
      });
    }
  }

  // A revision request notifies whoever's actually doing the work — the
  // task's assignee(s) — except the reviewer requesting it. Same shape as
  // the comment notification above; this outcome never had one before,
  // whether requested from the old inline buttons or the review modal (both
  // land here through the same POST).
  if (messageType === "revision") {
    const { data: rProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    const reviewer = rProf?.full_name || rProf?.username || "A reviewer";
    const { data: assignees } = await admin
      .from("assigned_task_assignees")
      .select("va_id")
      .eq("assigned_task_id", id);
    const targets = new Set<string>();
    for (const a of assignees ?? []) if (a.va_id && a.va_id !== user.id) targets.add(a.va_id as string);
    const snippet = message && message.length > 160 ? `${message.slice(0, 160)}…` : (message || "");
    for (const target of targets) {
      await notifyOne(admin, {
        targetUserId: target,
        senderId: user.id,
        content: `${reviewer} requested a revision on “${task.task_name ?? "a task"}”${noFault ? " (no fault — won't count against you)" : ""}${snippet ? `: ${snippet}` : ""}`,
        telegram: `🔁 <b>${esc(reviewer)}</b> requested a revision on <b>${esc(task.task_name ?? "a task")}</b>${noFault ? " (no fault — won't count against you)" : ""}${snippet ? `\n\n${esc(snippet)}` : ""}`,
        topic: "submissions",
        assignedTaskId: Number(id),
        submissionId: submission.id as number,
      });
    }
  }

  // A rejection notifies whoever did the work — the task will not come back
  // for another round, so unlike a revision request this is the end of the
  // line rather than a request to keep going. Same audience and shape as the
  // revision notification above.
  if (messageType === "rejection") {
    const { data: jProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    const rejector = jProf?.full_name || jProf?.username || "A reviewer";
    const { data: assignees } = await admin
      .from("assigned_task_assignees")
      .select("va_id")
      .eq("assigned_task_id", id);
    const targets = new Set<string>();
    for (const a of assignees ?? []) if (a.va_id && a.va_id !== user.id) targets.add(a.va_id as string);
    const snippet = message && message.length > 160 ? `${message.slice(0, 160)}…` : (message || "");
    for (const target of targets) {
      await notifyOne(admin, {
        targetUserId: target,
        senderId: user.id,
        content: `${rejector} rejected “${task.task_name ?? "a task"}”${snippet ? `: ${snippet}` : ""}`,
        telegram: `🚫 <b>${esc(rejector)}</b> rejected <b>${esc(task.task_name ?? "a task")}</b>${snippet ? `\n\n${esc(snippet)}` : ""}`,
        topic: "submissions",
        assignedTaskId: Number(id),
        submissionId: submission.id as number,
      });
    }
  }

  // A flag tells the VA their submission needs a look first — the reviewer has
  // a question that must be settled before any decision, and wants it treated as
  // a priority. Same audience and shape as a revision request; it is a heads-up,
  // not a mark against them, so the wording says so.
  if (messageType === "flag") {
    const { data: fProf } = await admin.from("profiles").select("full_name, username").eq("id", user.id).single();
    const flagger = fProf?.full_name || fProf?.username || "A reviewer";
    const { data: assignees } = await admin
      .from("assigned_task_assignees")
      .select("va_id")
      .eq("assigned_task_id", id);
    const targets = new Set<string>();
    for (const a of assignees ?? []) if (a.va_id && a.va_id !== user.id) targets.add(a.va_id as string);
    const snippet = message && message.length > 160 ? `${message.slice(0, 160)}…` : (message || "");
    for (const target of targets) {
      await notifyOne(admin, {
        targetUserId: target,
        senderId: user.id,
        content: `${flagger} flagged “${task.task_name ?? "a task"}” for a priority check — no revision requested${snippet ? `: ${snippet}` : ""}`,
        telegram: `🚩 <b>${esc(flagger)}</b> flagged <b>${esc(task.task_name ?? "a task")}</b> for a priority check. No revision has been requested.${snippet ? `

${esc(snippet)}` : ""}`,
        topic: "submissions",
        assignedTaskId: Number(id),
        submissionId: submission.id as number,
      });
    }
  }

  if (messageType === "submission" && !clientOrgTask && telegramEnabled("submissions")) {
    const { data: prof } = await admin
      .from("profiles")
      .select("full_name, username, telegram_chat_id")
      .eq("id", user.id)
      .single();
    const who = prof?.full_name || prof?.username || "A VA";
    const where = [task.account, task.project].filter(Boolean).join(" / ");

    // The task name is the label picked when the task was set up — "System
    // Setup", "SMC_Processing" — and says nothing about what was done.
    // task_detail does: it is the client memo, required before a task can be
    // created, and the words that reach the invoice. Shem's 2026-12-11
    // submission read "Task: System Setup" where the memo said "Do Bug
    // Investigation for AAO".
    const workLine =
      String(task.task_detail ?? "").trim() || "(Missing client memo)";

    // Output-based work is paid per task and logs no time at all, so it says
    // so rather than showing a duration that would always be zero.
    const outputBased = task.fixed_pay_task_id != null;
    let workedMs = 0;
    if (!outputBased) {
      const { data: workLogs } = await admin
        .from("time_logs")
        .select("duration_ms, start_time, end_time")
        .eq("assigned_task_id", id)
        .eq("user_id", user.id)
        .is("deleted_at", null);
      workedMs = (workLogs ?? []).reduce(
        (sum, l) =>
          sum +
          entryDurationMs(
            l as { start_time: string; end_time: string | null; duration_ms: number | null }
          ),
        0
      );
    }

    // Whether the work is finished or still going is the first thing a
    // reviewer needs, so it gets its own line rather than being implied by
    // the review wording ("Waiting for review" never said "completed").
    const workStatus = progressStatus === "in_progress" ? "🟡 In progress" : "✅ Completed";
    const reviewNote = pendingReview
      ? "review requested"
      : progressStatus === "in_progress" || autoStatus === "approved"
        ? "auto approved, no review needed"
        : "logged, no review needed";

    const lines = [
      `📤 <b>New submission</b> from ${mention(who, prof?.telegram_chat_id)}`,
      esc(workLine),
    ];
    if (where) lines.push(`Project: ${esc(where)}`);
    if (outputBased) lines.push("📦 Output based");
    else if (workedMs > 0) lines.push(`⏱ ${humanDuration(workedMs)}`);
    lines.push(`Status: <b>${workStatus}</b> — ${reviewNote}`);

    // The work itself. Most submissions here are a link rather than a file —
    // both of Flordeliz's today were — and the alert named the task without
    // ever showing what was handed in, so reviewing meant opening the admin
    // panel to find out. The buttons underneath are useless without it.
    // Only real links count. People type "N/A" in that box when there is
    // nothing to give, and "🔗 N/A" reads as though something was submitted.
    // A link typed without the scheme ("www.site.com", "site.com/page") is
    // still a link — it used to be dropped silently.
    const submittedLinks = extractLinks(link);
    if (submittedLinks.length > 0) {
      lines.push("", ...submittedLinks.map((url) => `🔗 ${esc(url)}`));
    }
    if (message) {
      const note = message.length > 400 ? message.slice(0, 400) + "…" : message;
      lines.push("", esc(note));
    }

    // Decide from the chat. Only offered where a decision is still open —
    // auto-approved work has already closed, and putting an Approve link on it
    // would invite a tap that does nothing. pendingReview rather than a bare
    // !autoStatus check: an in_progress + review_requested submission sets
    // autoStatus = "on_queue" (so the dashboard keeps the task) but still
    // genuinely needs a decision.
    if (pendingReview) {
      const links = reviewLinks(Number(id));
      lines.push(
        "",
        `<a href="${links.approve}">✅ Approve</a>  •  <a href="${links.revision}">🔁 Needs revision</a>`
      );
    }
    // Straight to this submission itself — the same link its "Copy link" pill
    // gives, which lands on the Submissions page scrolled to this entry —
    // rather than the task editor, which made the reviewer find it again.
    lines.push(
      "",
      `Open submission: https://minuteflow.click/productivity/submissions?taskId=${id}&submission=${submission.id}`
    );

    const sent = await sendTelegram("submissions", lines.join("\n"));

    // The submitted files themselves, under the alert. Work handed in is
    // usually judged by looking at it, and a link into the admin panel is a
    // detour when the picture could just be there.
    //
    // These live in Supabase Storage rather than Drive, so they are pulled
    // through a short-lived signed URL — the bucket is private and Telegram
    // fetching the path itself would get nothing.
    await postSubmissionFiles(admin, submission.id as number, sent.messageId);
  }

  // The team chat gets the moment, not the paperwork: who submitted and a word
  // about it, with no files, no link and no review buttons. Those belong in the
  // reviewer's chat — the team seeing work land is the point here, and the rest
  // is Toni's to act on.
  //
  // This is the only thing the bot says to the whole team that is unambiguously
  // good news. Everything else it posts there is a reminder or a warning.
  if (messageType === "submission" && !clientOrgTask && telegramEnabled("team")) {
    const { data: prof } = await admin
      .from("profiles")
      .select("full_name, username, telegram_chat_id")
      .eq("id", user.id)
      .single();
    const who = prof?.full_name || prof?.username || "Someone";
    await sendTelegram(
      "team",
      submissionCheer(mention(who, prof?.telegram_chat_id), task.task_name)
    );
  }

  // The task's own due date moves too, so the calendar and the task editor
  // show what is expected now. Past verdicts are unaffected: a submission is
  // judged against the deadline recorded on the revision before it, not
  // against whatever the task says today. Splitting the timestamp keeps the
  // task's date and time columns in the shape the rest of the app reads.
  if (messageType === "revision" && dueAt) {
    const when = new Date(dueAt);
    if (!Number.isNaN(when.getTime())) {
      await admin
        .from("assigned_tasks")
        .update({
          due_date: dueAt.slice(0, 10),
          due_time: dueAt.slice(11, 16),
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);
    }
  }

  const [withFiles] = await withAttachments(admin, [submission as never]);
  return Response.json({ submission: withFiles, autoStatus, fileError }, { status: 201 });
}

/**
 * PATCH /api/assigned-tasks/[id]/submissions?submissionId=<id>
 *
 * Correcting a saved submission. Admin/CEO/Founder only — a VA cannot edit
 * their own submission after saving, by design; they append to the thread
 * instead. The DB trigger stamps edited_at/edited_by.
 */
export async function PATCH(request: Request, { params }: RouteContext) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department, admin_permissions")
    .eq("id", user.id)
    .single();

  if (!canReviewSubmissions(profile)) {
    return Response.json(
      { error: "Only Admin, CEO, or Founder can edit a submission" },
      { status: 403 }
    );
  }

  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const submissionId = searchParams.get("submissionId");
  if (!submissionId) {
    return Response.json({ error: "submissionId is required" }, { status: 400 });
  }

  const body = await request.json().catch(() => ({}));
  const message = typeof body.message === "string" ? body.message.trim() : undefined;
  const link = typeof body.link === "string" ? body.link.trim() : undefined;
  const filed = typeof body.filed_to_project === "boolean" ? body.filed_to_project : undefined;

  if (message === undefined && link === undefined && filed === undefined) {
    return Response.json({ error: "Nothing to update" }, { status: 400 });
  }

  const admin = adminClient();

  // "File to Assets" on its own — any submission, at any point in its life,
  // approved or not (Toni's call, 2026-11-11). It isn't a correction of what
  // the VA wrote, so it doesn't stamp edited_by. Scoped to this task so a
  // caller can't flag another task's submission.
  if (filed !== undefined && message === undefined && link === undefined) {
    const { data, error } = await admin
      .from("task_submissions")
      .update({ filed_to_project: filed })
      .eq("id", submissionId)
      .eq("assigned_task_id", id)
      .eq("message_type", "submission")
      .select("id, filed_to_project")
      .maybeSingle();
    if (error) return Response.json({ error: error.message }, { status: 400 });
    if (!data) return Response.json({ error: "Submission not found" }, { status: 404 });
    return Response.json({ submission: data });
  }

  const patch: Record<string, unknown> = {};
  if (message !== undefined) {
    patch.submission_comment = message || null;
    patch.content = submissionSummary({ message, link: link ?? null, fileCount: 0 });
  }
  if (link !== undefined) patch.submission_link = link || null;
  // edited_at is stamped by the task_submissions_stamp_edit trigger. edited_by
  // is set here rather than left to the trigger's auth.uid(), which is null for
  // a service-role write — the trigger COALESCEs so this value survives.
  patch.edited_by = user.id;

  const { data, error } = await admin
    .from("task_submissions")
    .update(patch)
    .eq("id", submissionId)
    .eq("assigned_task_id", id)
    .select(SUBMISSION_SELECT)
    .single();

  if (error) return Response.json({ error: error.message }, { status: 400 });
  if (!data) return Response.json({ error: "Submission not found" }, { status: 404 });

  const [withFiles] = await withAttachments(admin, [data as never]);
  return Response.json({ submission: withFiles });
}

/**
 * DELETE /api/assigned-tasks/[id]/submissions?submissionId=<id>
 *
 * Moves a submission to trash. Never a hard delete: the row keeps its files
 * and its place in the thread, and `deleted_at` simply hides it. A submission
 * is the evidence behind a status change, so destroying one would leave the
 * task claiming work that no longer exists anywhere.
 *
 * Pass `restore=1` to bring it back.
 *
 * Admin and above only — the same tier that can review or correct one.
 */
export async function DELETE(request: Request, { params }: RouteContext) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, department, admin_permissions")
    .eq("id", user.id)
    .single();

  if (!canReviewSubmissions(profile)) {
    return Response.json(
      { error: "Only Admin, Manager, CEO, or Founder can trash a submission" },
      { status: 403 }
    );
  }

  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const submissionId = searchParams.get("submissionId");
  const restore = searchParams.get("restore") === "1";
  if (!submissionId) {
    return Response.json({ error: "submissionId is required" }, { status: 400 });
  }

  const admin = adminClient();

  // "Delete" on a revision request sent by mistake (Toni's call, 2026-11-29):
  // trash it and the reversal that undid it, and give back what it cost the
  // VA. The task's status is left alone — whatever happened after stands.
  if (searchParams.get("retract") === "1") {
    const { data: thread, error: threadError } = await admin
      .from("task_submissions")
      .select("id, message_type, created_at, no_fault, deleted_at")
      .eq("assigned_task_id", id)
      .is("deleted_at", null);
    if (threadError) return Response.json({ error: threadError.message }, { status: 400 });

    const revision = (thread ?? []).find((row) => String(row.id) === submissionId);
    if (!revision || revision.message_type !== "revision") {
      return Response.json({ error: "Revision request not found" }, { status: 404 });
    }
    const reversal = reversalOf(thread ?? [], revision);
    const now = new Date().toISOString();
    const { data: trashed, error: trashError } = await admin
      .from("task_submissions")
      .update({ deleted_at: now, deleted_by: user.id })
      .in("id", reversal ? [revision.id, reversal.id] : [revision.id])
      // Only rows still live — a second click can't refund twice.
      .is("deleted_at", null)
      .select("id");
    if (trashError) return Response.json({ error: trashError.message }, { status: 400 });
    const revisionTrashedNow = (trashed ?? []).some((row) => row.id === revision.id);

    if (revisionTrashedNow && !revision.no_fault) {
      const { data: task } = await admin
        .from("assigned_tasks")
        .select("revision_count")
        .eq("id", id)
        .single();
      await admin
        .from("assigned_tasks")
        .update({ revision_count: Math.max(0, (task?.revision_count ?? 0) - 1), updated_at: now })
        .eq("id", id);
      const { data: assignees } = await admin
        .from("assigned_task_assignees")
        .select("id, accuracy_score")
        .eq("assigned_task_id", id);
      for (const row of assignees ?? []) {
        await admin
          .from("assigned_task_assignees")
          .update({ accuracy_score: Math.min(100, ((row.accuracy_score as number) ?? 100) + 10), updated_at: now })
          .eq("id", row.id);
      }
    }

    return Response.json({ retracted: revision.id, reversal: reversal?.id ?? null });
  }

  const { data, error } = await admin
    .from("task_submissions")
    .update(
      restore
        ? { deleted_at: null, deleted_by: null }
        : { deleted_at: new Date().toISOString(), deleted_by: user.id }
    )
    .eq("id", submissionId)
    .eq("assigned_task_id", id)
    .select("id, deleted_at")
    .single();

  if (error) return Response.json({ error: error.message }, { status: 400 });
  if (!data) return Response.json({ error: "Submission not found" }, { status: 404 });

  return Response.json({ submission: data });
}
