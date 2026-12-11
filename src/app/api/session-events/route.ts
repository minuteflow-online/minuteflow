// Receives Supabase database webhooks for the `sessions` table and turns row
// changes into Telegram alerts (clocked in, clocked out, break started/ended).
//
// Why a webhook rather than calling this from the UI: `sessions` is written
// from ~20 places across the dashboard, TopNav, the admin panel and the
// idle-timeout cron. Alerting from the database means every one of those paths
// is covered, including any added later, and no client code has to remember to
// fire an event.
//
// Set up in Supabase → Database → Webhooks: table `sessions`, events INSERT and
// UPDATE, HTTP POST to https://minuteflow.click/api/session-events, with header
// x-session-events-secret matching SESSION_EVENTS_SECRET.

import { createClient } from "@supabase/supabase-js";
import { sendTelegram, sendTelegramTo, telegramEnabled, esc } from "@/lib/telegram";
import { clockInGreeting, clockOutGreeting, timeOfDayGreeting } from "@/lib/clockInGreeting";
import { ORG_TIMEZONE } from "@/lib/taskSchedule";
import { shiftSummaryLine } from "@/lib/shiftSummary";
import { buildAgenda, buildRecap } from "@/lib/shiftAgenda";

export const dynamic = "force-dynamic";

type SessionRow = {
  user_id?: string;
  clocked_in?: boolean;
  clock_in_time?: string | null;
  clock_out_time?: string | null;
  session_date?: string | null;
  active_task?: { isBreak?: boolean; category?: string } | null;
  auto_closed_reason?: string | null;
};

/** How each automatic close reads in the alert. A close nobody chose should
 *  never look like someone finishing their day. */
const CLOSE_REASONS: Record<string, string> = {
  idle: "no activity",
  screen_unchanged: "unchanged screen activity",
  no_screenshots: "no screenshots received",
  admin: "by admin",
};

type WebhookPayload = {
  type?: "INSERT" | "UPDATE" | "DELETE";
  table?: string;
  record?: SessionRow | null;
  old_record?: SessionRow | null;
};

const EVENTS = {
  clock_in: "🟢",
  clock_out: "⚪",
  break_start: "☕",
  break_end: "🔵",
  personal_start: "🟣",
  personal_end: "🔵",
} as const;

/** Reads as a sentence with a time after it: "clocked in at 8:02 AM ET." */
const VERBS: Record<keyof typeof EVENTS, string> = {
  clock_in: "clocked in",
  clock_out: "clocked out",
  break_start: "started a break",
  break_end: "came back from break",
  personal_start: "started personal time",
  personal_end: "came back from personal time",
};

/**
 * True while this task is a break.
 *
 * Two things have to be checked because there are two ways to start one. The
 * banner's Break button sets active_task.isBreak; picking Break from the task
 * list creates an ordinary task whose category is "Break" and sets no flag.
 *
 * Flordeliz takes the second route, so her 90-minute break on 2026-08-25 was
 * recorded in time_logs and reported nowhere — the webhook saw no transition,
 * and the portal, which reads the same flag, never showed her as away.
 */
function isBreakTask(task: SessionRow["active_task"]): boolean {
  return Boolean(task?.isBreak) || task?.category === "Break";
}

/** Personal time is a category only; there is no banner button for it. */
function isPersonalTask(task: SessionRow["active_task"]): boolean {
  return task?.category === "Personal";
}

/** Which alert this row change represents, or null when nothing alertable moved.
 *  Only transitions fire — an UPDATE that leaves everything unchanged (a task
 *  switch, a mood write) is silent, which is what keeps this from being noise. */
function classify(record: SessionRow | null, old: SessionRow | null): keyof typeof EVENTS | null {
  const wasIn = Boolean(old?.clocked_in);
  const isIn = Boolean(record?.clocked_in);
  if (!wasIn && isIn) return "clock_in";
  if (wasIn && !isIn) return "clock_out";

  // Away-transitions only count while clocked in, so clearing active_task as
  // part of clocking out does not also report a break ending.
  if (!isIn) return null;

  const wasBreak = isBreakTask(old?.active_task);
  const isBreak = isBreakTask(record?.active_task);
  if (!wasBreak && isBreak) return "break_start";
  if (wasBreak && !isBreak) return "break_end";

  const wasPersonal = isPersonalTask(old?.active_task);
  const isPersonal = isPersonalTask(record?.active_task);
  if (!wasPersonal && isPersonal) return "personal_start";
  if (wasPersonal && !isPersonal) return "personal_end";

  return null;
}

export async function POST(request: Request) {
  const secret = process.env.SESSION_EVENTS_SECRET;
  // Refuse to run unauthenticated: this endpoint is public, and without a
  // configured secret anyone could forge clock-in alerts.
  if (!secret) return Response.json({ error: "SESSION_EVENTS_SECRET not configured" }, { status: 503 });
  if (request.headers.get("x-session-events-secret") !== secret) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payload = (await request.json().catch(() => ({}))) as WebhookPayload;
  if (payload.table !== "sessions") return Response.json({ ok: true, skipped: "not sessions" });

  const event = classify(payload.record ?? null, payload.old_record ?? null);
  if (!event) return Response.json({ ok: true, skipped: "no transition" });
  if (!telegramEnabled("ops")) return Response.json({ ok: true, skipped: "telegram off" });

  const userId = payload.record?.user_id;
  let who = "Someone";
  let chatId: number | null = null;
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  if (userId) {
    const { data: prof } = await admin
      .from("profiles")
      .select("full_name, username, telegram_chat_id")
      .eq("id", userId)
      .single();
    who = prof?.full_name || prof?.username || "Someone";
    chatId = (prof?.telegram_chat_id as number | null) ?? null;

    // A new session starts clean. Belt and braces alongside the freshness
    // check above: clearing it here means the flag does not survive to be
    // misread at all, rather than being caught after the fact.
    //
    // This write fires the webhook again, which is harmless — the second pass
    // sees no clocked_in transition and classifies as nothing.
    if (event === "clock_in" && payload.record?.auto_closed_reason) {
      await admin.from("sessions").update({ auto_closed_reason: null }).eq("user_id", userId);
    }
  }

  const now = new Date();
  const time = now.toLocaleTimeString("en-US", {
    timeZone: ORG_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });

  // A word at each end of the day, sent before the log line so the log can say
  // whether it actually arrived.
  //
  // The hour comes from the org's timezone, not the server's — a greeting that
  // says "good evening" to someone at breakfast is worse than none.
  // Nobody is thanked for a session they did not end. "Today's effort went
  // somewhere real, rest well" landing straight after "you have been clocked
  // out" reads as mockery, however well meant.
  //
  // Only trusted when the close is recent. The flag sits on the session row
  // until something overwrites it, so a forced close in the morning was still
  // sitting there when Arianne finished her shift at noon — and her own
  // clock-out was reported as automatic. A reason older than a couple of
  // minutes describes some earlier close, not this one.
  const closedBy = payload.record?.auto_closed_reason ?? null;
  const closedAt = payload.record?.clock_out_time
    ? new Date(payload.record.clock_out_time).getTime()
    : null;
  const reasonIsFresh = closedAt !== null && Date.now() - closedAt < 2 * 60 * 1000;
  // Forced covers both: neither is the VA choosing to end their own day, so
  // neither gets the thank-you greeting. Which of the two it was — a person
  // clicking the button, or the idle/screenshot checks acting on their own —
  // is a different fact, and conflating them ("automatically (by admin)") is
  // a contradiction: an admin's click is not automatic.
  const wasForced = event === "clock_out" && Boolean(closedBy) && reasonIsFresh;
  const isAdminForced = wasForced && closedBy === "admin";
  const isSystemForced = wasForced && !isAdminForced;

  let greeting: "sent" | "failed" | "unlinked" | null = null;
  let greetingText = "";
  if ((event === "clock_in" || event === "clock_out") && !wasForced) {
    if (!chatId) {
      greeting = "unlinked";
    } else {
      const hour = Number(
        now.toLocaleString("en-US", { timeZone: ORG_TIMEZONE, hour: "numeric", hour12: false })
      );
      const firstName = who.split(" ")[0];

      // Kept as a variable so the log below can quote the exact words that were
      // sent. The lines are picked at random, so "a greeting went out" would
      // leave Toni unable to tell what any given person actually received.
      greetingText = event === "clock_in" ? clockInGreeting() : clockOutGreeting();
      const heading =
        event === "clock_in"
          ? `☀️ <b>${timeOfDayGreeting(hour)}, ${esc(firstName)}</b>`
          : `🌙 <b>Thanks, ${esc(firstName)}</b>`;

      const result = await sendTelegramTo(
        chatId,
        [heading, "", esc(greetingText)].join("\n"),
        "va"
      );
      greeting = result.ok ? "sent" : "failed";
    }
  }

  // Private, not the team chat. When someone starts and stops work is between
  // them and Toni — posting it where the whole team reads turns a log into a
  // scoreboard of who arrived when.
  //
  // Delivery is reported on this line rather than as a second message. Toni
  // asked to know when something reaches a VA privately, and one clock-in
  // producing two notifications would double the traffic for no extra fact.
  // A forced close says so in the same breath as the time, rather than
  // reading exactly like someone finishing their day by choice — and says
  // which kind: an admin's deliberate click, or the system acting on idle or
  // screenshot checks it ran on its own.
  const how = isAdminForced
    ? " by admin"
    : isSystemForced
      ? ` — automatically by the system (${CLOSE_REASONS[closedBy as string] ?? closedBy})`
      : "";
  const lines = [
    `${wasForced ? "⚠️" : EVENTS[event]} <b>${esc(who)}</b> ${VERBS[event]}${how} at ${time} ET.`,
  ];
  // The exact words, not just that something went out. The lines are random,
  // so "greeting sent" would leave no way to know what a given person read.
  if (greeting === "sent") lines.push(`Message sent: ${esc(greetingText)}`);
  if (greeting === "failed") lines.push("⚠️ Message FAILED to send.");
  if (greeting === "unlinked") lines.push("⚠️ No Telegram link — no message sent.");

  // What they are walking into. The same list their dashboard shows, so the
  // alert and their screen agree on what "on queue" means.
  if (event === "clock_in" && userId) {
    const agenda = await buildAgenda(admin, userId);
    if (agenda) lines.push("", agenda);
  }

  // The day's totals, on the clock-out line only. Answering "how long did she
  // actually work?" used to mean opening the admin panel every time. Private
  // to this chat — hours are between Toni and the person, not team reading.
  if (event === "clock_out" && userId && payload.record?.session_date) {
    const summary = await shiftSummaryLine(admin, userId, payload.record.session_date, {
      clockOutTime: payload.record.clock_out_time,
    });
    if (summary) lines.push(summary);

    // Then what those hours went on, and what was handed in. The totals say
    // how long the day was; this says whether anything reached Toni, which is
    // the question the totals cannot answer.
    const recap = await buildRecap(admin, userId, payload.record.session_date);
    if (recap) lines.push("", recap);
  }

  await sendTelegram("ops", lines.join("\n"));

  return Response.json({ ok: true, event, greeting });
}
