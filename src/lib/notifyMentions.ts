import { createClient as createAdminClient } from "@supabase/supabase-js";
import { notifyVaPrivately } from "./vaNotify";
import { esc } from "./telegram";
import { clientOnlyVaIds } from "./clientAdminAccess";

function serviceClient() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}

function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// @everyone or @all — either word broadcasts to the whole active team rather
// than one named person. Checked as a whole word so "@allison" or an
// "@everyone-else" typo never fires it by accident.
const EVERYONE_RE = /@(everyone|all)\b/i;

/**
 * Parse @mentions of active team members out of `text` and notify each one,
 * both in-app (a row in `messages`, which drives the top-nav bell) and via a
 * private Telegram DM (when they have a linked chat). @everyone/@all notifies
 * every active team member instead of one named person — same delivery, just
 * a wider match. The sender is never notified about their own mention (named
 * or broadcast). Failures are swallowed so a post/reply never fails just
 * because a notification could not be delivered.
 *
 * `restrictToIds`, when given, narrows both who @everyone/@all reaches and
 * who a named mention can resolve to — e.g. a DM's conversation members, so
 * "@everyone" inside a private chat pings that chat, not the whole company.
 * Omit it for a team-wide surface like General, where every active member is
 * a valid target.
 *
 * Returns the ids of everyone actually notified, so a caller that also sends
 * its own "new message" notification can skip it for anyone who already got
 * a more specific "mentioned you" one.
 */
export async function notifyMentions(opts: {
  text: string;
  senderId: string;
  senderName: string;
  context: string;
  restrictToIds?: string[];
}): Promise<Set<string>> {
  const { text, senderId, senderName, context, restrictToIds } = opts;
  if (!text?.trim()) return new Set();

  const supabase = serviceClient();
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, full_name, username, telegram_chat_id, role")
    .eq("is_active", true);
  let members = (profiles ?? []) as Array<{ id: string; full_name: string | null; username: string | null; telegram_chat_id: number | string | null; role: string | null }>;
  if (restrictToIds) {
    const allow = new Set(restrictToIds);
    members = members.filter((p) => allow.has(p.id));
  } else {
    // An agency-wide surface: the agency's team, never a client (employer)
    // account — they're only reachable from their own team's boards, which
    // pass restrictToIds.
    members = members.filter((p) => p.role !== "client");
    // ...nor a client-only VA, who works for a client team, not the agency.
    const clientOnly = new Set(await clientOnlyVaIds(supabase));
    if (clientOnly.size > 0) members = members.filter((p) => !clientOnly.has(p.id));
  }
  if (members.length === 0) return new Set();

  const mentioned = new Map<string, (typeof members)[number]>();
  if (EVERYONE_RE.test(text)) {
    for (const p of members) {
      if (p.id !== senderId) mentioned.set(p.id, p);
    }
  }

  const byName = new Map<string, (typeof members)[number]>();
  const names: string[] = [];
  for (const p of members) {
    if (p.full_name) { byName.set(p.full_name.toLowerCase(), p); names.push(p.full_name); }
    if (p.username) { byName.set(p.username.toLowerCase(), p); names.push(p.username); }
  }
  if (names.length > 0) {
    const pattern = names.slice().sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
    const re = new RegExp(`@(${pattern})`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const prof = byName.get(m[1].toLowerCase());
      if (prof && prof.id !== senderId) mentioned.set(prof.id, prof);
    }
  }
  if (mentioned.size === 0) return new Set();

  const snippet = text.length > 160 ? `${text.slice(0, 160)}…` : text;

  for (const prof of mentioned.values()) {
    try {
      await supabase.from("messages").insert({
        target_user_id: prof.id,
        sender_id: senderId,
        content: `${senderName} mentioned you in ${context}: ${snippet}`,
        read: false,
      });
    } catch { /* ignore */ }
    try {
      await notifyVaPrivately({
        chatId: prof.telegram_chat_id,
        vaName: prof.full_name || prof.username || "there",
        topic: "mention",
        userId: prof.id,
        message: `💬 <b>${esc(senderName)}</b> mentioned you in <b>${esc(context)}</b>:\n\n${esc(snippet)}`,
      });
    } catch { /* ignore */ }
  }

  return new Set(mentioned.keys());
}
