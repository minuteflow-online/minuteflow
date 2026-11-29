// A history of every change to a broadcast: who did it, when, what changed, who it
// was addressed to before and after, and whether it went out again. Toni's call
// (2026-11-29), after a note meant for one person reached every VA and nobody
// could tell who had changed it.
//
// Rows live in broadcast_events, which has no foreign key to broadcasts so a
// deleted broadcast's history stays. Writes are best-effort: a failed log never
// fails the change it describes.

import type { SupabaseClient } from "@supabase/supabase-js";

export type BroadcastAction = "created" | "edited" | "follow_up" | "deleted" | "reminded";
export type RecipientRow = { type: string; value: string };

/** Fields whose before/after values are kept. The body is only flagged as changed. */
const TRACKED_FIELDS = [
  "title",
  "category",
  "status",
  "scheduled_at",
  "link",
  "image_url",
  "tags",
  "magic_word",
  "require_word",
  "pinned",
  "shared_with",
  "sort_order",
] as const;

export interface EventDetails {
  changed?: Record<string, { from: unknown; to: unknown }>;
  body_changed?: boolean;
  recipients?: { from: RecipientRow[]; to: RecipientRow[] };
  /** Who was notified by this action: everyone, only people just added, nobody. */
  sent?: "all" | "new" | "none";
  reminded?: number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const recipientKey = (rows: RecipientRow[]) =>
  rows
    .map((r) => `${r.type}:${r.value}`)
    .sort()
    .join("|");

/** What an edit changed: tracked fields that differ, the body, and the audience. */
export function describeEdit(
  before: Record<string, unknown>,
  fields: Record<string, unknown>,
  recipientsBefore: RecipientRow[] | null,
  recipientsAfter: RecipientRow[] | null
): EventDetails {
  const details: EventDetails = {};
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of TRACKED_FIELDS) {
    if (key in fields && !same(before[key], fields[key])) changed[key] = { from: before[key] ?? null, to: fields[key] ?? null };
  }
  if (Object.keys(changed).length) details.changed = changed;
  if ("body" in fields && !same(before.body, fields.body)) details.body_changed = true;
  if (recipientsBefore && recipientsAfter && recipientKey(recipientsBefore) !== recipientKey(recipientsAfter)) {
    details.recipients = { from: recipientsBefore, to: recipientsAfter };
  }
  return details;
}

export async function logBroadcastEvent(
  admin: SupabaseClient,
  event: {
    broadcast: { id: string; title?: string | null; category?: string | null; created_by?: string | null; shared_with?: string[] | null };
    userId: string | null;
    action: BroadcastAction;
    details?: EventDetails;
  }
): Promise<void> {
  try {
    await admin.from("broadcast_events").insert({
      broadcast_id: event.broadcast.id,
      broadcast_title: event.broadcast.title ?? null,
      broadcast_category: event.broadcast.category ?? null,
      broadcast_author: event.broadcast.created_by ?? null,
      broadcast_shared_with: event.broadcast.shared_with ?? [],
      user_id: event.userId,
      action: event.action,
      details: event.details ?? {},
    });
  } catch {
    /* best-effort */
  }
}

/** Plain words for who a set of recipient rows reaches, e.g. "All VAs" or "Mark, Shem". */
export function recipientsLabel(rows: RecipientRow[], nameOf: (id: string) => string): string {
  if (rows.length === 0) return "Nobody";
  const parts = rows.map((r) => {
    if (r.type === "all") return "Everyone";
    if (r.type === "role") return r.value === "va" ? "All VAs" : `All ${r.value}s`;
    if (r.type === "employment_type") return r.value.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
    if (r.type === "individual") return nameOf(r.value);
    return r.value;
  });
  return Array.from(new Set(parts)).join(", ");
}
