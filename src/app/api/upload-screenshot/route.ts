import { createClient } from "@supabase/supabase-js";
import { google } from "googleapis";
import { Readable } from "stream";
import { NextRequest } from "next/server";
import { buildGoogleAuthClient, refreshGoogleToken } from "@/lib/google-token";
import { verifyExtensionToken } from "@/lib/extensionAuth";
import { isOnBreak, isOnPersonal } from "@/lib/breakState";
import { screenshotRefusal } from "@/lib/screenshotGuard";
import { vaBoardScope } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID!;

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\-. ]/g, "_").replace(/\s+/g, "_");
}

// Screenshot filenames previously used raw UTC (new Date().toISOString()), which required
// manual timezone conversion to read. Format in Eastern time instead so the filename itself
// is directly readable — this only changes the display string, never the DB created_at
// timestamp that all real sorting/logic actually uses.
function formatEasternTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${map.year}-${map.month}-${map.day}_${map.hour}-${map.minute}-${map.second}-${ms}_ET`;
}

/**
 * True when an insert failed because a column doesn't exist on the table.
 * PostgREST reports an unknown column as PGRST204; Postgres itself uses 42703.
 */
function isMissingColumnError(err: { code?: string; message?: string }): boolean {
  if (err.code === "PGRST204" || err.code === "42703") return true;
  const msg = (err.message || "").toLowerCase();
  return msg.includes("captured_at") || msg.includes("image_hash");
}

/** Returns true if the error looks like an auth/token problem. */
function isAuthError(err: unknown): boolean {
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("401") ||
      msg.includes("invalid_grant") ||
      msg.includes("token") ||
      msg.includes("unauthorized") ||
      msg.includes("authError") ||
      msg.includes("invalid credentials")
    );
  }
  return false;
}

/**
 * Upload a buffer to Google Drive.
 * @param auth  Pre-authenticated OAuth2 client
 * @param filename  Drive filename
 * @param buffer  File content
 * @returns Drive file ID
 */
async function uploadToDrive(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth: any,
  filename: string,
  buffer: Buffer
): Promise<string> {
  const drive = google.drive({ version: "v3", auth });

  const driveResponse = await drive.files.create({
    requestBody: {
      name: filename,
      parents: [GOOGLE_DRIVE_FOLDER_ID],
      mimeType: "image/png",
    },
    media: {
      mimeType: "image/png",
      body: Readable.from(buffer),
    },
    fields: "id,name,webViewLink",
  });

  const fileId = driveResponse.data.id;
  if (!fileId) {
    throw new Error("Google Drive upload returned no file ID");
  }
  return fileId;
}

/**
 * Grant anyone/reader permission on a freshly uploaded Drive file so the app
 * can display the screenshot immediately. Mirrors the hourly
 * fix_screenshot_permissions.py band-aid, applied here at upload time so images
 * are visible without waiting for the cron. Non-fatal: a failure here must not
 * fail the upload (the cron will still pick it up), so errors are logged only.
 */
async function makeDriveFilePublic(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth: any,
  fileId: string
): Promise<void> {
  try {
    const drive = google.drive({ version: "v3", auth });
    await drive.permissions.create({
      fileId,
      requestBody: { type: "anyone", role: "reader" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[upload-screenshot] Could not set anyone/reader permission on ${fileId} (non-fatal, cron will retry):`,
      message
    );
  }
}

/**
 * True while the person is on a break or on personal time.
 *
 * Breaks live on sessions.active_task as isBreak; Personal is a task
 * category. Both mean the same here — time the person is not working, so no
 * screenshot should land for it — see @/lib/breakState for the one shared
 * definition of each.
 *
 * Returns false when the session cannot be read. An unreadable session does not
 * prove someone is on a break, and silently dropping real captures would lose
 * someone a day of tracked work.
 */
async function isOffDuty(userId: string): Promise<boolean> {
  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data } = await supabase
      .from("sessions")
      .select("active_task")
      .eq("user_id", userId)
      .single();
    const task = data?.active_task as { isBreak?: boolean; category?: string } | null;
    if (!task) return false;
    return isOnBreak(task) || isOnPersonal(task);
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  try {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return Response.json({ error: "Invalid form data" }, { status: 400 });
    }
    const blob = formData.get("file") as Blob | null;
    const bodyUserId = formData.get("userId") as string | null;
    const logId = formData.get("logId") as string | null;
    const screenshotType = formData.get("screenshotType") as string | null;
    const captureRequestId = formData.get("captureRequestId") as string | null;
    // When the client actually took the shot, and a perceptual hash of it. Both
    // are optional: older extension builds don't send them, and the in-page
    // capture path doesn't fingerprint.
    const capturedAtRaw = formData.get("capturedAt") as string | null;
    const fingerprint = formData.get("fingerprint") as string | null;
    const sourceRaw = formData.get("source") as string | null;

    if (!blob || !bodyUserId || !logId || !screenshotType) {
      return Response.json(
        { error: "Missing required fields: file, userId, logId, screenshotType" },
        { status: 400 }
      );
    }

    // Prefer the identity behind the extension's own logged-in session over
    // the bare userId field, which anyone who found this URL could set to
    // whatever they wanted. Falls back to the body's userId when there's no
    // token yet (extension not updated) — see verifyExtensionToken's own
    // comment for when that fallback should go away.
    const verifiedUserId = await verifyExtensionToken(request);
    if (!verifiedUserId) {
      console.warn(`[upload-screenshot] no verified session token — trusting the request body's userId (${bodyUserId}) for now.`);
    } else if (verifiedUserId !== bodyUserId) {
      console.warn(`[upload-screenshot] body userId (${bodyUserId}) didn't match the verified session (${verifiedUserId}) — using the verified one.`);
    }
    const userId = verifiedUserId ?? bodyUserId;

    // Which app captured this, folded into the Drive filename below so a
    // screenshot can be traced back to its source without a new column.
    // Only the desktop app and the web dashboard send this explicitly (added
    // 2026-10-06, after a VA testing both at once couldn't tell which app had
    // taken which shot); the extension predates the field and never sends it,
    // but it's the only caller that presents a verified bearer token on this
    // route, so that's used to label its uploads without needing an
    // extension release to do it.
    const source = sourceRaw || (verifiedUserId ? "extension" : "unknown");

    // Nothing captured during a break or personal time is kept. The extension
    // stops capturing on its own from 1.2.2, but older builds keep going and
    // most of the fleet updates on Chrome's schedule rather than ours — so the
    // refusal lives here too, where it protects everyone immediately.
    //
    // A break is time away from work. Discarding rather than storing means it
    // never reaches Drive and never appears in anyone's timeline.
    if (await isOffDuty(userId)) {
      return Response.json({ ok: true, skipped: "on break" });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // Look up VA name and task name for the Drive filename
    let vaName = "Unknown";
    let taskName = "screenshot";

    const { data: logEntry } = await supabase
      .from("time_logs")
      .select("full_name, username, task_name, category, user_id, start_time, end_time, organization_id")
      .eq("id", Number(logId))
      .maybeSingle();

    if (logEntry) {
      vaName = logEntry.full_name || logEntry.username || "Unknown";
      taskName = logEntry.task_name || "screenshot";
    } else {
      const { data: profile } = await supabase
        .from("profiles")
        .select("full_name, username")
        .eq("id", userId)
        .single();
      if (profile) {
        vaName = profile.full_name || profile.username || "Unknown";
      }
    }

    // Clock In / Clock Out are zero-duration boundary markers (see the
    // dashboard's clockIn()/performClockOut()), never a real task to work on —
    // a capture arriving for one means a caller mistook "no active task yet"
    // for an active task. Same shape as the on-break skip above: silently
    // dropped before the expensive Drive upload, nothing stored.
    if (logEntry?.category === "Clock In" || logEntry?.category === "Clock Out") {
      return Response.json({ ok: true, skipped: "clock in/out marker" });
    }

    // The moment the shot was taken. Uploads can sit in the extension's local
    // queue for hours before they arrive, so falling back to the server clock
    // makes a drained backlog look like a burst of captures that never happened.
    const capturedAt = capturedAtRaw && !isNaN(Date.parse(capturedAtRaw))
      ? new Date(capturedAtRaw)
      : new Date();

    // Never attach a screenshot to the wrong task — and so the wrong client
    // (client switcher, Toni 2026-12-10). The task must be this VA's own, must
    // have been running when the shot was taken, and while it's still running
    // must be in the place they're "Working for". Anything else is dropped
    // before it reaches Drive, the same quiet skip as a break (a 200, so the
    // extension's queue doesn't retry it forever), and logged here.
    const refusal = screenshotRefusal({
      log: logEntry
        ? {
            user_id: (logEntry.user_id as string | null) ?? null,
            start_time: (logEntry.start_time as string | null) ?? null,
            end_time: (logEntry.end_time as string | null) ?? null,
            organization_id: (logEntry.organization_id as string | null) ?? null,
          }
        : null,
      userId,
      capturedAt,
      now: new Date(),
      board: logEntry && !logEntry.end_time ? await vaBoardScope(supabase, userId) : null,
    });
    if (refusal) {
      console.warn(
        `[upload-screenshot] refused: ${refusal} — user ${userId}, log ${logId}, captured ${capturedAt.toISOString()}, source ${source}`
      );
      return Response.json({ ok: true, skipped: refusal });
    }

    // Build Drive filename (Eastern time, directly readable — see formatEasternTimestamp).
    // `source` is prefixed, never appended, so the timestamp stays anchored at
    // the very end — screenshotCaptureTime()/captureTimeFromFilename() both
    // match on a `_ET.png`/`Z.png` suffix, and a prefix can't break that.
    const timestamp = formatEasternTimestamp(capturedAt);
    const driveFilename = `${sanitizeFilename(source)}_${sanitizeFilename(vaName)}_${sanitizeFilename(taskName)}_${timestamp}.png`;

    // Convert Blob to Buffer once
    const arrayBuffer = await blob.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // ── Drive upload with self-healing retry ─────────────────
    let driveFileId: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let driveAuth: any;

    try {
      driveAuth = await buildGoogleAuthClient();
      driveFileId = await uploadToDrive(driveAuth, driveFilename, buffer);
    } catch (firstErr) {
      if (isAuthError(firstErr)) {
        // Token was invalid — force a fresh refresh and retry once
        console.warn("[upload-screenshot] Auth error on first attempt, refreshing token and retrying:", firstErr);
        try {
          await refreshGoogleToken();
          driveAuth = await buildGoogleAuthClient();
          driveFileId = await uploadToDrive(driveAuth, driveFilename, buffer);
          console.log("[upload-screenshot] Self-heal retry succeeded.");
        } catch (retryErr) {
          const message = retryErr instanceof Error ? retryErr.message : String(retryErr);
          console.error("[upload-screenshot] Retry after token refresh also failed:", message);
          return Response.json(
            { error: "Drive upload failed after token refresh", details: message },
            { status: 502 }
          );
        }
      } else {
        throw firstErr; // Non-auth error — bubble up
      }
    }

    // Make the file viewable immediately (anyone/reader) so the app can render
    // it without waiting for the hourly fix_screenshot_permissions.py cron.
    await makeDriveFilePublic(driveAuth, driveFileId);

    // Insert task_screenshots record — Drive only, no storage_path
    const baseRow = {
      user_id: userId,
      log_id: Number(logId),
      filename: driveFilename,
      drive_file_id: driveFileId,
      screenshot_type: screenshotType,
      ...(captureRequestId ? { capture_request_id: Number(captureRequestId) } : {}),
    };

    let { data: ssData, error: insertError } = await supabase
      .from("task_screenshots")
      .insert({
        ...baseRow,
        captured_at: capturedAt.toISOString(),
        ...(fingerprint ? { image_hash: fingerprint } : {}),
      })
      .select()
      .single();

    // captured_at and image_hash are newer than this route. If they aren't on the
    // table yet, save the screenshot without them rather than losing it — an
    // upload that can't be retried is worth more than the two extra fields. The
    // full insert starts working on its own once the columns are added.
    if (insertError && isMissingColumnError(insertError)) {
      console.warn(
        "[upload-screenshot] captured_at/image_hash not present on task_screenshots; inserting without them."
      );
      ({ data: ssData, error: insertError } = await supabase
        .from("task_screenshots")
        .insert(baseRow)
        .select()
        .single());
    }

    if (insertError) {
      return Response.json(
        { error: "DB insert failed", details: insertError.message },
        { status: 500 }
      );
    }

    return Response.json({ screenshot: ssData });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: "Upload failed", details: message }, { status: 500 });
  }
}
