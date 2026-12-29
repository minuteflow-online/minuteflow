"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import RichTextEditor from "@/components/RichTextEditor";
import BroadcastCopyLinkButton from "@/components/BroadcastCopyLinkButton";
import { broadcastDisplayHtml, handleDetailsButtonClick } from "@/lib/broadcastDisplay";
import { compareBroadcastOrder, isPrivateCategory } from "@/lib/broadcasts";
import BroadcastHistory from "@/components/BroadcastHistory";
import BroadcastComments, { fetchBroadcastComments, type BroadcastComment } from "@/components/BroadcastComments";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { useToast } from "@/contexts/ToastProvider";
import BroadcastFilters, {
  applyBroadcastFilters,
  EMPTY_BROADCAST_FILTERS,
  type BroadcastFilterState,
} from "@/components/BroadcastFilters";
import {
  hasMagicWordToken,
  magicWordToken,
  parseMagicWords,
  removeMagicWordAndRenumber,
  removeMagicWordToken,
  serializeMagicWords,
} from "@/lib/magicWords";
import {
  ensureRichHtml,
  isRichEmpty,
  isRichHtml,
  plainToHtml,
  renderBroadcastHtml,
  richTextToPlain,
  RICH_TEXT_CLASSES,
} from "@/lib/richText";

// ─── Types ────────────────────────────────────────────────────────────────────

interface BroadcastRecipient {
  id?: string;
  recipient_type?: string;
  recipient_value?: string;
  // legacy shape used by some callers
  type?: string;
  value?: string;
}

interface Broadcast {
  id: string;
  title: string;
  body: string;
  category: "memo" | "training" | "announcement" | "coaching_notes" | "job_posting" | "onboarding";
  magic_word: string | null;
  require_word: boolean;
  status: "draft" | "published" | "archived" | "scheduled";
  scheduled_at: string | null;
  created_at: string;
  updated_at: string;
  read_count: number;
  acknowledged?: { user_id: string; name: string; read_at: string | null }[];
  pending?: { user_id: string; name: string }[];
  recipients: BroadcastRecipient[];
  link: string | null;
  image_url: string | null;
  sort_order: number;
  tags: string[];
  /** Who published it, shown on the admin card. */
  published_by_name?: string | null;
  created_by?: string | null;
  /** Always listed first, for VAs and in this list. */
  pinned?: boolean;
  /** A private note's extra admin readers (ids, and their names for the card). */
  shared_with?: string[] | null;
  shared_with_names?: string[];
  /** Set on a follow-up: the broadcast it updates. */
  parent_id?: string | null;
}

interface TeamMember {
  id: string;
  full_name: string | null;
  employment_type: string | null;
  role: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

// Onboarding is deliberately excluded — it now has its own dedicated admin
// tab (VaBroadcastsAdminTab with fixedCategory="onboarding") instead of
// being one more option in the generic Broadcasts category picker.
const CATEGORY_OPTIONS: { label: string; value: Broadcast["category"] }[] = [
  { label: "Memo", value: "memo" },
  { label: "Training", value: "training" },
  { label: "Announcement", value: "announcement" },
  { label: "Communication & Coaching", value: "coaching_notes" },
  { label: "Job Posting", value: "job_posting" },
];

// Offered alongside whatever's already in use (knownTags, computed from
// existing broadcasts) — same suggestions-plus-ad-hoc pattern as bug
// reports' REPORT_TAG_SUGGESTIONS.
const TAG_SUGGESTIONS = ["minuteflow", "covap operations", "from the ceo", "tech"];

const EMPLOYMENT_TYPE_OPTIONS: { label: string; value: string }[] = [
  { label: "Full Time", value: "full_time" },
  { label: "Part Time", value: "part_time" },
  { label: "Hourly", value: "hourly" },
  { label: "Per Task", value: "per_task" },
];

type RecipientMode = "all" | "role_va" | "employment_type" | "individual";
type PublishMode = "immediate" | "scheduled" | "draft";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function fmtDateTime(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function recipientLabel(recipients: BroadcastRecipient[]): string {
  if (!recipients || recipients.length === 0) return "Everyone";
  const first = recipients[0];
  const type = first.recipient_type ?? first.type;
  const value = first.recipient_value ?? first.value;

  if (type === "all") return "Everyone";
  if (type === "role" && value === "va") return "All VAs";
  if (type === "employment_type") {
    const labels = recipients
      .map((r) => {
        const v = r.recipient_value ?? r.value ?? "";
        return EMPLOYMENT_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? v;
      })
      .join(", ");
    return `Emp. Type: ${labels}`;
  }
  if (type === "individual") {
    return `${recipients.length} individual${recipients.length !== 1 ? "s" : ""}`;
  }
  return `${type}: ${value}`;
}

function parseRecipientsForEdit(recipients: BroadcastRecipient[]): {
  mode: RecipientMode;
  empTypes: string[];
  individuals: string[];
} {
  if (!recipients || recipients.length === 0) {
    return { mode: "all", empTypes: [], individuals: [] };
  }
  const first = recipients[0];
  const type = first.recipient_type ?? first.type;
  const value = first.recipient_value ?? first.value;

  if (type === "all") return { mode: "all", empTypes: [], individuals: [] };
  if (type === "role" && value === "va") return { mode: "role_va", empTypes: [], individuals: [] };
  if (type === "employment_type") {
    const empTypes = recipients.map((r) => (r.recipient_value ?? r.value) as string);
    return { mode: "employment_type", empTypes, individuals: [] };
  }
  if (type === "individual") {
    const individuals = recipients.map((r) => (r.recipient_value ?? r.value) as string);
    return { mode: "individual", empTypes: [], individuals };
  }
  return { mode: "all", empTypes: [], individuals: [] };
}

function isLongBody(body: string): boolean {
  return richTextToPlain(body).length > 200 || /<img\b/i.test(body);
}

// The field stores one URL and nothing else — this is the only way to tell an
// uploaded image apart from an uploaded PDF/Word doc at display time.
function isImageUrl(url: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(url);
}

function fileNameFromUrl(url: string): string {
  try {
    return decodeURIComponent(url.split("/").pop() || url);
  } catch {
    return url;
  }
}

// Accepted by both the OS file picker and the drag-drop zone below.
const ATTACHMENT_ACCEPT =
  "image/*,application/pdf,.pdf,.doc,.docx,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// ─── Badges ───────────────────────────────────────────────────────────────────

function CategoryBadge({ category }: { category: Broadcast["category"] }) {
  const styles: Record<Broadcast["category"], string> = {
    memo: "bg-sage-soft text-sage",
    training: "bg-slate-blue-soft text-slate-blue",
    announcement: "bg-terracotta-soft text-terracotta",
    coaching_notes: "bg-amber-100 text-amber-700",
    job_posting: "bg-terracotta-soft text-terracotta",
    onboarding: "bg-sage-soft text-sage",
  };
  const labels: Record<Broadcast["category"], string> = {
    memo: "Memo",
    training: "Training",
    announcement: "Announcement",
    coaching_notes: "Communication & Coaching",
    job_posting: "Job Posting",
    onboarding: "Onboarding",
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${styles[category]}`}>
      {labels[category]}
    </span>
  );
}

function StatusBadge({ status, scheduledAt }: { status: Broadcast["status"]; scheduledAt: string | null }) {
  const map: Record<Broadcast["status"], { cls: string; label: string }> = {
    published: { cls: "bg-sage-soft text-sage", label: "Published" },
    draft: { cls: "bg-amber-50 text-amber-700", label: "Draft" },
    archived: { cls: "bg-stone/10 text-stone", label: "Archived" },
    scheduled: { cls: "bg-slate-blue-soft text-slate-blue", label: scheduledAt ? `Scheduled ${fmtDateTime(scheduledAt)}` : "Scheduled" },
  };
  const { cls, label } = map[status] ?? map.draft;
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>
      {label}
    </span>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

interface VaBroadcastsAdminTabProps {
  /** Locks this instance to one category — its own list only shows that
   *  category, the Category field is hidden from the form, and new
   *  broadcasts are created with it automatically. Used for the dedicated
   *  Onboarding admin tab; omit for the generic Broadcasts tab, which
   *  excludes that category from its own list instead (see CATEGORY_OPTIONS). */
  fixedCategory?: Broadcast["category"];
}

const NO_COMMENTS: BroadcastComment[] = [];

export default function VaBroadcastsAdminTab({ fixedCategory }: VaBroadcastsAdminTabProps = {}) {
  const { showToast } = useToast();
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Broadcast | null>(null);
  const [deleting, setDeleting] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showAcks, setShowAcks] = useState<Record<string, boolean>>({});
  const [reminding, setReminding] = useState<Record<string, boolean>>({});
  const [remindMsg, setRemindMsg] = useState<Record<string, string>>({});
  // Follow-up composer, per original broadcast
  const [followUpOpen, setFollowUpOpen] = useState<Record<string, boolean>>({});
  const [followUpBody, setFollowUpBody] = useState<Record<string, string>>({});
  const [postingFollowUp, setPostingFollowUp] = useState<Record<string, boolean>>({});
  const [followUpMsg, setFollowUpMsg] = useState<Record<string, string>>({});
  // Comment threads under each published broadcast, loaded in one go after the list
  const [comments, setComments] = useState<Record<string, BroadcastComment[]> | null>(null);

  // ── Form state ──────────────────────────────────────────────────────────────
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [category, setCategory] = useState<Broadcast["category"]>(fixedCategory ?? "memo");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");

  // Recipients
  const [recipientMode, setRecipientMode] = useState<RecipientMode>("all");
  // Communication & Coaching only ever goes to people picked by name, never a group
  const effectiveMode: RecipientMode = isPrivateCategory(category) ? "individual" : recipientMode;
  const [selectedEmpTypes, setSelectedEmpTypes] = useState<string[]>([]);
  const [selectedIndividuals, setSelectedIndividuals] = useState<string[]>([]);

  // Magic words — one box per word; saved comma-separated in magic_word.
  const [addMagicWord, setAddMagicWord] = useState(false);
  const [magicWords, setMagicWords] = useState<string[]>([""]);
  const magicWord = serializeMagicWords(magicWords) ?? "";
  // "Place here" puts a word's marker where the cursor is in the message editor.
  const insertAtCursorRef = useRef<((text: string) => boolean) | null>(null);
  const [placeHint, setPlaceHint] = useState<string | null>(null);
  const placeMagicWord = (i: number) => {
    const ok = insertAtCursorRef.current?.(magicWordToken(i)) ?? false;
    setPlaceHint(ok ? null : "Click in the message where the word should go, then press Place here.");
  };

  // Link, image, sort order
  const [link, setLink] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);
  const [imageDragActive, setImageDragActive] = useState(false);
  const imageDragCounter = useRef(0);
  const [sortOrder, setSortOrder] = useState(0);
  const [pinned, setPinned] = useState(false);
  // A coaching note is private: admins it's shared with (ids)
  const [sharedWith, setSharedWith] = useState<string[]>([]);
  // Who's looking — a private note's sharing and editing belong to its author
  const [viewerId, setViewerId] = useState<string | null>(null);
  // List filters: Type / Account / Author, each multi-select
  const [filters, setFilters] = useState<BroadcastFilterState>(EMPTY_BROADCAST_FILTERS);
  const [pinning, setPinning] = useState<Record<string, boolean>>({});

  // Publish
  const [publishMode, setPublishMode] = useState<PublishMode>("immediate");
  const [scheduledAt, setScheduledAt] = useState("");
  // Editing a memo that's already published: whether to send it out again
  const [resendMode, setResendMode] = useState<"none" | "new" | "all">("none");

  // ── Data fetching ────────────────────────────────────────────────────────────

  const fetchBroadcasts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/broadcasts");
      const d = await res.json();
      const list: Broadcast[] = d.broadcasts || d || [];
      setBroadcasts(list);
      if (d.viewer_id) setViewerId(d.viewer_id);
      fetchBroadcastComments(list.filter((b) => !b.parent_id && b.status === "published").map((b) => b.id)).then(
        setComments
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchTeamMembers = useCallback(async () => {
    try {
      const res = await fetch("/api/team-members?all=true");
      if (res.ok) {
        const d = await res.json();
        setTeamMembers(d.members || []);
      }
    } catch {
      // silently ignore — individual picker just won't populate
    }
  }, []);

  useEffect(() => {
    fetchBroadcasts();
    fetchTeamMembers();
  }, [fetchBroadcasts, fetchTeamMembers]);

  // Scoped to fixedCategory when this tab is locked to one (Onboarding);
  // otherwise the generic Broadcasts tab excludes onboarding broadcasts,
  // since those now live only in their own dedicated tab.
  const visibleBroadcasts = useMemo(
    () => broadcasts.filter((b) => (fixedCategory ? b.category === fixedCategory : b.category !== "onboarding")),
    [broadcasts, fixedCategory]
  );

  // ── Form helpers ─────────────────────────────────────────────────────────────

  const resetForm = () => {
    setTitle("");
    setBody("");
    setCategory(fixedCategory ?? "memo");
    setTags([]);
    setTagDraft("");
    setRecipientMode("all");
    setSelectedEmpTypes([]);
    setSelectedIndividuals([]);
    setAddMagicWord(false);
    setMagicWords([""]);
    setLink("");
    setImageUrl("");
    setSortOrder(0);
    setPinned(false);
    setSharedWith([]);
    setPublishMode("immediate");
    setScheduledAt("");
    setResendMode("none");
    setEditing(null);
  };

  const openEdit = (b: Broadcast) => {
    setEditing(b);
    setTitle(b.title);
    setBody(isRichHtml(b.body) ? b.body : plainToHtml(b.body));
    setCategory(b.category);
    setTags(b.tags ?? []);
    setTagDraft("");

    const { mode, empTypes, individuals } = parseRecipientsForEdit(b.recipients);
    setRecipientMode(mode);
    setSelectedEmpTypes(empTypes);
    setSelectedIndividuals(individuals);

    setAddMagicWord(!!b.magic_word);
    const savedWords = parseMagicWords(b.magic_word);
    setMagicWords(savedWords.length ? savedWords : [""]);

    setLink(b.link || "");
    setImageUrl(b.image_url || "");
    setSortOrder(b.sort_order ?? 0);
    setPinned(!!b.pinned);
    setSharedWith(b.shared_with ?? []);

    if (b.status === "scheduled") {
      setPublishMode("scheduled");
      setScheduledAt(b.scheduled_at ? b.scheduled_at.slice(0, 16) : ""); // format for datetime-local
    } else if (b.status === "draft") {
      setPublishMode("draft");
      setScheduledAt("");
    } else {
      setPublishMode("immediate");
      setScheduledAt("");
    }

    setResendMode("none");
    setShowForm(true);
  };

  // Build recipients array from current form state
  // Returns null if validation fails (caller should show an error)
  const buildRecipients = (): { type: string; value: string }[] | null => {
    if (effectiveMode === "all") return [{ type: "all", value: "all" }];
    if (effectiveMode === "role_va") return [{ type: "role", value: "va" }];
    if (effectiveMode === "employment_type") {
      if (selectedEmpTypes.length === 0) return null; // must pick at least one
      return selectedEmpTypes.map((t) => ({ type: "employment_type", value: t }));
    }
    if (effectiveMode === "individual") {
      if (selectedIndividuals.length === 0) return null; // must pick at least one
      return selectedIndividuals.map((id) => ({ type: "individual", value: id }));
    }
    return [{ type: "all", value: "all" }];
  };

  // ── Save ─────────────────────────────────────────────────────────────────────

  const handleSave = useCallback(
    async (forceDraft?: boolean) => {
      if (!title.trim() || isRichEmpty(body)) return;
      setSaving(true);
      setSaveMsg(null);

      const resolvedMode = forceDraft ? "draft" : publishMode;
      let status: string;
      let scheduled_at: string | null = null;

      if (resolvedMode === "immediate") {
        status = "published";
      } else if (resolvedMode === "scheduled") {
        status = "scheduled";
        scheduled_at = scheduledAt ? new Date(scheduledAt).toISOString() : null;
      } else {
        status = "draft";
      }

      const builtRecipients = buildRecipients();
      if (!builtRecipients) {
        setSaveMsg({
          type: "err",
          text: effectiveMode === "individual"
            ? "Please select at least one individual."
            : "Please select at least one employment type.",
        });
        setSaving(false);
        return;
      }

      const payload = {
        title: title.trim(),
        body: ensureRichHtml(body.trim()),
        category,
        recipients: builtRecipients,
        magic_word: addMagicWord && magicWord ? magicWord : null,
        require_word: addMagicWord && !!magicWord,
        status,
        scheduled_at,
        link: link.trim() || null,
        image_url: imageUrl.trim() || null,
        sort_order: sortOrder,
        tags,
        pinned,
        ...(isPrivateCategory(category) ? { shared_with: sharedWith } : {}),
        // Only matters when editing one that's already published
        ...(editing?.status === "published" ? { resend: resendMode } : {}),
      };

      const res = editing
        ? await fetch(`/api/broadcasts?id=${editing.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          })
        : await fetch("/api/broadcasts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });

      setSaving(false);
      if (res.ok) {
        const successText =
          resolvedMode === "draft"
            ? "Saved as draft"
            : resolvedMode === "scheduled"
            ? "Broadcast scheduled!"
            : editing
            ? editing.status === "published" && resendMode === "none"
              ? "Broadcast updated — not sent again"
              : "Broadcast updated and sent!"
            : "Broadcast published!";
        setSaveMsg({ type: "ok", text: successText });
        setTimeout(() => setSaveMsg(null), 4000);
        resetForm();
        setShowForm(false);
        fetchBroadcasts();
      } else {
        const e = await res.json();
        setSaveMsg({ type: "err", text: e.error || "Failed to save" });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [title, body, category, tags, recipientMode, effectiveMode, selectedEmpTypes, selectedIndividuals, addMagicWord, magicWord, publishMode, scheduledAt, editing, fetchBroadcasts, link, imageUrl, sortOrder, resendMode, pinned, sharedWith]
  );

  const handleDelete = useCallback(
    async (id: string) => {
      if (!confirm("Delete this broadcast? This cannot be undone.")) return;
      setDeleting((d) => ({ ...d, [id]: true }));
      const res = await fetch(`/api/broadcasts?id=${id}`, { method: "DELETE" });
      if (res.ok) showToast("success", "Broadcast deleted");
      else showToast("error", "Couldn't delete that broadcast. Please try again.");
      await fetchBroadcasts();
      setDeleting((d) => ({ ...d, [id]: false }));
    },
    [fetchBroadcasts, showToast]
  );

  const handleRemind = useCallback(async (id: string, count: number) => {
    if (!confirm(`Send a reminder to the ${count} ${count === 1 ? "person" : "people"} who haven't acknowledged yet?`)) return;
    setReminding((r) => ({ ...r, [id]: true }));
    setRemindMsg((m) => ({ ...m, [id]: "" }));
    try {
      const res = await fetch("/api/broadcasts/remind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ broadcast_id: id }),
      });
      const d = await res.json().catch(() => ({}));
      setRemindMsg((m) => ({
        ...m,
        [id]: res.ok ? `Reminder sent to ${d.reminded ?? 0}` : d.error || "Couldn't send the reminder",
      }));
    } catch {
      setRemindMsg((m) => ({ ...m, [id]: "Couldn't send the reminder" }));
    } finally {
      setReminding((r) => ({ ...r, [id]: false }));
    }
  }, []);

  // Posts a short update on a published broadcast. It goes to the same people on every
  // channel and they acknowledge it on its own, without re-reading the original.
  const handlePostFollowUp = useCallback(
    async (parentId: string) => {
      const html = followUpBody[parentId] ?? "";
      if (isRichEmpty(html)) {
        setFollowUpMsg((m) => ({ ...m, [parentId]: "Write the update first" }));
        return;
      }
      setPostingFollowUp((p) => ({ ...p, [parentId]: true }));
      setFollowUpMsg((m) => ({ ...m, [parentId]: "" }));
      try {
        const res = await fetch("/api/broadcasts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ parent_id: parentId, body: ensureRichHtml(html) }),
        });
        if (res.ok) {
          setFollowUpOpen((o) => ({ ...o, [parentId]: false }));
          setFollowUpBody((b) => ({ ...b, [parentId]: "" }));
          showToast("success", "Update posted");
          await fetchBroadcasts();
        } else {
          const d = await res.json().catch(() => ({}));
          setFollowUpMsg((m) => ({ ...m, [parentId]: d.error || "Couldn't post the follow-up" }));
        }
      } catch {
        setFollowUpMsg((m) => ({ ...m, [parentId]: "Couldn't post the follow-up" }));
      } finally {
        setPostingFollowUp((p) => ({ ...p, [parentId]: false }));
      }
    },
    [followUpBody, fetchBroadcasts, showToast]
  );

  // Who has and hasn't acknowledged a broadcast or follow-up, with the reminder button
  const renderAcks = (b: Broadcast) => (
    <div className="mb-3 grid gap-3 sm:grid-cols-2 rounded-lg border border-sand bg-cream p-3">
      <div className="space-y-1.5">
        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">
          Acknowledged ({b.acknowledged?.length ?? 0})
        </p>
        {(b.acknowledged ?? []).length === 0 ? (
          <p className="text-[11px] text-stone">No one yet</p>
        ) : (
          (b.acknowledged ?? []).map((a) => (
            <div key={a.user_id} className="flex items-center justify-between gap-2 text-[12px]">
              <span className="text-espresso">{a.name}</span>
              {a.read_at && <span className="text-[11px] text-stone">{fmtDateTime(a.read_at)}</span>}
            </div>
          ))
        )}
      </div>
      <div className="space-y-1.5">
        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">
          Not yet ({b.pending?.length ?? 0})
        </p>
        {(b.pending ?? []).length === 0 ? (
          <p className="text-[11px] text-stone">Everyone has acknowledged</p>
        ) : (
          (b.pending ?? []).map((p) => (
            <div key={p.user_id} className="text-[12px] text-terracotta">{p.name}</div>
          ))
        )}
        {b.status === "published" && (b.pending ?? []).length > 0 && (
          <div className="flex items-center gap-2 pt-1">
            <button
              onClick={() => handleRemind(b.id, b.pending?.length ?? 0)}
              disabled={!!reminding[b.id]}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50 cursor-pointer"
            >
              {reminding[b.id] ? "Sending…" : "Send reminder"}
            </button>
            {remindMsg[b.id] && <span className="text-[11px] text-stone">{remindMsg[b.id]}</span>}
          </div>
        )}
      </div>
    </div>
  );

  // The badge that opens the acknowledged / not-yet panel
  const ackBadge = (b: Broadcast) => (
    <button
      onClick={() => setShowAcks((s) => ({ ...s, [b.id]: !s[b.id] }))}
      className="inline-flex items-center gap-1 rounded-full bg-sage-soft px-2 py-0.5 text-[11px] font-medium text-sage cursor-pointer hover:bg-sage/20 transition-colors"
    >
      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <polyline points="20 6 9 17 4 12" />
      </svg>
      {b.read_count ?? 0} acknowledged
      {b.pending && b.pending.length > 0 && ` · ${b.pending.length} pending`}
    </button>
  );

  // Follow-ups are listed under the broadcast they update, oldest first, not as cards of their own
  const followUpsByParent = new Map<string, Broadcast[]>();
  broadcasts
    .filter((b) => b.parent_id)
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .forEach((f) => {
      followUpsByParent.set(f.parent_id!, [...(followUpsByParent.get(f.parent_id!) ?? []), f]);
    });
  const allOriginals = visibleBroadcasts.filter((b) => !b.parent_id).sort(compareBroadcastOrder);
  const originals = applyBroadcastFilters(allOriginals, filters);

  // A private note is changed only by whoever wrote it; the admins it's shared with just read it.
  const canChange = (b: Broadcast) => !isPrivateCategory(b.category) || !viewerId || b.created_by === viewerId;

  // Admins the note can be shared with: everyone with admin access except the author.
  const shareableAdmins = teamMembers
    .filter((m) => hasBroadAdminAccess(m) && m.id !== (editing?.created_by ?? viewerId))
    .sort((a, b) => (a.full_name ?? "").localeCompare(b.full_name ?? ""));

  const togglePin = async (b: Broadcast) => {
    setPinning((p) => ({ ...p, [b.id]: true }));
    try {
      // resend "none": pinning is not news, nobody gets it again
      const res = await fetch(`/api/broadcasts?id=${b.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: !b.pinned, resend: "none" }),
      });
      if (res.ok) {
        setBroadcasts((prev) => prev.map((x) => (x.id === b.id ? { ...x, pinned: !b.pinned } : x)));
        showToast("success", b.pinned ? "Broadcast unpinned" : "Broadcast pinned");
      } else {
        showToast("error", "Couldn't change the pin. Please try again.");
      }
    } finally {
      setPinning((p) => ({ ...p, [b.id]: false }));
    }
  };

  // ── Toggle helpers ───────────────────────────────────────────────────────────

  const toggleEmpType = (val: string) => {
    setSelectedEmpTypes((prev) =>
      prev.includes(val) ? prev.filter((t) => t !== val) : [...prev, val]
    );
  };

  const toggleIndividual = (id: string) => {
    setSelectedIndividuals((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  };

  // Uploads to the broadcasts bucket; used by the cover image and by images inside the message
  const uploadBroadcastImage = useCallback(async (file: File): Promise<string | null> => {
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/broadcasts/upload-image", { method: "POST", body: form });
      if (res.ok) {
        const d = await res.json();
        return d.url || null;
      }
      const e = await res.json();
      setSaveMsg({ type: "err", text: e.error || "Image upload failed" });
    } catch {
      setSaveMsg({ type: "err", text: "Image upload failed" });
    }
    return null;
  }, []);

  // Image upload handler
  const handleImageUpload = useCallback(async (file: File) => {
    setUploadingImage(true);
    try {
      const url = await uploadBroadcastImage(file);
      if (url) setImageUrl(url);
    } finally {
      setUploadingImage(false);
    }
  }, [uploadBroadcastImage]);

  // Counted rather than a plain boolean so dragging over a child element
  // (the leave-then-enter the browser fires on the parent) doesn't flicker
  // the highlight off mid-drag — same approach as AttachmentPicker.
  const onImageDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    imageDragCounter.current += 1;
    setImageDragActive(true);
  }, []);
  const onImageDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    imageDragCounter.current -= 1;
    if (imageDragCounter.current <= 0) {
      imageDragCounter.current = 0;
      setImageDragActive(false);
    }
  }, []);
  const onImageDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);
  const onImageDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      imageDragCounter.current = 0;
      setImageDragActive(false);
      const f = e.dataTransfer.files?.[0];
      if (f) handleImageUpload(f);
    },
    [handleImageUpload]
  );

  // Every active team member, admins included, for individual selection
  const pickableMembers = teamMembers;

  // Suggestions plus whatever tags are already in use elsewhere — same
  // "standard options + ad-hoc" pattern as bug reports' knownTags.
  const tagOptions = Array.from(
    new Set([...TAG_SUGGESTIONS, ...broadcasts.flatMap((b) => b.tags ?? [])])
  ).sort((a, b) => a.localeCompare(b));

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className="max-w-4xl space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div />
        <button
          onClick={() => {
            resetForm();
            setShowForm(!showForm);
          }}
          className="inline-flex items-center gap-2 rounded-lg bg-terracotta px-4 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840]"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          New Broadcast
        </button>
      </div>

      {/* ── Form ─────────────────────────────────────────────────────────────── */}
      {showForm && (
        <div className="rounded-xl border border-sand bg-white p-5 shadow-sm">
          <h3 className="text-sm font-bold text-espresso mb-4">
            {editing ? "Edit Broadcast" : "New Broadcast"}
          </h3>

          <div className="space-y-4">
            {/* Title */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Title *
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Broadcast title"
                className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
              />
            </div>

            {/* Body */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Message *
              </label>
              <RichTextEditor
                value={body}
                onChange={setBody}
                placeholder="Write your broadcast..."
                onUploadImage={uploadBroadcastImage}
                insertAtCursorRef={insertAtCursorRef}
              />
            </div>

            {/* Category — hidden when this tab is locked to one category */}
            {!fixedCategory && (
              <div>
                <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as Broadcast["category"])}
                  className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta cursor-pointer"
                >
                  {CATEGORY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Tags — lets the portal filter memos by topic (Toni's call, 2026-11-04) */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Tags
              </label>
              {tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 rounded-full bg-slate-blue-soft px-2 py-[2px] text-[10px] font-semibold capitalize text-slate-blue"
                    >
                      {tag}
                      <button
                        type="button"
                        onClick={() => setTags((t) => t.filter((x) => x !== tag))}
                        className="cursor-pointer text-slate-blue/70 hover:text-slate-blue"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {tagOptions.filter((t) => !tags.includes(t)).length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {tagOptions
                    .filter((t) => !tags.includes(t))
                    .map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => setTags((t) => [...t, tag])}
                        className="cursor-pointer rounded-full bg-stone/10 px-2 py-[2px] text-[10px] font-semibold capitalize text-stone hover:bg-stone/20"
                      >
                        + {tag}
                      </button>
                    ))}
                </div>
              )}
              <input
                type="text"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  const next = tagDraft.trim().toLowerCase();
                  setTagDraft("");
                  if (next && !tags.includes(next)) setTags((t) => [...t, next]);
                }}
                placeholder="New tag — press Enter"
                className="w-full py-1.5 px-3 border border-sand rounded-lg text-[12px] text-ink bg-white outline-none focus:border-terracotta"
              />
            </div>

            {/* Recipients */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-2 tracking-wide">
                Send To
              </label>
              <div className="space-y-2">
                {isPrivateCategory(category) ? (
                  <p className="text-[11px] text-stone">
                    Communication &amp; Coaching only goes to the people you pick below — never to a group.
                  </p>
                ) : (
                  <>
                  {/* Everyone */}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="recipientMode"
                      checked={effectiveMode === "all"}
                      onChange={() => setRecipientMode("all")}
                      className="accent-terracotta"
                    />
                    <span className="text-[13px] text-walnut">Everyone</span>
                  </label>

                  {/* All VAs — no longer offered (Toni's call, 2026-11-29); shown only so an
                      older broadcast that already uses it can still be edited */}
                  {effectiveMode === "role_va" && (
                    <>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="recipientMode"
                        checked={effectiveMode === "role_va"}
                        onChange={() => setRecipientMode("role_va")}
                        className="accent-terracotta"
                      />
                      <span className="text-[13px] text-walnut">All VAs</span>
                    </label>
                    </>
                  )}

                  {/* By Employment Type */}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="recipientMode"
                      checked={effectiveMode === "employment_type"}
                      onChange={() => setRecipientMode("employment_type")}
                      className="accent-terracotta"
                    />
                    <span className="text-[13px] text-walnut">By Employment Type</span>
                  </label>

                  {effectiveMode === "employment_type" && (
                    <div className="ml-6 flex flex-wrap gap-3 pt-1">
                      {EMPLOYMENT_TYPE_OPTIONS.map((opt) => (
                        <label key={opt.value} className="flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={selectedEmpTypes.includes(opt.value)}
                            onChange={() => toggleEmpType(opt.value)}
                            className="accent-terracotta"
                          />
                          <span className="text-[13px] text-walnut">{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  )}

                  </>
                )}

                {/* Specific Individuals */}
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="recipientMode"
                    checked={effectiveMode === "individual"}
                    onChange={() => setRecipientMode("individual")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Specific Individuals</span>
                </label>

                {effectiveMode === "individual" && (
                  <div className="ml-6 space-y-1.5 pt-1">
                    {pickableMembers.length === 0 ? (
                      <p className="text-[12px] text-stone">Loading team members...</p>
                    ) : (
                      pickableMembers.map((m) => (
                        <label key={m.id} className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={selectedIndividuals.includes(m.id)}
                            onChange={() => toggleIndividual(m.id)}
                            className="accent-terracotta"
                          />
                          <span className="text-[13px] text-walnut">{m.full_name || "Unnamed"}</span>
                          {m.employment_type && (
                            <span className="text-[11px] text-stone capitalize">
                              ({m.employment_type.replace(/_/g, " ")})
                            </span>
                          )}
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Magic Word */}
            <div className="rounded-lg border border-sand bg-parchment p-4 space-y-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={addMagicWord}
                  onChange={(e) => setAddMagicWord(e.target.checked)}
                  className="accent-terracotta"
                />
                <span className="text-[13px] font-semibold text-walnut">Add magic word</span>
              </label>
              {addMagicWord && (
                <div className="space-y-2 pl-5">
                  {magicWords.map((w, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={w}
                        // A comma would split one word into two, so it isn't allowed inside a word.
                        onChange={(e) => {
                          const next = [...magicWords];
                          next[i] = e.target.value.replace(/,/g, "");
                          setMagicWords(next);
                        }}
                        placeholder={magicWords.length > 1 ? `Magic word ${i + 1}...` : "Enter magic word..."}
                        className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                      />
                      {hasMagicWordToken(body, i) ? (
                        <span className="shrink-0 flex items-center gap-2">
                          <span className="text-[10px] font-semibold px-2 py-[2px] rounded-full bg-sage-soft text-sage border border-sage/20">
                            Placed
                          </span>
                          <button
                            type="button"
                            title="Take this word's marker out of the message (it will be placed automatically)"
                            onClick={() => setBody(removeMagicWordToken(body, i))}
                            className="text-[11px] text-stone hover:underline cursor-pointer"
                          >
                            Unplace
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          title={`Put {{magic word ${i + 1}}} where the cursor is in the message`}
                          onClick={() => placeMagicWord(i)}
                          className="shrink-0 px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors cursor-pointer"
                        >
                          Place here
                        </button>
                      )}
                      {magicWords.length > 1 && (
                        <button
                          type="button"
                          title="Remove this word"
                          onClick={() => {
                            setMagicWords(magicWords.filter((_, j) => j !== i));
                            setBody(removeMagicWordAndRenumber(body, i));
                          }}
                          className="shrink-0 text-[11px] text-terracotta hover:underline cursor-pointer"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => setMagicWords([...magicWords, ""])}
                    className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors cursor-pointer"
                  >
                    + Add another word
                  </button>
                  {placeHint && <p className="text-[11px] text-terracotta">{placeHint}</p>}
                  <p className="text-[11px] text-stone">
                    {magicWords.length > 1
                      ? "VAs must enter all of the words to acknowledge it."
                      : "VAs must enter this word to acknowledge the broadcast."}{" "}
                    To choose where a word goes, click that spot in the message and press Place here. Words you don&apos;t place are put in a regular paragraph automatically.
                  </p>
                </div>
              )}
            </div>

            {/* Link */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Link (optional)
              </label>
              <input
                type="url"
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="https://..."
                className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
              />
            </div>

            {/* Image or file attachment */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Image or File (optional)
              </label>
              {imageUrl ? (
                isImageUrl(imageUrl) ? (
                  <div className="relative w-full rounded-lg overflow-hidden border border-sand mb-2">
                    <img src={imageUrl} alt="Broadcast image" className="w-full max-h-48 object-cover" />
                    <button
                      type="button"
                      onClick={() => setImageUrl("")}
                      className="absolute top-2 right-2 rounded-full bg-white/80 p-1 text-espresso hover:bg-white shadow cursor-pointer"
                      title="Remove image"
                    >
                      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-sand bg-cream mb-2 px-3 py-2">
                    <a
                      href={imageUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-[12px] font-semibold text-espresso hover:underline"
                    >
                      📎 {fileNameFromUrl(imageUrl)}
                    </a>
                    <button
                      type="button"
                      onClick={() => setImageUrl("")}
                      className="shrink-0 text-[11px] font-semibold text-terracotta hover:underline cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                )
              ) : (
                <label
                  onDragEnter={onImageDragEnter}
                  onDragLeave={onImageDragLeave}
                  onDragOver={onImageDragOver}
                  onDrop={onImageDrop}
                  className={`flex items-center gap-2 cursor-pointer w-fit rounded-lg border px-4 py-2 text-[13px] text-walnut transition-all ${
                    imageDragActive ? "border-terracotta bg-terracotta-soft/20" : "border-dashed border-sand hover:border-walnut"
                  }`}
                >
                  {uploadingImage ? (
                    <>
                      <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
                      Uploading...
                    </>
                  ) : (
                    <>
                      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                        <circle cx="8.5" cy="8.5" r="1.5" />
                        <polyline points="21 15 16 10 5 21" />
                      </svg>
                      Upload image or file, or drag it here
                    </>
                  )}
                  <input
                    type="file"
                    accept={ATTACHMENT_ACCEPT}
                    className="hidden"
                    disabled={uploadingImage}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleImageUpload(f);
                      e.target.value = "";
                    }}
                  />
                </label>
              )}
              <p className="mt-1 text-[11px] text-stone">Images, PDFs, and Word documents are supported.</p>
            </div>

            {/* Sort Order */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                Sort Order
              </label>
              <input
                type="number"
                value={sortOrder}
                onChange={(e) => setSortOrder(Number(e.target.value))}
                min={0}
                className="w-24 py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
              />
              <p className="mt-1 text-[11px] text-stone">Lower number = shows first. 0 = default order.</p>
            </div>

            {/* Pin */}
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="accent-terracotta"
              />
              <span className="text-[13px] text-walnut">Pin to the top</span>
            </label>

            {/* Private note: who else (with admin access) can see it */}
            {isPrivateCategory(category) && (
              <div>
                <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                  Share With
                </label>
                <p className="mb-2 text-[11px] text-stone">
                  Communication & Coaching notes are private. In admin, only you and the people you add here can see this note.
                  The person it&apos;s for still sees it in their portal.
                </p>
                {sharedWith.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {sharedWith.map((id) => (
                      <span
                        key={id}
                        className="inline-flex items-center gap-1 rounded-full bg-slate-blue-soft px-2 py-0.5 text-[11px] font-semibold text-slate-blue"
                      >
                        {teamMembers.find((m) => m.id === id)?.full_name ?? "Unknown"}
                        <button
                          type="button"
                          onClick={() => setSharedWith((prev) => prev.filter((x) => x !== id))}
                          className="cursor-pointer hover:text-espresso"
                          aria-label="Stop sharing"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <select
                  value=""
                  onChange={(e) => {
                    const id = e.target.value;
                    if (id) setSharedWith((prev) => (prev.includes(id) ? prev : [...prev, id]));
                  }}
                  className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
                >
                  <option value="">Add someone with admin access…</option>
                  {shareableAdmins
                    .filter((m) => !sharedWith.includes(m.id))
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.full_name ?? "Unknown"}
                      </option>
                    ))}
                </select>
              </div>
            )}

            {/* Publish options */}
            <div>
              <label className="block text-[11px] font-semibold text-walnut mb-2 tracking-wide">
                When to Publish
              </label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="publishMode"
                    checked={publishMode === "immediate"}
                    onChange={() => setPublishMode("immediate")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Publish immediately</span>
                </label>

                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="publishMode"
                    checked={publishMode === "scheduled"}
                    onChange={() => setPublishMode("scheduled")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Schedule for later</span>
                </label>

                {publishMode === "scheduled" && (
                  <div className="ml-6 pt-1">
                    <input
                      type="datetime-local"
                      value={scheduledAt}
                      onChange={(e) => setScheduledAt(e.target.value)}
                      className="py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta cursor-pointer"
                    />
                  </div>
                )}

                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="publishMode"
                    checked={publishMode === "draft"}
                    onChange={() => setPublishMode("draft")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Save as draft</span>
                </label>
              </div>
            </div>
          </div>

          {/* Send again? — only when editing a memo that's already published */}
          {editing?.status === "published" && publishMode === "immediate" && (
            <div className="mt-5">
              <label className="block text-[11px] font-semibold text-walnut mb-2 tracking-wide">
                Send Again?
              </label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="resendMode"
                    checked={resendMode === "none"}
                    onChange={() => setResendMode("none")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Don&apos;t send again — just save the changes</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="resendMode"
                    checked={resendMode === "new"}
                    onChange={() => setResendMode("new")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Send only to people I just added</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="resendMode"
                    checked={resendMode === "all"}
                    onChange={() => setResendMode("all")}
                    className="accent-terracotta"
                  />
                  <span className="text-[13px] text-walnut">Send to everyone again</span>
                </label>
              </div>
              <p className="mt-1 text-[11px] text-stone">
                Acknowledgements already given stay as they are.
              </p>
            </div>
          )}

          {/* Action buttons */}
          <div className="flex items-center gap-3 mt-5 flex-wrap">
            <button
              onClick={() => handleSave(false)}
              disabled={
                saving ||
                !title.trim() ||
                isRichEmpty(body) ||
                (effectiveMode === "individual" && selectedIndividuals.length === 0) ||
                (effectiveMode === "employment_type" && selectedEmpTypes.length === 0)
              }
              className="rounded-lg bg-terracotta px-5 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving
                ? "Saving..."
                : publishMode === "draft"
                ? "Save Draft"
                : publishMode === "scheduled"
                ? "Schedule Broadcast"
                : editing
                ? "Save Changes"
                : "Publish Broadcast"}
            </button>

            <button
              onClick={() => {
                resetForm();
                setShowForm(false);
              }}
              className="text-xs text-stone hover:text-espresso cursor-pointer"
            >
              Cancel
            </button>

            {saveMsg && (
              <p
                className={`text-xs font-medium ${
                  saveMsg.type === "ok" ? "text-sage" : "text-red-500"
                }`}
              >
                {saveMsg.text}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ── Loading ───────────────────────────────────────────────────────────── */}
      {loading && (
        <div className="flex items-center gap-2 py-8 text-sm text-stone">
          <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
          Loading...
        </div>
      )}

      {/* ── Filters ───────────────────────────────────────────────────────────── */}
      {!loading && <BroadcastFilters items={allOriginals} value={filters} onChange={setFilters} />}

      {!loading && allOriginals.length > 0 && originals.length === 0 && (
        <p className="text-sm text-stone py-8 text-center">Nothing matches these filters.</p>
      )}

      {/* ── Empty state ───────────────────────────────────────────────────────── */}
      {!loading && allOriginals.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <p className="text-sm font-medium text-espresso">No broadcasts yet</p>
          <p className="mt-1 text-xs text-stone">
            Click &quot;New Broadcast&quot; to send your first broadcast.
          </p>
        </div>
      )}

      {/* ── Broadcast list ────────────────────────────────────────────────────── */}
      {!loading && originals.length > 0 && (
        <div className="space-y-4">
          {originals.map((b) => (
            <div
              key={b.id}
              className="rounded-xl border border-sand bg-white p-5 shadow-sm"
            >
              <div className="flex items-start justify-between gap-3 mb-2">
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-semibold text-espresso">{b.title}</h3>
                  <div className="flex flex-wrap items-center gap-2 mt-1.5">
                    {b.pinned && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-0.5 text-[11px] font-semibold text-amber">
                        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M12 17v5" />
                          <path d="M9 10.76V6h6v4.76l2 2.24v2H7v-2z" />
                          <path d="M8 6h8" />
                        </svg>
                        Pinned
                      </span>
                    )}
                    <span className="text-[11px] text-stone">{fmtDate(b.created_at)}</span>
                    {b.published_by_name && (
                      <span className="text-[11px] text-stone">
                        by <span className="font-semibold text-walnut">{b.published_by_name}</span>
                      </span>
                    )}
                    <CategoryBadge category={b.category} />
                    <StatusBadge status={b.status} scheduledAt={b.scheduled_at} />
                    {(b.tags ?? []).map((tag) => (
                      <span
                        key={tag}
                        className="rounded-full bg-slate-blue-soft px-2 py-0.5 text-[11px] font-semibold capitalize text-slate-blue"
                      >
                        {tag}
                      </span>
                    ))}
                    {ackBadge(b)}
                    {b.magic_word && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-terracotta-soft px-2 py-0.5 text-[11px] font-medium text-terracotta">
                        <svg
                          className="h-3 w-3"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                        </svg>
                        {parseMagicWords(b.magic_word).length > 1
                          ? `${parseMagicWords(b.magic_word).length} magic words`
                          : "Magic word"}
                      </span>
                    )}
                    <span className="text-[11px] text-stone">{recipientLabel(b.recipients)}</span>
                    {isPrivateCategory(b.category) && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-stone/10 px-2 py-0.5 text-[11px] font-semibold text-walnut">
                        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                        </svg>
                        {b.shared_with_names && b.shared_with_names.length > 0
                          ? `Private · shared with ${b.shared_with_names.join(", ")}`
                          : b.created_by === viewerId ? "Private · only you" : "Private"}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {canChange(b) && (
                    <button
                      onClick={() => togglePin(b)}
                      disabled={!!pinning[b.id]}
                      className="text-[11px] text-walnut hover:text-espresso cursor-pointer px-2 py-1 rounded border border-sand hover:border-walnut transition-all disabled:opacity-50"
                    >
                      {pinning[b.id] ? "..." : b.pinned ? "Unpin" : "Pin"}
                    </button>
                  )}
                  {canChange(b) && (
                    <button
                      onClick={() => openEdit(b)}
                      className="text-[11px] text-walnut hover:text-espresso cursor-pointer px-2 py-1 rounded border border-sand hover:border-walnut transition-all"
                    >
                      Edit
                    </button>
                  )}
                  {b.status === "published" && <BroadcastCopyLinkButton category={b.category} id={b.id} />}
                  {canChange(b) && (
                    <button
                      onClick={() => handleDelete(b.id)}
                      disabled={!!deleting[b.id]}
                      className="text-[11px] text-terracotta hover:text-red-600 cursor-pointer px-2 py-1 rounded border border-sand hover:border-terracotta transition-all disabled:opacity-50"
                    >
                      {deleting[b.id] ? "..." : "Delete"}
                    </button>
                  )}
                </div>
              </div>

              {showAcks[b.id] && renderAcks(b)}

              <div
                className={`text-xs text-bark leading-relaxed ${RICH_TEXT_CLASSES} ${
                  !expanded[b.id] && isLongBody(b.body) ? "max-h-16 overflow-hidden" : ""
                }`}
                dangerouslySetInnerHTML={{ __html: broadcastDisplayHtml(b) }}
                onClick={(e) => {
                  if (handleDetailsButtonClick(e) === "open") setExpanded((x) => ({ ...x, [b.id]: true }));
                }}
              />
              {isLongBody(b.body) && (
                <button
                  onClick={() =>
                    setExpanded((e) => ({ ...e, [b.id]: !e[b.id] }))
                  }
                  className="mt-1 text-[11px] text-terracotta hover:underline cursor-pointer"
                >
                  {expanded[b.id] ? "Show less" : "Read more"}
                </button>
              )}

              {/* Link — same button VAs see in the portal */}
              {b.link && (
                <div className="mt-3">
                  <a
                    href={b.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-parchment px-3 py-1.5 text-[12px] font-medium text-terracotta hover:bg-sand transition-colors"
                  >
                    <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71" />
                    </svg>
                    View Link
                  </a>
                </div>
              )}

              {/* Who changed it, when, and what (incl. who it was sent to) */}
              <BroadcastHistory broadcastId={b.id} />

              {/* ── Follow-ups ── */}
              {(followUpsByParent.get(b.id) ?? []).length > 0 && (
                <div className="mt-4 pt-4 border-t border-sand space-y-2">
                  {(followUpsByParent.get(b.id) ?? []).map((f) => (
                    <div key={f.id} className="rounded-lg border border-sand bg-cream p-3 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">
                            Follow-up · {fmtDateTime(f.created_at)}
                          </p>
                          {ackBadge(f)}
                        </div>
                        <button
                          onClick={() => handleDelete(f.id)}
                          disabled={!!deleting[f.id]}
                          className="text-[11px] text-terracotta hover:text-red-600 cursor-pointer px-2 py-1 rounded border border-sand hover:border-terracotta transition-all disabled:opacity-50 shrink-0"
                        >
                          {deleting[f.id] ? "..." : "Delete"}
                        </button>
                      </div>
                      {showAcks[f.id] && renderAcks(f)}
                      <div
                        className={`text-xs text-bark leading-relaxed ${RICH_TEXT_CLASSES}`}
                        dangerouslySetInnerHTML={{ __html: renderBroadcastHtml(f.body) }}
                      />
                    </div>
                  ))}
                </div>
              )}

              {b.status === "published" && (
                <BroadcastComments
                  broadcastId={b.id}
                  initialComments={comments ? comments[b.id] ?? NO_COMMENTS : null}
                  onChange={(next) => setComments((prev) => ({ ...(prev ?? {}), [b.id]: next }))}
                />
              )}

              {b.status === "published" && (
                <div className="mt-3">
                  {followUpOpen[b.id] ? (
                    <div className="space-y-2 rounded-lg border border-sand bg-cream p-3">
                      <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">New follow-up</p>
                      <p className="text-[11px] text-stone">
                        Goes to the same people on bell, Telegram and email. They acknowledge just this update —
                        their acknowledgement of the memo stays.
                      </p>
                      <RichTextEditor
                        value={followUpBody[b.id] ?? ""}
                        onChange={(v) => setFollowUpBody((s) => ({ ...s, [b.id]: v }))}
                        placeholder="Write the update..."
                        onUploadImage={uploadBroadcastImage}
                      />
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => handlePostFollowUp(b.id)}
                          disabled={!!postingFollowUp[b.id]}
                          className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          {postingFollowUp[b.id] ? "Posting…" : "Post follow-up"}
                        </button>
                        <button
                          onClick={() => setFollowUpOpen((o) => ({ ...o, [b.id]: false }))}
                          className="text-xs text-stone hover:text-espresso cursor-pointer"
                        >
                          Cancel
                        </button>
                        {followUpMsg[b.id] && <span className="text-[11px] text-terracotta">{followUpMsg[b.id]}</span>}
                      </div>
                    </div>
                  ) : (
                    <button
                      onClick={() => setFollowUpOpen((o) => ({ ...o, [b.id]: true }))}
                      className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors cursor-pointer"
                    >
                      + Add follow-up
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
