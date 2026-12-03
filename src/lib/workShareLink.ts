// External, read-only link to the Objectives & Operations list
// (/shared/work/<token>). The token is an HMAC of a fixed scope string keyed
// on the server-only service role key, so it needs no table and can't be
// guessed or forged from the client. Every link stops working the moment
// SCOPE's version is bumped — that's the revoke switch if a link ever leaks.
import { createHmac, timingSafeEqual } from "crypto";

const SCOPE = "objectives-operations-share:v1";

export function workShareToken(): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  return createHmac("sha256", key).update(SCOPE).digest("base64url").slice(0, 32);
}

export function isValidWorkShareToken(token: string | null | undefined): boolean {
  if (!token) return false;
  const expected = Buffer.from(workShareToken());
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
