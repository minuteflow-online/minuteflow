// Tags put on outgoing Resend emails, read back by the Resend webhook.

/** Carries the broadcast's id on each broadcast email (one is sent per person). */
export const BROADCAST_EMAIL_TAG = "broadcast_id";

/**
 * A tag's value from a Resend webhook payload. Resend has sent tags both as an
 * object ({ name: value }) and as a list of { name, value }, so read either.
 */
export function tagValue(tags: unknown, name: string): string | null {
  if (Array.isArray(tags)) {
    const t = tags.find((x) => x && typeof x === "object" && (x as { name?: unknown }).name === name);
    const v = t ? (t as { value?: unknown }).value : undefined;
    return typeof v === "string" && v ? v : null;
  }
  if (tags && typeof tags === "object") {
    const v = (tags as Record<string, unknown>)[name];
    return typeof v === "string" && v ? v : null;
  }
  return null;
}
