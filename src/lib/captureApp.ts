import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Which app captures this person's screen: the MinuteFlow desktop app, or the
 * older browser extension.
 *
 * Desktop is the capture app now (Toni, 2026-12-11), but it only exists for
 * Windows. A Mac or iPhone/iPad user — Flordeliz today — still captures with
 * the extension, so the messages they get must keep talking about the
 * extension (Neil, 2026-12-11: "make an exception for her").
 *
 * Decided from what the person actually uses rather than a list of names:
 * anyone whose desktop app has checked in, or sent a screenshot recently, is a
 * desktop user; everyone else uses the extension. Screenshots count as well as
 * the heartbeat because desktop builds before 0.2.7 never send one (Shem's,
 * on 2026-12-11) and would otherwise read as extension users.
 */
export type CaptureApp = "desktop" | "extension";

/** How far back a desktop screenshot still marks someone as a desktop user. */
export const DESKTOP_LOOKBACK_DAYS = 30;

/** Mac, iPhone or iPad browser — no desktop app exists for these. */
export function isAppleDeviceUA(userAgent: string | null | undefined): boolean {
  return /Macintosh|Mac OS X|iPhone|iPad|iPod/i.test(userAgent ?? "");
}

export function decideCaptureApp(input: {
  hasDesktopHeartbeat: boolean;
  recentDesktopShots: number;
  /** Known only in the browser; an Apple device always means the extension. */
  appleDevice?: boolean;
}): CaptureApp {
  if (input.appleDevice) return "extension";
  return input.hasDesktopHeartbeat || input.recentDesktopShots > 0 ? "desktop" : "extension";
}

/**
 * Looks the answer up. Works with the service-role client (server) or the
 * signed-in person's own client (they can read their own rows). If it can't
 * tell, it says "desktop" — the default everyone was moved to.
 */
export async function captureAppFor(
  supabase: SupabaseClient,
  userId: string,
  opts: { appleDevice?: boolean } = {}
): Promise<CaptureApp> {
  if (opts.appleDevice) return "extension";
  try {
    const since = new Date(Date.now() - DESKTOP_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const [beat, shots] = await Promise.all([
      supabase.from("desktop_heartbeats").select("user_id").eq("user_id", userId).maybeSingle(),
      supabase
        .from("task_screenshots")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .like("filename", "desktop%")
        .gte("created_at", since),
    ]);
    if (beat.error || shots.error) return "desktop";
    return decideCaptureApp({ hasDesktopHeartbeat: Boolean(beat.data), recentDesktopShots: shots.count ?? 0 });
  } catch {
    return "desktop";
  }
}

/** The two capture banners (dashboard + other pages), worded for the person's app. */
export function captureBannerText(app: CaptureApp, reason: "sce" | "sce-login"): string {
  if (app === "extension") {
    return reason === "sce-login"
      ? "⚠️ Screen capture not connected — please log in to your MinuteFlow extension to enable screenshots."
      : "📷 Screenshots paused — your MinuteFlow extension went offline. Log in to it again, or reshare your screen, to keep capturing.";
  }
  return reason === "sce-login"
    ? "⚠️ Screen capture not connected — please open the MinuteFlow desktop app and sign in to enable screenshots."
    : "📷 Screenshots paused — the MinuteFlow desktop app went offline. Open it again, or reshare your screen, to keep capturing.";
}
