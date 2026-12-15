/**
 * The kinds of post a client can send their VAs. Same list, names and badge
 * colours as the agency's own broadcasts (VaBroadcastsPortalTab); the kind
 * decides which tab of the VA's Portal it shows in.
 */
export const ORG_BROADCAST_CATEGORIES = [
  "announcement",
  "memo",
  "coaching_notes",
  "training",
  "job_posting",
  "onboarding",
] as const;

export type OrgBroadcastCategory = (typeof ORG_BROADCAST_CATEGORIES)[number];

export const ORG_BROADCAST_STYLES: Record<OrgBroadcastCategory, { label: string; badge: string }> = {
  announcement: { label: "Announcement", badge: "bg-terracotta-soft text-terracotta" },
  memo: { label: "Memo", badge: "bg-sage-soft text-sage" },
  coaching_notes: { label: "Communication & Coaching", badge: "bg-amber-100 text-amber-700" },
  training: { label: "Training", badge: "bg-slate-blue-soft text-slate-blue" },
  job_posting: { label: "Job Posting", badge: "bg-terracotta-soft text-terracotta" },
  onboarding: { label: "Onboarding", badge: "bg-sage-soft text-sage" },
};

/** The VA Portal tab each kind shows in (?tab= on /portal). */
const PORTAL_TAB: Record<OrgBroadcastCategory, string> = {
  announcement: "memos",
  memo: "memos",
  coaching_notes: "coaching_notes",
  training: "trainings",
  job_posting: "jobs",
  onboarding: "onboarding",
};

export function isOrgBroadcastCategory(v: unknown): v is OrgBroadcastCategory {
  return typeof v === "string" && (ORG_BROADCAST_CATEGORIES as readonly string[]).includes(v);
}

export function orgBroadcastPortalPath(category: OrgBroadcastCategory): string {
  return `/portal?tab=${PORTAL_TAB[category]}`;
}

export type OrgBroadcastFields = { title: string; body: string; link: string | null; category: OrgBroadcastCategory };

/** Checks what the form sent. Returns the cleaned fields, or a message to show. */
export function parseOrgBroadcast(input: {
  title?: unknown;
  body?: unknown;
  link?: unknown;
  category?: unknown;
} | null): OrgBroadcastFields | { error: string } {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const body = typeof input?.body === "string" ? input.body.trim() : "";
  const link = typeof input?.link === "string" && input.link.trim() ? input.link.trim() : null;
  const category = input?.category === undefined ? "announcement" : input.category;
  if (!title || !body) return { error: "A title and a message are required." };
  if (title.length > 200 || body.length > 10000) return { error: "That's too long." };
  if (link && !/^https?:\/\//i.test(link)) return { error: "The link must start with http:// or https://" };
  if (!isOrgBroadcastCategory(category)) return { error: "Pick a type." };
  return { title, body, link, category };
}
